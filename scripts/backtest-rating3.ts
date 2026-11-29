// BA rating 的回测（设计稿第 8.1 节）和赛前预测重做。用当前的 rating3.json 和 model.json 算分，不写任何文件。
//
//   BA_TRAIN_DIR=<目录> BA_TEST_DIR=<目录>   （export-s3-fights.mjs 导出的 m-*.json；训练段在前、留出段在后，按时间切）
//   npx vite-node -c vitest.config.ts scripts/backtest-rating3.ts
//
// 一、每局每人的赛前分数：只用这个人这局之前的最多 20 场（和软件一样）。
//     旧版龙区分：computeDragonScore 的算法（列表数据，生涯兵种用这个人在数据里所有局的平均出兵代替）。
//     BA rating 龙蛆分：computeDragon3 的算法（这里每局都有完整单局数据，全部按完整版 Rating）。
// 二、第 8.1 节的两个相关系数：打满 30 场的人，用前 20 场的分数预测之后各局的平均「实际胜负 − ELO 预期」和平均单场表现。
// 三、赛前预测：留出段每局用两队 10 个人的赛前分数预测胜负，参数只用训练段拟合。
//     对比：五五开、只看 ELO（软件现在的做法）、旧版实力 ELO（model.json 参数 / 训练段重拟）、BA rating 实力 ELO。
// 四、留出段的公平性和胜率模型校准。
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { MatchInfo, PlayerData } from '../src/shared/types/batrace'
import { MODEL, ROLE_KEYS, type Roles } from '../src/shared/dragon/model'
import { rolesFromUnits } from '../src/shared/dragon/roles'
import { analyzeMatch, isRated, kalman, matchFeatures, pctOf, scoreMatch, teamOf, to10, tradeMult } from '../src/shared/dragon/score'
import { effEloShift, type EffEloParams } from '../src/shared/dragon/effElo'
import { RATING3 } from '../src/shared/dragon/rating/model3'
import { expectedRating } from '../src/shared/dragon/rating/dragon3'

const TRAIN = process.env.BA_TRAIN_DIR
const TEST = process.env.BA_TEST_DIR
if (!TRAIN || !TEST) throw new Error('要设 BA_TRAIN_DIR 和 BA_TEST_DIR')

const mean = (a: number[]): number => a.reduce((s, x) => s + x, 0) / (a.length || 1)
const sd = (a: number[]): number => {
  const m = mean(a) // 先算均值：放进 map 里每个元素重算一次是 O(n²)，24k 局时要跑两小时
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2)))
}
const pearson = (x: number[], y: number[]): number => {
  const mx = mean(x), my = mean(y)
  let a = 0, b = 0, c = 0
  for (let i = 0; i < x.length; i++) {
    a += (x[i] - mx) * (y[i] - my)
    b += (x[i] - mx) ** 2
    c += (y[i] - my) ** 2
  }
  return a / Math.sqrt(b * c)
}
const sig = (z: number): number => 1 / (1 + Math.exp(-z))
const LN = Math.log(10) / MODEL.expect.scale
let seed = 12345
const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296)

// ---------- 读数据（和 fit-rating3 同一个筛选） ----------
type M = { fid: string; mi: MatchInfo; start: number; test: boolean }
const matches: M[] = []
for (const [dir, test] of [[TRAIN, false], [TEST, true]] as const) {
  for (const f of readdirSync(dir)) {
    const m = /^m-(\d+)\.json$/.exec(f)
    if (!m) continue
    const mi = JSON.parse(readFileSync(join(dir, f), 'utf8')).matchInfo as MatchInfo
    const all = Object.values(mi?.Data || {}).filter((p) => teamOf(p) === 0 || teamOf(p) === 1)
    if (all.length !== 10 || all.filter((p) => teamOf(p) === 0).length !== 5 || !all.every(isRated)) continue
    if (!mi.StartTime || (mi.TotalPlayTimeInSec || 0) < 480 || !all.every((p) => p.UnitData)) continue
    matches.push({ fid: m[1], mi, start: mi.StartTime as number, test })
  }
}
matches.sort((a, b) => a.start - b.start || Number(a.fid) - Number(b.fid))
const nTest = matches.filter((m) => m.test).length
console.log(`对局：训练段 ${matches.length - nTest}，留出段 ${nTest}（rating3.json 拟合于 ${RATING3.meta?.fitted}，${RATING3.meta?.matches} 局）`)

