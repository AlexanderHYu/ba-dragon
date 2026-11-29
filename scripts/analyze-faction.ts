// 阵营差异检验：BA rating 的胜率曲线、Rating 基准和赛前预测要不要分阵营。只读数据，不写文件。
// 阵营从出兵推断：每个单位在 combat.json 里有国家（1 = 俄、2 = 美），一个人出的兵都是同一国。
//
//   BA_DATA_DIRS=<目录1,目录2>（export-s3-fights.mjs 导出的 m-*.json） TEST_FROM=2026-11-25T16:00:00Z
//   npx vite-node -c vitest.config.ts scripts/analyze-faction.ts
// 训练 / 留出按开局时间切（TEST_FROM 之前训练、之后留出），拟合只用训练段。
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import combat from '../src/shared/game/combat.json'
import type { MatchInfo, PlayerData } from '../src/shared/types/batrace'
import { MODEL } from '../src/shared/dragon/model'
import { analyzeMatch, isRated, matchFeatures, teamOf } from '../src/shared/dragon/score'
import { awardTitles } from '../src/shared/dragon/titles'
import { RATING3, SUB_KEYS } from '../src/shared/dragon/rating/model3'
import { winLogitA } from '../src/shared/dragon/rating/winprob'

const DIRS = (process.env.BA_DATA_DIRS || '').split(',').map((s) => s.trim()).filter(Boolean)
if (!DIRS.length) throw new Error('要设 BA_DATA_DIRS')
const TEST_FROM = Date.parse(process.env.TEST_FROM || '2026-11-25T16:00:00Z') / 1000
const RU = '1', US = '2'
const NAME: Record<string, string> = { [RU]: '俄', [US]: '美' }

const mean = (a: number[]): number => a.reduce((s, x) => s + x, 0) / (a.length || 1)
const sd = (a: number[]): number => {
  const m = mean(a) // 先算均值：放进 map 里每个元素重算一次是 O(n²)，24k 局时要跑两小时
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2)))
}
const ci = (a: number[]): number => (1.96 * sd(a)) / Math.sqrt(a.length || 1)
const sig = (z: number): number => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))
const LN = Math.log(10) / MODEL.expect.scale
const pct = (x: number, d = 1): string => (x * 100).toFixed(d) + '%'
const pp = (x: number, d = 1): string => (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(d)
let seed = 2024
const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296)
const units = (combat as unknown as { units: Record<string, unknown[]> }).units

/** 逻辑回归（牛顿法）；返回系数和协方差（Hessian 的逆） */
function fitLogit(X: number[][], y: number[], l2 = 1e-6): { w: number[]; cov: number[][] } {
  const k = X[0].length
  let w = new Array(k).fill(0)
  let H: number[][] = []
  for (let it = 0; it < 40; it++) {
    const g = new Array(k).fill(0)
    H = Array.from({ length: k }, (_, a) => Array.from({ length: k }, (_, c) => (a === c ? l2 : 0)))
    for (let i = 0; i < X.length; i++) {
      const p = sig(X[i].reduce((s, v, j) => s + v * w[j], 0))
      for (let a = 0; a < k; a++) {
        g[a] += (y[i] - p) * X[i][a]
        for (let c = a; c < k; c++) H[a][c] += p * (1 - p) * X[i][a] * X[i][c]
      }
    }
    for (let a = 0; a < k; a++) for (let c = 0; c < a; c++) H[a][c] = H[c][a]
    const d = solve(H, g)
    w = w.map((v, j) => v + d[j])
    if (Math.max(...d.map(Math.abs)) < 1e-9) break
  }
  return { w, cov: inverse(H) }
}
function solve(A: number[][], b: number[]): number[] {
  const n = b.length
  const M = A.map((row, i) => [...row, b[i]])
  for (let c = 0; c < n; c++) {
    let piv = c
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r
    ;[M[c], M[piv]] = [M[piv], M[c]]
    for (let r = 0; r < n; r++) {
      if (r === c || Math.abs(M[c][c]) < 1e-15) continue
      const f = M[r][c] / M[c][c]
      for (let q = c; q <= n; q++) M[r][q] -= f * M[c][q]
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-15 ? 0 : row[n] / row[i]))
}
function inverse(A: number[][]): number[][] {
  const n = A.length
  return Array.from({ length: n }, (_, j) => solve(A, Array.from({ length: n }, (_, i) => (i === j ? 1 : 0)))).map((_, i, cols) => cols.map((c) => c[i]))
}
const ll = (p: number, y: number): number => -(y ? Math.log(Math.max(1e-9, p)) : Math.log(Math.max(1e-9, 1 - p)))