// ---------- 生涯兵种的替代：这个人在数据里所有局的平均出兵 ----------
const roleAcc = new Map<string, { s: Record<string, number>; n: number }>()
for (const { mi } of matches)
  for (const p of Object.values(mi.Data!) as PlayerData[]) {
    const r = rolesFromUnits(p)
    if (!r) continue
    const a = roleAcc.get(String(p.Id)) || { s: Object.fromEntries(ROLE_KEYS.map((k) => [k, 0])), n: 0 }
    for (const k of ROLE_KEYS) a.s[k] += r[k]
    a.n++
    roleAcc.set(String(p.Id), a)
  }
const careerOf = (pid: string): Roles => {
  const a = roleAcc.get(pid)
  if (!a) return { ...MODEL.avgRoles, known: false }
  return { ...(Object.fromEntries(ROLE_KEYS.map((k) => [k, a.s[k] / a.n])) as Record<(typeof ROLE_KEYS)[number], number>), known: true }
}

// ---------- 每局每人：单场表现 ----------
type Obs = {
  mIdx: number; pid: string; team: number; elo: number; S: number; E: number; resid: number
  minutes: number; c2: number; d3: number; rating: number; style: string | null; won: boolean; afk: boolean
}
const obs: Obs[] = []
const byMatch: Obs[][] = []
const t0 = Date.now()
matches.forEach(({ fid, mi }, mIdx) => {
  const review = analyzeMatch(mi, fid)
  const entry = { matchId: fid, data: mi }
  const list: Obs[] = []
  for (const p of review.players) {
    const f = matchFeatures(entry, p.id)
    if (!f || f.S == null || f.eloBefore == null) continue
    const roles = careerOf(p.id)
    const fl = matchFeatures(entry, p.id, { trade: new Map([[p.id, tradeMult({ Id: p.id } as PlayerData, roles)]]) })!
    const o: Obs = {
      mIdx, pid: p.id, team: p.teamId, elo: f.eloBefore, S: f.S, E: f.E, resid: f.S - f.E, minutes: f.minutes,
      c2: scoreMatch(fl, roles, 'career').c,
      d3: (p.rating - expectedRating(f.gapN, f.E)) / RATING3.dragon.sd,
      rating: p.rating, style: p.style, won: !!f.won, afk: p.afk
    }
    list.push(o)
    obs.push(o)
  }
  byMatch.push(list)
  if (mIdx % 5000 === 4999) console.log(`  已分析 ${mIdx + 1} 局（${Math.round((Date.now() - t0) / 1000)} 秒）`)
})

// ---------- 赛前分数：这局之前最多 20 场 ----------
const K3 = RATING3.kalman
const kal3 = (prev: Obs[]): { m: number; P: number } => {
  let m = 0, P = K3.P0
  for (const o of prev) {
    const R = K3.rFull / Math.min(1, Math.max(0.3, o.minutes / K3.shortMin))
    const Kg = P / (P + R)
    m += Kg * (o.d3 - m)
    P *= 1 - Kg
  }
  return { m, P }
}
const bySeq = new Map<string, Obs[]>()
for (const o of obs) {
  const s = bySeq.get(o.pid) || []
  s.push(o)
  bySeq.set(o.pid, s)
}
type Pre = { n: number; v2: number; m2: number; v3: number; m3: number }
const pre = new Map<Obs, Pre>()
for (const seq of bySeq.values())
  seq.forEach((o, i) => {
    const prev = seq.slice(Math.max(0, i - 20), i)
    if (!prev.length) return pre.set(o, { n: 0, v2: 5.5, m2: 0, v3: 5.5, m3: 0 })
    const k2 = kalman(prev.map((x) => x.c2), prev.map((x) => x.minutes))
    const k3 = kal3(prev)
    pre.set(o, { n: prev.length, v2: to10(pctOf(k2.m, MODEL.playerPct)), m2: k2.m, v3: to10(pctOf(k3.m, RATING3.playerPct)), m3: k3.m })
  })