// ---------- 读数据 ----------
const facOfPlayer = (p: PlayerData): string | null => {
  const c: Record<string, number> = {}
  for (const u of Object.values(p.UnitData || {})) {
    const e = units[String(u.Id)]
    if (e) c[String(e[9])] = (c[String(e[9])] || 0) + 1
  }
  const top = Object.entries(c).sort((a, b) => b[1] - a[1])[0]
  return top ? top[0] : null
}
type M = {
  fid: string; mi: MatchInfo; start: number; test: boolean; map: number
  fac: [string | null, string | null]; win0: number; elo: [number, number]; facById: Map<string, string | null>
}
const matches: M[] = []
for (const dir of DIRS)
  for (const f of readdirSync(dir)) {
    const m = /^m-(\d+)\.json$/.exec(f)
    if (!m) continue
    const mi = JSON.parse(readFileSync(join(dir, f), 'utf8')).matchInfo as MatchInfo
    const all = Object.values(mi?.Data || {}).filter((p) => teamOf(p) === 0 || teamOf(p) === 1)
    if (all.length !== 10 || all.filter((p) => teamOf(p) === 0).length !== 5 || !all.every(isRated)) continue
    if (!mi.StartTime || (mi.TotalPlayTimeInSec || 0) < 480 || !all.every((p) => p.UnitData)) continue
    const facById = new Map(all.map((p) => [String(p.Id), facOfPlayer(p)] as const))
    const teamFac = (t: number): string | null => {
      const c: Record<string, number> = {}
      for (const p of all) if (teamOf(p) === t && facById.get(String(p.Id))) c[facById.get(String(p.Id))!] = (c[facById.get(String(p.Id))!] || 0) + 1
      const e = Object.entries(c).sort((a, b) => b[1] - a[1])
      return e.length && (e.length === 1 || e[0][1] > e[1][1]) ? e[0][0] : null
    }
    const p0 = all.find((p) => teamOf(p) === 0)!
    const avgElo = (t: number): number => mean(all.filter((p) => teamOf(p) === t).map((p) => p.OldRating as number))
    matches.push({
      fid: m[1], mi, start: mi.StartTime as number, test: (mi.StartTime as number) >= TEST_FROM, map: mi.MapId as number,
      fac: [teamFac(0), teamFac(1)], win0: (p0.NewRating as number) > (p0.OldRating as number) ? 1 : 0,
      elo: [avgElo(0), avgElo(1)], facById
    })
  }
const kind = (m: M): string => (m.fac[0] && m.fac[1] ? (m.fac[0] === m.fac[1] ? NAME[m.fac[0]] + '内战' : '美俄') : '阵营不明')
const cnt: Record<string, number> = {}
for (const m of matches) cnt[kind(m)] = (cnt[kind(m)] || 0) + 1
console.log(`对局 ${matches.length}（留出段 ${matches.filter((m) => m.test).length}）：` + Object.entries(cnt).map(([k, v]) => `${k} ${v}（${pct(v / matches.length)}）`).join('，'))

// ---------- 一、美俄对局的胜负（俄方视角） ----------
const cross = matches.filter((m) => kind(m) === '美俄')
const rIdx = (m: M): number => (m.fac[0] === RU ? 0 : 1)
const rRows = cross.map((m) => {
  const r = rIdx(m)
  const dElo = m.elo[r] - m.elo[1 - r]
  return { m, y: r === 0 ? m.win0 : 1 - m.win0, dElo, E: sig(LN * dElo), avg: (m.elo[0] + m.elo[1]) / 2 }
})
const report = (label: string, rows: typeof rRows): void => {
  if (rows.length < 100) return
  const S = mean(rows.map((r) => r.y)), E = mean(rows.map((r) => r.E))
  const se = Math.sqrt((S * (1 - S)) / rows.length)
  console.log(`  ${label.padEnd(16)} ${String(rows.length).padStart(6)} 局  俄方胜率 ${pct(S)}  ELO 预期 ${pct(E)}  多赢 ${pp(S - E)} ± ${(196 * se).toFixed(1)} 个百分点`)
}
console.log(`\n一、美俄对局（${cross.length} 局），俄方视角`)
report('全部', rRows)
report('训练段', rRows.filter((r) => !r.m.test))
report('留出段', rRows.filter((r) => r.m.test))
report('俄方 ELO 更高', rRows.filter((r) => r.dElo > 0))
report('美方 ELO 更高', rRows.filter((r) => r.dElo < 0))
{
  const q = rRows.map((r) => r.avg).sort((a, b) => a - b)
  const cut = [0.2, 0.4, 0.6, 0.8].map((x) => q[Math.floor(x * q.length)])
  for (let k = 0; k < 5; k++) {
    const lo = k ? cut[k - 1] : -Infinity, hi = k < 4 ? cut[k] : Infinity
    report(`对局 ELO 第 ${k + 1} 五分位`, rRows.filter((r) => r.avg >= lo && r.avg < hi))
  }
  const fit = fitLogit(rRows.map((r) => [r.dElo, 1]), rRows.map((r) => r.y))
  const [a, c] = fit.w
  const seC = Math.sqrt(fit.cov[1][1])
  console.log(`  逻辑回归 logit P(俄赢) = a·ELO 差 + c：c = ${c.toFixed(3)} ± ${(1.96 * seC).toFixed(3)}，相当于俄方 ${(c / a).toFixed(0)} 分 ELO（± ${((1.96 * seC) / a).toFixed(0)}）；ELO 尺度 ${(Math.log(10) / a).toFixed(0)}`)
  console.log('  按地图（≥ 400 局）：')
  const maps = [...new Set(rRows.map((r) => r.m.map))]
  const per = maps.map((mp) => ({ mp, rows: rRows.filter((r) => r.m.map === mp) })).filter((x) => x.rows.length >= 400)
  per.sort((x, y) => mean(y.rows.map((r) => r.y - r.E)) - mean(x.rows.map((r) => r.y - r.E)))
  for (const { mp, rows } of per) report(`地图 ${mp}`, rows)
}
for (const f of [RU, US]) {
  const ms = matches.filter((m) => m.fac[0] === f && m.fac[1] === f)
  if (ms.length < 100) continue
  const S = mean(ms.map((m) => m.win0)), E = mean(ms.map((m) => sig(LN * (m.elo[0] - m.elo[1]))))
  console.log(`  ${NAME[f]}内战 ${ms.length} 局：A 队（TeamId 0）胜率 ${pct(S)}，预期 ${pct(E)}，多赢 ${pp(S - E)}`)
}