// ---------- 二、第 8.1 节：前 20 场的分数 → 之后 ----------
const bt = [...bySeq.values()].filter((s) => s.length >= 30)
const at20 = (s: Obs[]): { k2: number; k3: number } => ({
  k2: kalman(s.slice(0, 20).map((x) => x.c2), s.slice(0, 20).map((x) => x.minutes)).m,
  k3: kal3(s.slice(0, 20)).m
})
const X2 = bt.map((s) => at20(s).k2), X3 = bt.map((s) => at20(s).k3)
const futRes = bt.map((s) => mean(s.slice(20).map((x) => x.resid)))
const futC2 = bt.map((s) => mean(s.slice(20).map((x) => x.c2)))
const futD3 = bt.map((s) => mean(s.slice(20).map((x) => x.d3)))
const futRt = bt.map((s) => mean(s.slice(20).map((x) => x.rating)))
console.log(`\n二、回测 ${bt.length} 人（打满 30 场；前 20 场的分数预测之后平均 ${mean(bt.map((s) => s.length - 20)).toFixed(1)} 场）`)
console.log('                       之后「实际胜负 − ELO 预期」  之后旧版单场分   之后 BA rating 单场 d   之后平均 Rating')
const line = (name: string, x: number[]): void =>
  console.log(`  ${name}  r = ${pearson(x, futRes).toFixed(3).padStart(6)}               r = ${pearson(x, futC2).toFixed(3)}      r = ${pearson(x, futD3).toFixed(3)}      r = ${pearson(x, futRt).toFixed(3)}`)
line('旧版龙区分        ', X2)
line('BA rating 龙蛆分        ', X3)
{
  const diffs: number[] = []
  for (let b = 0; b < 2000; b++) {
    const idx = bt.map(() => Math.floor(rnd() * bt.length))
    diffs.push(pearson(idx.map((i) => X3[i]), idx.map((i) => futRes[i])) - pearson(idx.map((i) => X2[i]), idx.map((i) => futRes[i])))
  }
  diffs.sort((a, b) => a - b)
  console.log(`  「实际胜负 − ELO 预期」r 的差（BA rating − 旧版）按玩家自助法 95% 区间 ${diffs[50].toFixed(3)} ~ ${diffs[1949].toFixed(3)}`)
}

// ---------- 二点五、卡尔曼按完整序列重估（第 8.1 节「卡尔曼参数按真实的完整 / 简版序列重估」） ----------
// 只用训练段的局，按一步预测似然选 P0 和完整局噪声 r（rating3.json 里的 rFull 是简版 r × 0.86 的粗估）
const trSeqs = [...bySeq.values()].map((s) => s.filter((o) => !matches[o.mIdx].test)).filter((s) => s.length >= 2)
const nll = (P0: number, r: number): number => {
  let ll = 0, n = 0
  for (const s of trSeqs) {
    let m = 0, P = P0
    for (const o of s.slice(0, 21)) {
      const R = r / Math.min(1, Math.max(0.3, o.minutes / K3.shortMin))
      const v = P + R
      ll += 0.5 * (Math.log(2 * Math.PI * v) + (o.d3 - m) ** 2 / v)
      n++
      const Kg = P / v
      m += Kg * (o.d3 - m)
      P *= 1 - Kg
    }
  }
  return ll / n
}
let kBest = { P0: K3.P0, r: K3.rFull, nll: nll(K3.P0, K3.rFull) }
const kNow = kBest.nll
for (const P0 of [0.02, 0.04, 0.06, 0.08, 0.1, 0.13, 0.16, 0.2, 0.25, 0.3, 0.4, 0.5])
  for (const r of [0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.4])
    if (nll(P0, r) < kBest.nll) kBest = { P0, r, nll: nll(P0, r) }