// ---------- 二、胜率曲线 ----------
// 和 fit-rating3 第 1 节同样的特征：按分钟段的累计损失差（千分）、在场人数差；这里换成俄方视角
const um = MODEL.units
const EDGES = RATING3.winProb.edges
const binOf = (t: number): number => {
  let i = 0
  while (i + 1 < EDGES.length && t >= EDGES[i + 1]) i++
  return i
}
type Mom = { mi: number; test: boolean; seg: number; x: number; n: number; y: number; z0: number }
const moms: Mom[] = []
cross.forEach((m, mIdx) => {
  const start = m.mi.StartTime as number
  const dur = (m.mi.TotalPlayTimeInSec as number) / 60
  const all = Object.values(m.mi.Data!).filter((p) => teamOf(p) === 0 || teamOf(p) === 1)
  const aw = awardTitles(m.mi, { winnerTeam: m.win0 ? 0 : 1 })
  const deaths: { t: number; team: number; v: number }[] = []
  const leaves: { t: number; team: number }[] = []
  for (const p of all) {
    const dead = Object.values(p.UnitData || {}).filter((u) => u.DeathTime && !(u as { WasRefunded?: boolean }).WasRefunded)
    const base = dead.reduce((s, u) => s + ((um[u.Id] && um[u.Id][1]) || 1), 0)
    const k = base > 0 ? (p.LossesScore || 0) / base : 0
    for (const u of dead) deaths.push({ t: ((u.DeathTime as number) - start) / 60, team: teamOf(p), v: ((um[u.Id] && um[u.Id][1]) || 1) * k })
    const a = aw[String(p.Id)]
    if (a?.gone) leaves.push({ t: (1 - a.absence) * dur, team: teamOf(p) })
  }
  const r = rIdx(m), sgn = r === 0 ? 1 : -1
  const y = r === 0 ? m.win0 : 1 - m.win0
  for (let t = 1; t < dur; t++) {
    const lA = deaths.filter((e) => e.team === 0 && e.t <= t).reduce((s, e) => s + e.v, 0)
    const lB = deaths.filter((e) => e.team === 1 && e.t <= t).reduce((s, e) => s + e.v, 0)
    const n0 = -leaves.filter((e) => e.team === 0 && e.t <= t).length + leaves.filter((e) => e.team === 1 && e.t <= t).length
    const seg = binOf(t)
    const x0 = (lB - lA) / 1000
    const z0 = winLogitA(t, lA, lB, n0, { fA: Number(m.fac[0]), fB: Number(m.fac[1]), map: m.map }, RATING3)
    moms.push({ mi: mIdx, test: m.test, seg, x: sgn * x0, n: sgn * n0, y, z0: sgn * z0 })
  }
})
const S = EDGES.length
const feat = {
  sym: (o: Mom): number[] => [...EDGES.map((_, s) => (s === o.seg ? o.x : 0)), o.n],
  icpt: (o: Mom): number[] => [...EDGES.map((_, s) => (s === o.seg ? o.x : 0)), o.n, 1],
  asym: (o: Mom): number[] => [
    ...EDGES.map((_, s) => (s === o.seg ? Math.max(0, o.x) : 0)),
    ...EDGES.map((_, s) => (s === o.seg ? Math.min(0, o.x) : 0)),
    o.n, 1
  ]
}
const trM = moms.filter((o) => !o.test), teM = moms.filter((o) => o.test)
const models: { name: string; p: (o: Mom) => number }[] = [{ name: '现在的参数（rating3.json）', p: (o) => sig(o.z0) }]
const fits: Record<string, number[]> = {}
for (const [key, name] of [['sym', '美俄局重拟，对称'], ['icpt', '加阵营截距'], ['asym', '加截距，俄领先 / 落后分开斜率']] as const) {
  const f = feat[key]
  const { w } = fitLogit(trM.map(f), trM.map((o) => o.y))
  fits[key] = w
  models.push({ name, p: (o) => sig(f(o).reduce((s, v, j) => s + v * w[j], 0)) })
}
console.log(`\n二、胜率曲线（美俄局，俄方视角；训练 ${trM.length} 个时刻，留出 ${teM.length} 个时刻）`)
console.log('  留出段对数损失：' + models.map((md) => `${md.name} ${mean(teM.map((o) => ll(md.p(o), o.y))).toFixed(4)}`).join('；'))
{
  // 按局自助法：加截距 / 分开斜率比对称重拟好多少
  const byMatch = new Map<number, Mom[]>()
  for (const o of teM) byMatch.set(o.mi, [...(byMatch.get(o.mi) || []), o])
  const keys = [...byMatch.keys()]
  for (const j of [2, 3]) {
    const d: number[] = []
    for (let b = 0; b < 1000; b++) {
      let s = 0, n = 0
      for (let i = 0; i < keys.length; i++) for (const o of byMatch.get(keys[Math.floor(rnd() * keys.length)])!) {
        s += ll(models[1].p(o), o.y) - ll(models[j].p(o), o.y)
        n++
      }
      d.push(s / n)
    }
    d.sort((a, b) => a - b)
    console.log(`  「${models[j].name}」比对称重拟每个时刻对数损失低：95% 区间 ${d[25].toFixed(4)} ~ ${d[974].toFixed(4)}`)
  }
}
console.log(`  阵营截距：logit ${fits.icpt[S + 1].toFixed(3)}（开局两边兵力相同时，俄方胜率 ${pct(sig(fits.icpt[S + 1]))}）`)
console.log('  每 1000 分损失差的系数（对称 / 俄领先时 / 俄落后时）：')
for (let s = 0; s < S; s++)
  console.log(`    ${String(EDGES[s]).padStart(2)} 分钟起：${fits.sym[s].toFixed(3)} / ${fits.asym[s].toFixed(3)} / ${fits.asym[S + s].toFixed(3)}`)
console.log('  校准（留出段，现在的参数，俄方视角）：预测档  时刻数  平均预测  实际')
for (let b = 0; b < 10; b++) {
  const g = teM.filter((o) => Math.min(9, Math.floor(sig(o.z0) * 10)) === b)
  if (g.length < 200) continue
  console.log(`    ${b * 10}~${b * 10 + 10}%  ${String(g.length).padStart(6)}  ${pct(mean(g.map((o) => sig(o.z0))))}  ${pct(mean(g.map((o) => o.y)))}`)
}
for (let s = 0; s < S; s++) {
  const g = teM.filter((o) => o.seg === s)
  if (g.length < 200) continue
  console.log(`    ${String(EDGES[s]).padStart(2)} 分钟起：平均预测俄方胜率 ${pct(mean(g.map((o) => sig(o.z0))))}，实际 ${pct(mean(g.map((o) => o.y)))}`)
}

// ---------- 三、Rating 和阵营 ----------
type P = { pid: string; fac: string; rating: number; z: Partial<Record<string, number>>; style: string | null; won: number; resid: number; cross: boolean; mIdx: number; team: number }
const ps: P[] = []
matches.forEach((m, mIdx) => {
  const rv = analyzeMatch(m.mi, m.fid)
  const entry = { matchId: m.fid, data: m.mi }
  for (const p of rv.players) {
    const fac = m.facById.get(p.id)
    if (!fac || p.afk) continue
    const f = matchFeatures(entry, p.id)
    if (!f || f.S == null) continue
    ps.push({ pid: p.id, fac, rating: p.rating, z: p.ratingZ, style: p.style, won: f.S, resid: f.S - f.E, cross: kind(m) === '美俄', mIdx, team: p.teamId })
  }
})
console.log(`\n三、Rating 和阵营（${ps.length} 人次，不含掉线）`)
for (const [label, sel] of [['全部', (p: P) => true], ['美俄局', (p: P) => p.cross], ['内战局', (p: P) => !p.cross]] as const)
  for (const f of [RU, US]) {
    const g = ps.filter((p) => p.fac === f && sel(p))
    if (g.length < 100) continue
    console.log(`  ${label.padEnd(4)} ${NAME[f]}  ${String(g.length).padStart(6)} 人次  平均 Rating ${mean(g.map((p) => p.rating)).toFixed(3)} ± ${ci(g.map((p) => p.rating)).toFixed(3)}  胜负 − 预期 ${pp(mean(g.map((p) => p.resid)))}`)
  }
{
  // 同一局里比：美俄局里俄方 5 人平均 Rating − 美方 5 人平均，分俄赢 / 美赢；两者的平均就是和胜负无关的阵营偏差
  const byM = new Map<number, P[]>()
  for (const p of ps) if (p.cross) byM.set(p.mIdx, [...(byM.get(p.mIdx) || []), p])
  const dW: number[] = [], dL: number[] = []
  for (const list of byM.values()) {
    const r = list.filter((p) => p.fac === RU), u = list.filter((p) => p.fac === US)
    if (!r.length || !u.length) continue
    const d = mean(r.map((p) => p.rating)) - mean(u.map((p) => p.rating))
    ;(r[0].won ? dW : dL).push(d)
  }
  const bias: number[] = []
  for (let b = 0; b < 1000; b++) {
    const w = dW.map(() => dW[Math.floor(rnd() * dW.length)]), l = dL.map(() => dL[Math.floor(rnd() * dL.length)])
    bias.push((mean(w) + mean(l)) / 2)
  }
  bias.sort((a, b) => a - b)
  console.log(`  同局比较：俄赢的局俄方平均 Rating 高 ${mean(dW).toFixed(3)}（${dW.length} 局），美赢的局俄方低 ${(-mean(dL)).toFixed(3)}（${dL.length} 局）`)
  console.log(`  → 和胜负无关的阵营偏差（俄 − 美）${((mean(dW) + mean(dL)) / 2).toFixed(3)}，95% 区间 ${bias[25].toFixed(3)} ~ ${bias[974].toFixed(3)}`)
  console.log('  分项（美俄局，和同构成比的标准分，0 = 平均）：' + SUB_KEYS.map((k) => {
    const r = ps.filter((p) => p.cross && p.fac === RU && p.z[k] != null).map((p) => p.z[k] as number)
    const u = ps.filter((p) => p.cross && p.fac === US && p.z[k] != null).map((p) => p.z[k] as number)
    return `${k} 俄 ${mean(r).toFixed(2)} / 美 ${mean(u).toFixed(2)}`
  }).join('，'))
  console.log('  按风格（美俄局）：' + ['front', 'mixed', 'air', 'arty'].map((s) => {
    const r = ps.filter((p) => p.cross && p.style === s && p.fac === RU), u = ps.filter((p) => p.cross && p.style === s && p.fac === US)
    return `${s} 俄 ${mean(r.map((p) => p.rating)).toFixed(3)}（${r.length}）/ 美 ${mean(u.map((p) => p.rating)).toFixed(3)}（${u.length}）`
  }).join('，'))
}
{
  // 同一个人：两边各打过 ≥ 3 局的人，俄 − 美 的平均 Rating 差 和 「胜负 − 预期」差
  const by = new Map<string, P[]>()
  for (const p of ps) by.set(p.pid, [...(by.get(p.pid) || []), p])
  const both = [...by.values()].filter((l) => l.filter((p) => p.fac === RU).length >= 3 && l.filter((p) => p.fac === US).length >= 3)
  const dR = both.map((l) => mean(l.filter((p) => p.fac === RU).map((p) => p.rating)) - mean(l.filter((p) => p.fac === US).map((p) => p.rating)))
  const dS = both.map((l) => mean(l.filter((p) => p.fac === RU).map((p) => p.resid)) - mean(l.filter((p) => p.fac === US).map((p) => p.resid)))
  console.log(`  同一个人（两边各 ≥ 3 局，${both.length} 人）：俄 − 美 平均 Rating ${dR.length ? mean(dR).toFixed(3) : '-'} ± ${ci(dR).toFixed(3)}，胜负 − 预期 ${pp(mean(dS))} ± ${(ci(dS) * 100).toFixed(1)} 个百分点`)
}