console.log(`\n二点五、卡尔曼（完整局，训练段 ${trSeqs.length} 人）：rating3.json 的 P0 ${K3.P0} / rFull ${K3.rFull} 一步预测 NLL ${kNow.toFixed(4)}；重估 P0 ${kBest.P0} / r ${kBest.r} NLL ${kBest.nll.toFixed(4)}`)
const kal3b = (prev: Obs[]): number => {
  let m = 0, P = kBest.P0
  for (const o of prev) {
    const R = kBest.r / Math.min(1, Math.max(0.3, o.minutes / K3.shortMin))
    const Kg = P / (P + R)
    m += Kg * (o.d3 - m)
    P *= 1 - Kg
  }
  return m
}
const pre3b = new Map<Obs, number>()
for (const seq of bySeq.values()) seq.forEach((o, i) => pre3b.set(o, kal3b(seq.slice(Math.max(0, i - 20), i))))
{
  const X3b = bt.map((s) => kal3b(s.slice(0, 20)))
  console.log(`  用重估参数：之后「实际胜负 − ELO 预期」r = ${pearson(X3b, futRes).toFixed(3)}，之后 BA rating 单场 d r = ${pearson(X3b, futD3).toFixed(3)}`)
}

// ---------- 三、赛前预测 ----------
type Game = {
  test: boolean; day: number; y: number; dElo: number
  mv2: number; mv2e: number; mv3: number; mv3e: number; mm3: number; mm3b: number; mm2: number; n: number
  eff2: number
}
const REF = 2000, SPAN = 500, MID = 5.5
const RANGE: [number, number] = [681, 2889]
const clampE = (e: number): number => Math.min(RANGE[1], Math.max(RANGE[0], e))
const effOld = MODEL.effElo as EffEloParams | undefined
const day0 = matches[0].start
const games: Game[] = []
matches.forEach((m, i) => {
  const list = byMatch[i]
  if (list.length !== 10) return
  const A = list.filter((o) => o.team === 0), B = list.filter((o) => o.team === 1)
  if (A.length !== 5 || B.length !== 5) return
  const av = (l: Obs[], f: (o: Obs) => number): number => mean(l.map(f))
  const df = (f: (o: Obs) => number): number => av(A, f) - av(B, f)
  const P = (o: Obs): Pre => pre.get(o)!
  games.push({
    test: m.test,
    day: Math.floor((m.start - day0) / 86400),
    y: A[0].S,
    dElo: df((o) => o.elo),
    mv2: df((o) => P(o).v2 - MID),
    mv2e: df((o) => ((clampE(o.elo) - REF) / SPAN) * (P(o).v2 - MID)),
    mv3: df((o) => P(o).v3 - MID),
    mv3e: df((o) => ((clampE(o.elo) - REF) / SPAN) * (P(o).v3 - MID)),
    mm2: df((o) => P(o).m2),
    mm3: df((o) => P(o).m3),
    mm3b: df((o) => pre3b.get(o)!),
    n: Math.min(...list.map((o) => P(o).n)),
    eff2: effOld ? df((o) => effEloShift(o.elo, P(o).v2, effOld)) : 0
  })
})
/** 逻辑回归：logit = offset + Σ w·x（牛顿法，带一点岭惩罚） */
function fitLogit(rows: { x: number[]; off: number; y: number }[], l2 = 1e-6): number[] {
  const k = rows[0].x.length
  let w = new Array(k).fill(0)
  for (let it = 0; it < 50; it++) {
    const g = new Array(k).fill(0)
    const H = Array.from({ length: k }, (_, a) => Array.from({ length: k }, (_, c) => (a === c ? l2 : 0)))
    for (const r of rows) {
      const p = sig(r.off + r.x.reduce((s, v, j) => s + v * w[j], 0))
      for (let a = 0; a < k; a++) {
        g[a] += (r.y - p) * r.x[a]
        for (let c = 0; c < k; c++) H[a][c] += p * (1 - p) * r.x[a] * r.x[c]
      }
    }
    // 解 H d = g（k ≤ 3，高斯消元）
    const Mx = H.map((row, i) => [...row, g[i]])
    for (let c = 0; c < k; c++) {
      let piv = c
      for (let r = c + 1; r < k; r++) if (Math.abs(Mx[r][c]) > Math.abs(Mx[piv][c])) piv = r
      ;[Mx[c], Mx[piv]] = [Mx[piv], Mx[c]]
      for (let r = 0; r < k; r++) {
        if (r === c) continue
        const f = Mx[r][c] / Mx[c][c]
        for (let q = c; q <= k; q++) Mx[r][q] -= f * Mx[c][q]
      }
    }
    const d = Mx.map((row, i) => row[k] / row[i])
    w = w.map((v, j) => v + d[j])
    if (Math.max(...d.map(Math.abs)) < 1e-9) break
  }
  return w
}
// 训练段默认去掉第一天（大家还没有赛前历史）；TRAIN_FROM_DAY 可改
const tr = games.filter((g) => !g.test && g.day >= Number(process.env.TRAIN_FROM_DAY ?? 1))
const te = games.filter((g) => g.test)
const models: { name: string; p: (g: Game) => number }[] = []
models.push({ name: '五五开', p: () => 0.5 })
models.push({ name: '只看 ELO（软件现在）', p: (g) => sig(LN * g.dElo) })
{
  const [a] = fitLogit(tr.map((g) => ({ x: [g.dElo], off: 0, y: g.y })))
  models.push({ name: `只看 ELO（尺度重拟 ${(Math.log(10) / a).toFixed(0)}）`, p: (g) => sig(a * g.dElo) })
}
if (effOld) models.push({ name: '旧版实力 ELO（model.json，10 人）', p: (g) => sig(LN * (g.dElo + g.eff2)) })
{
  const [b0, b1] = fitLogit(tr.map((g) => ({ x: [LN * g.mv2, LN * g.mv2e], off: LN * g.dElo, y: g.y })))
  models.push({ name: `旧版实力 ELO（训练段重拟 b0 ${b0.toFixed(0)} b1 ${b1.toFixed(0)}）`, p: (g) => sig(LN * (g.dElo + b0 * g.mv2 + b1 * g.mv2e)) })
}
let eff3: { b0: number; b1: number } = { b0: 0, b1: 0 }
{
  const [b0, b1] = fitLogit(tr.map((g) => ({ x: [LN * g.mv3, LN * g.mv3e], off: LN * g.dElo, y: g.y })))
  eff3 = { b0, b1 }
  models.push({ name: `BA rating 实力 ELO（训练段拟合 b0 ${b0.toFixed(0)} b1 ${b1.toFixed(0)}）`, p: (g) => sig(LN * (g.dElo + b0 * g.mv3 + b1 * g.mv3e)) })
}
{
  const [a, b] = fitLogit(tr.map((g) => ({ x: [g.dElo, g.mm2], off: 0, y: g.y })))
  models.push({ name: `旧版卡尔曼值直接回归（ELO 尺度 ${(Math.log(10) / a).toFixed(0)}）`, p: (g) => sig(a * g.dElo + b * g.mm2) })
}
{
  const [a, b] = fitLogit(tr.map((g) => ({ x: [g.dElo, g.mm3], off: 0, y: g.y })))
  models.push({ name: `BA rating 卡尔曼值直接回归（ELO 尺度 ${(Math.log(10) / a).toFixed(0)}）`, p: (g) => sig(a * g.dElo + b * g.mm3) })
}
{
  const [a, b] = fitLogit(tr.map((g) => ({ x: [g.dElo, g.mm3b], off: 0, y: g.y })))
  models.push({ name: `BA rating 卡尔曼值直接回归，卡尔曼按完整序列重估（ELO 尺度 ${(Math.log(10) / a).toFixed(0)}，系数 ${b.toFixed(2)}）`, p: (g) => sig(a * g.dElo + b * g.mm3b) })
}
const metric = (data: Game[], p: (g: Game) => number): { ll: number; br: number; acc: number } => {
  let ll = 0, br = 0, acc = 0
  for (const g of data) {
    const q = Math.min(1 - 1e-9, Math.max(1e-9, p(g)))
    ll -= g.y ? Math.log(q) : Math.log(1 - q)
    br += (q - g.y) ** 2
    acc += (q > 0.5 ? 1 : q < 0.5 ? 0 : 0.5) === g.y ? 1 : q === 0.5 ? 0.5 : 0
  }
  return { ll: ll / data.length, br: br / data.length, acc: acc / data.length }
}
const auc = (data: Game[], p: (g: Game) => number): number => {
  const s = data.map((g) => ({ q: p(g), y: g.y })).sort((a, b) => a.q - b.q)
  let rank = 0, sumPos = 0, nPos = 0
  for (let i = 0; i < s.length; ) {
    let j = i
    while (j < s.length && s[j].q === s[i].q) j++
    const avg = (i + j + 1) / 2
    for (let k = i; k < j; k++) if (s[k].y) { sumPos += avg; nPos++ }
    rank = j
    i = j
  }
  const nNeg = s.length - nPos
  return (sumPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg)
}
console.log(`\n三、赛前预测：训练 ${tr.length} 局（去掉第一天），留出 ${te.length} 局（最后两天）`)
console.log('  对数损失   Brier    猜中率    AUC    模型')
const base = models[1]
for (const md of models) {
  const r = metric(te, md.p)
  console.log(`  ${r.ll.toFixed(4)}    ${r.br.toFixed(4)}   ${(r.acc * 100).toFixed(1)}%   ${md.name === '五五开' ? '  -  ' : auc(te, md.p).toFixed(3)}   ${md.name}`)
}
for (const md of models.slice(3)) {
  const diffs: number[] = []
  for (let b = 0; b < 2000; b++) {
    const s = te.map(() => te[Math.floor(rnd() * te.length)])
    diffs.push(metric(s, base.p).ll - metric(s, md.p).ll)
  }
  diffs.sort((a, b) => a - b)
  console.log(`  比「只看 ELO」对数损失低 ${(metric(te, base.p).ll - metric(te, md.p).ll).toFixed(4)}（按局自助法 95% 区间 ${diffs[50].toFixed(4)} ~ ${diffs[1949].toFixed(4)}）：${md.name}`)
}
const m3eff = models.find((md) => md.name.startsWith('BA rating 实力 ELO'))!
// 新旧直接比：同一种形式（实力 ELO / 卡尔曼值直接回归），按局配对自助法
for (const [oldName, newName] of [['旧版实力 ELO（训练段', 'BA rating 实力 ELO'], ['旧版卡尔曼值直接回归', 'BA rating 卡尔曼值直接回归（']]) {
  const mo = models.find((md) => md.name.startsWith(oldName))!, mn = models.find((md) => md.name.startsWith(newName))!
  const diffs: number[] = []
  for (let b = 0; b < 2000; b++) {
    const s = te.map(() => te[Math.floor(rnd() * te.length)])
    diffs.push(metric(s, mo.p).ll - metric(s, mn.p).ll)
  }
  diffs.sort((a, b) => a - b)
  console.log(`  BA rating 比旧版对数损失低 ${(metric(te, mo.p).ll - metric(te, mn.p).ll).toFixed(4)}（95% 区间 ${diffs[50].toFixed(4)} ~ ${diffs[1949].toFixed(4)}）：${newName.replace('（', '')} vs ${oldName.replace('（', '')}`)
}
// 赛前历史够不够：10 人里最少的那个有几场
for (const [lo, hi] of [[0, 5], [5, 10], [10, 20], [20, 21]]) {
  const b = te.filter((g) => g.n >= lo && g.n < hi)
  if (b.length < 50) continue
  const e = metric(b, base.p).ll, n = metric(b, m3eff.p).ll
  console.log(`  10 人里赛前场数最少的 ${lo}~${hi === 21 ? 20 : hi - 1} 场：${String(b.length).padStart(5)} 局，只看 ELO ${e.toFixed(4)} → BA rating 实力 ELO ${n.toFixed(4)}`)
}
const calib = (name: string, p: (g: Game) => number): void => {
  console.log(`\n  分档校准（${name}）：预测档  局数  平均预测  实际`)
  const edges = [0, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1.01]
  for (let i = 0; i < edges.length - 1; i++) {
    const b = te.filter((g) => p(g) >= edges[i] && p(g) < edges[i + 1])
    if (b.length < 20) continue
    console.log(`    ${(edges[i] * 100).toFixed(0).padStart(3)}~${Math.min(100, edges[i + 1] * 100).toFixed(0).padStart(3)}%  ${String(b.length).padStart(5)}  ${(mean(b.map(p)) * 100).toFixed(1).padStart(5)}%  ${(mean(b.map((g) => g.y)) * 100).toFixed(1).padStart(5)}%`)
  }
}
calib('只看 ELO', base.p)
calib('BA rating 实力 ELO', m3eff.p)
console.log(`\n  BA rating 实力 ELO 参数（全部 ${tr.length} 局训练段）：b0 = ${eff3.b0.toFixed(1)}，b1 = ${eff3.b1.toFixed(1)}，ref ${REF}，span ${SPAN}，mid ${MID}`)

// ---------- 四、留出段的公平性和胜率模型校准 ----------
const teObs = obs.filter((o) => matches[o.mIdx].test && !o.afk)
console.log(`\n四、留出段公平性（${teObs.length} 人次，不含掉线）：各风格、各 ELO 五分位的平均 Rating（目标 1.00 ± 0.03）`)
for (const s of ['front', 'mixed', 'air', 'arty']) {
  const b = teObs.filter((o) => o.style === s)
  console.log(`  ${s.padEnd(6)} ${String(b.length).padStart(6)} 人次  平均 ${mean(b.map((o) => o.rating)).toFixed(3)}  ± ${(1.96 * sd(b.map((o) => o.rating)) / Math.sqrt(b.length)).toFixed(3)}`)
}
const eq = teObs.map((o) => o.elo).sort((a, b) => a - b)
const cut = [0.2, 0.4, 0.6, 0.8].map((q) => eq[Math.floor(q * eq.length)])
for (let k = 0; k < 5; k++) {
  const lo = k ? cut[k - 1] : -Infinity, hi = k < 4 ? cut[k] : Infinity
  const b = teObs.filter((o) => o.elo >= lo && o.elo < hi)
  console.log(`  ELO 第 ${k + 1} 五分位（${Number.isFinite(lo) ? lo.toFixed(0) : '…'}~${Number.isFinite(hi) ? hi.toFixed(0) : '…'}）${String(b.length).padStart(6)} 人次  平均 ${mean(b.map((o) => o.rating)).toFixed(3)}`)
}
const losers = teObs.filter((o) => !o.won)
console.log(`  输方拿到绿色 Rating（≥ ${RATING3.marks.dragon}）的比例：${((100 * losers.filter((o) => o.rating >= RATING3.marks.dragon).length) / losers.length).toFixed(1)}%；赢方 ${((100 * teObs.filter((o) => o.won && o.rating >= RATING3.marks.dragon).length) / teObs.filter((o) => o.won).length).toFixed(1)}%`)
{
  const bins = new Map<number, { p: number; y: number; n: number }>()
  const segs = new Map<string, { ll: number; n: number }>()
  matches.forEach((m, i) => {
    if (!m.test) return
    const rv = analyzeMatch(m.mi, m.fid)
    if (!rv.swing || rv.winnerTeam == null) return
    const yA = rv.winnerTeam === 0 ? 1 : 0
    for (const pt of rv.swing.curve) {
      if (pt.t < 1) continue
      const b = Math.min(9, Math.floor(pt.p * 10))
      const e = bins.get(b) || { p: 0, y: 0, n: 0 }
      e.p += pt.p; e.y += yA; e.n++
      bins.set(b, e)
      const seg = pt.t < 10 ? '0-10' : pt.t < 20 ? '10-20' : pt.t < 30 ? '20-30' : '30+'
      const s = segs.get(seg) || { ll: 0, n: 0 }
      const q = Math.min(1 - 1e-6, Math.max(1e-6, pt.p))
      s.ll -= yA ? Math.log(q) : Math.log(1 - q)
      s.n++
      segs.set(seg, s)
    }
    void i
  })
  console.log('\n  胜率模型校准（留出段每局每个时刻，A 队视角）：预测档  时刻数  平均预测  实际')
  for (const [b, e] of [...bins].sort((x, y) => x[0] - y[0]))
    console.log(`    ${b * 10}~${b * 10 + 10}%  ${String(e.n).padStart(7)}  ${((100 * e.p) / e.n).toFixed(1).padStart(5)}%  ${((100 * e.y) / e.n).toFixed(1).padStart(5)}%`)
  console.log('  各时间段对数损失：' + [...segs].map(([k, s]) => `${k} 分钟 ${(s.ll / s.n).toFixed(3)}`).join('，'))
}