// ---------- 四、赛前预测加阵营 ----------
const games = matches.filter((m) => m.fac[0] && m.fac[1]).map((m) => ({
  test: m.test, y: m.win0, dElo: m.elo[0] - m.elo[1],
  fac: m.fac[0] === m.fac[1] ? 0 : m.fac[0] === RU ? 1 : -1
}))
const tr = games.filter((g) => !g.test), te = games.filter((g) => g.test)
const base = (g: (typeof games)[number]): number => sig(LN * g.dElo)
const f1 = fitLogit(tr.map((g) => [g.dElo]), tr.map((g) => g.y)).w
const f2 = fitLogit(tr.map((g) => [g.dElo, g.fac]), tr.map((g) => g.y)).w
const mElo = (g: (typeof games)[number]): number => sig(f1[0] * g.dElo)
const mFac = (g: (typeof games)[number]): number => sig(f2[0] * g.dElo + f2[1] * g.fac)
const lossOf = (data: typeof games, p: (g: (typeof games)[number]) => number): number => mean(data.map((g) => ll(p(g), g.y)))
console.log(`\n四、赛前预测（训练 ${tr.length} 局，留出 ${te.length} 局）`)
console.log(`  只看 ELO（软件现在）${lossOf(te, base).toFixed(4)}；ELO 尺度重拟 ${lossOf(te, mElo).toFixed(4)}；加阵营 ${lossOf(te, mFac).toFixed(4)}（阵营项相当于俄方 ${(f2[1] / f2[0]).toFixed(0)} 分 ELO）`)
{
  const d: number[] = []
  for (let b = 0; b < 2000; b++) {
    const s = te.map(() => te[Math.floor(rnd() * te.length)])
    d.push(lossOf(s, mElo) - lossOf(s, mFac))
  }
  d.sort((a, b) => a - b)
  console.log(`  加阵营比 ELO 重拟低 ${(lossOf(te, mElo) - lossOf(te, mFac)).toFixed(4)}（按局自助法 95% 区间 ${d[50].toFixed(4)} ~ ${d[1949].toFixed(4)}）`)
}
