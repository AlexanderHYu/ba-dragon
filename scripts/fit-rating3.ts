// 拟合 BA rating 的参数（src/shared/dragon/rating/rating3.json）。
// 设计见 docs/superpowers/specs/2026-11-26-rating-3.0-design.md 第 4、5 节。
// 公式全部调用 src/shared 里的函数，保证拟合和软件里算的一样。拿到大数据库后只换输入目录。
//
//   BA_DATA_DIRS=目录1,目录2  （scripts/collect-dragon-data.mjs 采集的格式：m-*.json 单局、pm-*.json 最近对局、ap-*.json 玩家分析）
//   BA_PLAYER_DIR=目录        （拟合卡尔曼和玩家百分位用的随机玩家，默认第一个目录）
//   npx vite-node -c vitest.config.ts scripts/fit-rating3.ts           只看，不写
//   npx vite-node -c vitest.config.ts scripts/fit-rating3.ts --write   写回 rating3.json
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MatchEntry, MatchInfo, PlayerData } from '../src/shared/types/batrace'
import { MODEL, ROLE_KEYS, type RoleShare } from '../src/shared/dragon/model'
import { rolesFromCareer, rolesFromUnits } from '../src/shared/dragon/roles'
import { awardTitles } from '../src/shared/dragon/titles'
import { analyzeMatch, isRated, matchFeatures, teamOf } from '../src/shared/dragon/score'
import { RATING3, SUB_KEYS, type SubKey } from '../src/shared/dragon/rating/model3'
import { effRateOf, styleOf, subZ } from '../src/shared/dragon/rating/rating'
import { simpleX } from '../src/shared/dragon/rating/simple'
import { expectedRating } from '../src/shared/dragon/rating/dragon3'
import { factionSign, RU, teamFactions, US } from '../src/shared/dragon/rating/faction'

const DIRS = (process.env.BA_DATA_DIRS || 'H:/github/ba-dragon-data/2026-11-11,H:/github/brokenarrow-log-maggot/backtest-data')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const PLAYER_DIR = process.env.BA_PLAYER_DIR || DIRS[0]
const WRITE = process.argv.includes('--write')
for (const d of DIRS) if (!existsSync(d)) throw new Error('没有数据目录：' + d)
const J = (dir: string, f: string): any => JSON.parse(readFileSync(join(dir, f), 'utf8'))

// ---------- 小工具 ----------
const mean = (a: number[]): number => a.reduce((s, x) => s + x, 0) / (a.length || 1)
const sd = (a: number[]): number => {
  const m = mean(a) // 先算均值：放进 map 里每个元素重算一次是 O(n²)，24k 局时要跑两小时
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2)))
}
const quantiles = (a: number[], n = 101): number[] => {
  const s = [...a].sort((x, y) => x - y)
  return Array.from({ length: n }, (_, i) => +s[Math.round((i / (n - 1)) * (s.length - 1))].toFixed(4))
}
const r4 = (x: number): number => Math.round(x * 1e4) / 1e4
/** 解 A x = b（高斯消元，A 是小方阵） */
function solve(A: number[][], b: number[]): number[] {
  const n = b.length
  const M = A.map((row, i) => [...row, b[i]])
  for (let c = 0; c < n; c++) {
    let piv = c
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r
    ;[M[c], M[piv]] = [M[piv], M[c]]
    if (Math.abs(M[c][c]) < 1e-12) continue
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const f = M[r][c] / M[c][c]
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]))
}
/** 岭回归：penalty[i] 是第 i 个系数的惩罚 */
function ridge(X: number[][], y: number[], penalty: number[]): number[] {
  const k = X[0].length
  const A = Array.from({ length: k }, () => new Array(k).fill(0))
  const b = new Array(k).fill(0)
  for (let i = 0; i < X.length; i++)
    for (let a = 0; a < k; a++) {
      b[a] += X[i][a] * y[i]
      for (let c = 0; c < k; c++) A[a][c] += X[i][a] * X[i][c]
    }
  for (let a = 0; a < k; a++) A[a][a] += penalty[a]
  return solve(A, b)
}
/** 逻辑回归（牛顿法，不加截距） */
function logistic(X: number[][], y: number[], l2 = 1e-3): number[] {
  const k = X[0].length
  let w = new Array(k).fill(0)
  for (let it = 0; it < 30; it++) {
    const g = new Array(k).fill(0)
    const H = Array.from({ length: k }, () => new Array(k).fill(0))
    for (let i = 0; i < X.length; i++) {
      const z = X[i].reduce((s, x, j) => s + x * w[j], 0)
      const p = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))
      for (let a = 0; a < k; a++) {
        g[a] += (p - y[i]) * X[i][a]
        for (let c = 0; c < k; c++) H[a][c] += p * (1 - p) * X[i][a] * X[i][c]
      }
    }
    for (let a = 0; a < k; a++) {
      g[a] += l2 * w[a]
      H[a][a] += l2
    }
    const d = solve(H, g)
    w = w.map((x, j) => x - d[j])
    if (Math.max(...d.map(Math.abs)) < 1e-8) break
  }
  return w
}
const logloss = (p: number[], y: number[]): number =>
  -mean(p.map((q, i) => (y[i] ? Math.log(Math.max(1e-9, q)) : Math.log(Math.max(1e-9, 1 - q)))))
/** 稀疏逻辑回归（牛顿法）：每行只存非零特征；pen[j] 是第 j 个系数的岭惩罚 */
type SRow = { idx: number[]; val: number[]; off: number; y: number }
function sparseLogistic(rows: SRow[], K: number, pen: number[]): number[] {
  let w = new Array(K).fill(0)
  for (let it = 0; it < 30; it++) {
    const g = w.map((v, j) => -pen[j] * v)
    const H = Array.from({ length: K }, (_, a) => Array.from({ length: K }, (_, c) => (a === c ? pen[a] : 0)))
    for (const r of rows) {
      let z = r.off
      for (let q = 0; q < r.idx.length; q++) z += w[r.idx[q]] * r.val[q]
      const p = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))
      const h = p * (1 - p)
      for (let q = 0; q < r.idx.length; q++) {
        g[r.idx[q]] += (r.y - p) * r.val[q]
        for (let s = 0; s < r.idx.length; s++) H[r.idx[q]][r.idx[s]] += h * r.val[q] * r.val[s]
      }
    }
    const d = solve(H, g)
    w = w.map((v, j) => v + d[j])
    if (Math.max(...d.map(Math.abs)) < 1e-7) break
  }
  return w
}
const spPredict = (w: number[], r: SRow): number => {
  let z = r.off
  for (let q = 0; q < r.idx.length; q++) z += w[r.idx[q]] * r.val[q]
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))
}

// ---------- 数据：5v5 排位、10 人都有单位数据 ----------
const um = MODEL.units
const full: { fid: string; mi: MatchInfo; winner: number }[] = []
const seen = new Set<string>()
for (const dir of DIRS) {
  for (const f of readdirSync(dir)) {
    const m = /^m-(\d+)\.json$/.exec(f)
    if (!m) continue
    const mi = J(dir, f).matchInfo as MatchInfo
    const all = Object.values(mi?.Data || {}).filter((p) => teamOf(p) === 0 || teamOf(p) === 1)
    if (all.length !== 10 || all.filter((p) => teamOf(p) === 0).length !== 5 || !all.every(isRated)) continue
    if (!mi.StartTime || (mi.TotalPlayTimeInSec || 0) < 480 || !all.every((p) => p.UnitData)) continue
    if (seen.has(m[1])) continue
    seen.add(m[1])
    const p0 = all.find((p) => teamOf(p) === 0)!
    full.push({ fid: m[1], mi, winner: (p0.NewRating as number) > (p0.OldRating as number) ? 0 : 1 })
  }
}
console.log(`单局数据：${full.length} 局（${DIRS.join('、')}）`)

// ---------- 1. 胜率模型 ----------
const EDGES = RATING3.winProb.edges
const binOf = (t: number): number => {
  let i = 0
  while (i + 1 < EDGES.length && t >= EDGES[i + 1]) i++
  return i
}
const wpX: number[][] = []
const wpY: number[] = []
const wpBin: number[] = []
/** 阵营和地图模型（1b）用的时刻：两队阵营都认得出的局 */
type Mom = { m: number; seg: number; lA: number; lB: number; n: number; fA: number; fB: number; map: string; dElo: number; y: number }
const moms: Mom[] = []
let mNo = 0
for (const { mi, winner } of full) {
  const [fA, fB] = teamFactions(mi)
  const teamElo = (t: number): number => mean(Object.values(mi.Data!).filter((p) => teamOf(p) === t).map((p) => p.OldRating as number))
  const dElo = teamElo(0) - teamElo(1)
  const mapKey = String(mi.MapId)
  mNo++
  const start = mi.StartTime as number
  const dur = (mi.TotalPlayTimeInSec as number) / 60
  const all = Object.values(mi.Data!).filter((p) => teamOf(p) === 0 || teamOf(p) === 1)
  const aw = awardTitles(mi, { winnerTeam: winner })
  const deaths: { t: number; team: number; v: number }[] = []
  const leaves: { t: number; team: number }[] = []
  for (const p of all) {
    const dead = Object.values(p.UnitData || {}).filter((u) => u.DeathTime && !u.WasRefunded)
    const base = dead.reduce((s, u) => s + ((um[u.Id] && um[u.Id][1]) || 1), 0)
    const k = base > 0 ? (p.LossesScore || 0) / base : 0
    for (const u of dead) deaths.push({ t: ((u.DeathTime as number) - start) / 60, team: teamOf(p), v: ((um[u.Id] && um[u.Id][1]) || 1) * k })
    const a = aw[String(p.Id)]
    if (a?.gone) leaves.push({ t: (1 - a.absence) * dur, team: teamOf(p) })
  }
  for (let t = 1; t < dur; t++) {
    const lA = deaths.filter((e) => e.team === 0 && e.t <= t).reduce((s, e) => s + e.v, 0)
    const lB = deaths.filter((e) => e.team === 1 && e.t <= t).reduce((s, e) => s + e.v, 0)
    const n = -leaves.filter((e) => e.team === 0 && e.t <= t).length + leaves.filter((e) => e.team === 1 && e.t <= t).length
    const x = new Array(EDGES.length + 1).fill(0)
    x[binOf(t)] = (lB - lA) / 1000
    x[EDGES.length] = n
    // 两队对称：同一时刻从 B 队看再放一行
    wpX.push(x, x.map((v) => -v))
    wpY.push(winner === 0 ? 1 : 0, winner === 0 ? 0 : 1)
    wpBin.push(binOf(t), binOf(t))
    if (fA != null && fB != null) moms.push({ m: mNo, seg: binOf(t), lA, lB, n, fA, fB, map: mapKey, dElo, y: winner === 0 ? 1 : 0 })
  }
}
const wpW = logistic(wpX, wpY)
const bL = wpW.slice(0, EDGES.length).map(r4)
// 有人掉线的局几乎都输，数据接近完全可分，极大似然会把系数推到极端；按现行模型「缺 1 人相当于弱 500 分」封顶
const BN_CAP = (MODEL.expect.afkPenalty / MODEL.expect.scale) * Math.LN10
const bN = r4(Math.min(wpW[EDGES.length], BN_CAP))
console.log('\n胜率模型（每 1000 分损失差的 logit 系数，按开局后分钟分段）')
for (let b = 0; b < EDGES.length; b++) {
  const idx = wpBin.map((x, i) => (x === b ? i : -1)).filter((i) => i >= 0)
  const p = idx.map((i) => 1 / (1 + Math.exp(-wpX[i].reduce((s, x, j) => s + x * wpW[j], 0))))
  console.log(`  ${EDGES[b]} 分钟起：bL = ${bL[b]}，对数损失 ${logloss(p, idx.map((i) => wpY[i])).toFixed(3)}（五五开 0.693），${idx.length / 2} 个时刻`)
}
console.log(`  在线人数每差 1 人：拟合 ${wpW[EDGES.length].toFixed(2)}，封顶后 bN = ${bN}`)
Object.assign(RATING3.winProb, { bL, bN })

// ---------- 1b. 阵营和地图（A / B 方） ----------
// 损失按损失方阵营取系数；加阵营项（按分段）、地图 A 方项、地图阵营项（地图项按局 3 折交叉验证选收缩强度）。
// A 方平均比 B 方低约 30 分 ELO（匹配机制如此），而胜率模型不含 ELO，所以分两步：
//   ① 加 ELO 差做控制变量，估阵营和地图项，免得 ELO 差被当成地图的 A / B 方差异；
//   ② 固定这些项，不带 ELO 重拟按阵营的损失系数。ELO 项不写进模型。在线人数系数用上面封顶后的 bN。
const NS = EDGES.length
const mapKeys = [...new Set(moms.map((o) => o.map))].sort((a, b) => Number(a) - Number(b))
const mapIdx = new Map(mapKeys.map((k, i) => [k, i]))
const NM = mapKeys.length
const sgn = (o: Mom): number => factionSign(o.fA, o.fB)
const lossCol = (o: Mom, f: number): number => ((o.fB === f ? o.lB : 0) - (o.fA === f ? o.lA : 0)) / 1000
const K1 = 3 * NS + 2 * NM + 1
const row1 = (o: Mom): SRow => {
  const r: SRow = { idx: [o.seg, NS + o.seg, 3 * NS + mapIdx.get(o.map)!, K1 - 1], val: [lossCol(o, RU), lossCol(o, US), 1, o.dElo / 400], off: bN * o.n, y: o.y }
  const s = sgn(o)
  if (s) {
    r.idx.push(2 * NS + o.seg, 3 * NS + NM + mapIdx.get(o.map)!)
    r.val.push(s, s)
  }
  return r
}
const pen1 = (lam: number): number[] => Array.from({ length: K1 }, (_, j) => (j >= 3 * NS && j < K1 - 1 ? lam : 1e-3))
const rows1 = moms.map(row1)
let lam = 1000
{
  let best = Infinity
  for (const L of [300, 1000, 3000, 10000]) {
    let s = 0
    let n = 0
    for (let f = 0; f < 3; f++) {
      const w = sparseLogistic(rows1.filter((_, i) => moms[i].m % 3 !== f), K1, pen1(L))
      rows1.forEach((r, i) => {
        if (moms[i].m % 3 !== f) return
        const p = spPredict(w, r)
        s -= r.y ? Math.log(Math.max(1e-9, p)) : Math.log(Math.max(1e-9, 1 - p))
        n++
      })
    }
    if (s / n < best) {
      best = s / n
      lam = L
    }
  }
}
const w1 = sparseLogistic(rows1, K1, pen1(lam))
const fac = w1.slice(2 * NS, 3 * NS)
const side = Object.fromEntries(mapKeys.map((k) => [k, w1[3 * NS + mapIdx.get(k)!]]))
const mapFac = Object.fromEntries(mapKeys.map((k) => [k, w1[3 * NS + NM + mapIdx.get(k)!]]))
const structural = (o: Mom): number => side[o.map] + sgn(o) * (fac[o.seg] + mapFac[o.map])
const rows2 = moms.map((o): SRow => ({ idx: [o.seg, NS + o.seg], val: [lossCol(o, RU), lossCol(o, US)], off: bN * o.n + structural(o), y: o.y }))
const w2 = sparseLogistic(rows2, 2 * NS, new Array(2 * NS).fill(1e-3))
const cnt = new Map<string, number>()
for (const o of moms) cnt.set(o.map, (cnt.get(o.map) || 0) + 1)
console.log(`\n胜率模型的阵营和地图项（${moms.length} 个时刻；地图项收缩 λ = ${lam}；ELO 差控制变量每 400 分 logit ${w1[K1 - 1].toFixed(3)}，不进模型）`)
console.log('  分段  俄方损失系数  美方损失系数  阵营项（A 俄 B 美为正）')
for (let s = 0; s < NS; s++) console.log(`  ${String(EDGES[s]).padStart(2)}+   ${w2[s].toFixed(4)}        ${w2[NS + s].toFixed(4)}        ${fac[s].toFixed(4)}`)
console.log('  地图  时刻数  A 方项  阵营项')
for (const k of mapKeys) console.log(`  ${k.padStart(4)}  ${String(cnt.get(k)).padStart(6)}  ${side[k].toFixed(3).padStart(6)}  ${mapFac[k].toFixed(3).padStart(6)}`)
{
  const pSym = rows2.map((r, i) => 1 / (1 + Math.exp(-(bL[moms[i].seg] * (moms[i].lB - moms[i].lA) / 1000 + bN * moms[i].n))))
  const pNew = rows2.map((r) => spPredict(w2, r))
  console.log(`  对数损失（样本内）：对称 ${logloss(pSym, moms.map((o) => o.y)).toFixed(4)} → 分阵营和地图 ${logloss(pNew, moms.map((o) => o.y)).toFixed(4)}`)
}
Object.assign(RATING3.winProb, {
  bLF: { [RU]: w2.slice(0, NS).map(r4), [US]: w2.slice(NS).map(r4) },
  fac: fac.map(r4),
  side: Object.fromEntries(mapKeys.map((k) => [k, r4(side[k])])),
  mapFac: Object.fromEntries(mapKeys.map((k) => [k, r4(mapFac[k])]))
})

// ---------- 2. 有效出兵的伤害门槛：全体平均有效率最接近 70% ----------
const allPlayers: PlayerData[] = full.flatMap(({ mi }) => Object.values(mi.Data!).filter((p) => teamOf(p) === 0 || teamOf(p) === 1))
let effDmgMin = 1
let bestGap = Infinity
for (const T of [0.5, 1, 2, 3, 5, 8, 10, 15, 20, 30, 50, 75, 100, 150, 200, 300, 500]) {
  const rates = allPlayers.map((p) => effRateOf(p, um, { ...RATING3, effDmgMin: T })).filter((x): x is number => x != null)
  const gap = Math.abs(mean(rates) - 0.7)
  if (gap < bestGap) {
    bestGap = gap
    effDmgMin = T
  }
}
RATING3.effDmgMin = effDmgMin
console.log(`\n有效出兵的伤害门槛：${effDmgMin}（全体平均有效率 ${(0.7 + 0).toFixed(2)} ± ${bestGap.toFixed(3)}）`)

// ---------- 3. 各分项按兵种的均值和离散度（不加权的原始值） ----------
/** fac：美俄对局里本人是俄方为 +1、美方为 −1，其余为 0 */
type Row = { fid: string; pid: string; roles: RoleShare; x: Record<SubKey, number | null>; xw: Record<SubKey, number | null>; entry: MatchEntry; style: string; fac: number }
const rows: Row[] = []
for (const { fid, mi } of full) {
  const plain = analyzeMatch(mi, fid, { trade: false })
  const weighted = analyzeMatch(mi, fid)
  for (const p of plain.players) {
    const roles = rolesFromUnits(mi.Data![p.id])
    if (!roles || p.afk) continue
    const w = weighted.players.find((q) => q.id === p.id)!
    const pick = (r: typeof p.ratingRaw): Record<SubKey, number | null> => ({ swing: r.swing, des: r.des, dmg: r.dmg, save: r.save, eff: r.eff })
    rows.push({ fid, pid: p.id, roles, x: pick(p.ratingRaw), xw: pick(w.ratingRaw), entry: { matchId: fid, data: mi }, style: styleOf(roles), fac: p.ratingRaw.fac ?? 0 })
  }
}
console.log(`\n分项拟合：${rows.length} 人次（不含掉线）`)
const subs = {} as typeof RATING3.subs
for (const k of SUB_KEYS) {
  const rs = rows.filter((r) => r.x[k] != null)
  // 最后一列是阵营：美俄对局里两国单位的伤害、摧毁数值本来就不在一个量级，按阵营偏移基准（不收缩）
  const X = rs.map((r) => [1, ...ROLE_KEYS.map((q) => r.roles[q]), r.fac])
  const y = rs.map((r) => r.x[k] as number)
  // 共同均值 + 各兵种偏离（往 0 收缩）；收缩强度按对局分 5 折交叉验证选
  const folds = rs.map((r) => Number(r.fid) % 5)
  let bestLam = 0
  let bestErr = Infinity
  for (const lam of [0, 1, 3, 10, 30, 100, 300]) {
    let err = 0
    for (let f = 0; f < 5; f++) {
      const tr = rs.map((_, i) => i).filter((i) => folds[i] !== f)
      const w = ridge(tr.map((i) => X[i]), tr.map((i) => y[i]), [0, ...ROLE_KEYS.map(() => lam), 0])
      err += rs.reduce((s, _, i) => (folds[i] === f ? s + (y[i] - X[i].reduce((a, x, j) => a + x * w[j], 0)) ** 2 : s), 0)
    }
    if (err < bestErr) {
      bestErr = err
      bestLam = lam
    }
  }
  const w = ridge(X, y, [0, ...ROLE_KEYS.map(() => bestLam), 0])
  const mu = Object.fromEntries(ROLE_KEYS.map((q, i) => [q, r4(w[0] + w[i + 1])])) as RoleShare
  const e2 = rs.map((r, i) => (y[i] - X[i].reduce((a, x, j) => a + x * w[j], 0)) ** 2)
  const wv = ridge(X, e2, [0, ...ROLE_KEYS.map(() => bestLam * 3), 0])
  const vAll = mean(e2)
  const sigma = Object.fromEntries(ROLE_KEYS.map((q, i) => [q, r4(Math.sqrt(Math.max(0.3 * vAll, wv[0] + wv[i + 1])))])) as RoleShare
  const facK = r4(w[ROLE_KEYS.length + 1])
  subs[k] = { mu, sigma, fac: facK }
  console.log(`  ${k.padEnd(5)} λ=${String(bestLam).padStart(3)}  均值 ${ROLE_KEYS.map((q) => `${q} ${mu[q].toFixed(2)}`).join(' ')}  阵营偏移（俄 +）${facK.toFixed(3)}`)
}
RATING3.subs = subs

// ---------- 4. 合成：center、scale、分位表、龙 / 蛆门槛（加权后的原始值） ----------
const W = RATING3.weights
const cOf = (r: Row): number => {
  let c = 0
  let wh = 0
  let wa = 0
  for (const k of SUB_KEYS) {
    wa += W[k]
    const v = r.xw[k]
    if (v == null) continue
    c += W[k] * subZ(k, v, r.roles, RATING3, r.fac)
    wh += W[k]
  }
  return wh > 0 ? (c * wa) / wh : 0
}
const cs = rows.map(cOf)
const center = mean(cs)
const scale = 0.3 / sd(cs)
const ratingOf = (c: number): number => Math.min(3, Math.max(0, 1 + scale * (c - center)))
const ratings = cs.map(ratingOf)
const q = quantiles(ratings)
const marks = { dragon: q[80], qu: q[20] }
Object.assign(RATING3, { center: r4(center), scale: r4(scale), q, marks })
console.log(`\nRating：center ${center.toFixed(3)}，scale ${scale.toFixed(3)}，龙 ≥ ${marks.dragon}，蛆 ≤ ${marks.qu}`)
{
  const by = (f: number): number[] => rows.map((r, i) => (r.fac === f ? ratings[i] : NaN)).filter(Number.isFinite)
  console.log(`美俄对局的平均 Rating：俄方 ${mean(by(1)).toFixed(3)}（${by(1).length} 人次），美方 ${mean(by(-1)).toFixed(3)}（${by(-1).length} 人次）`)
}
console.log('各风格的平均 Rating 和拿龙比例：')
for (const s of ['front', 'mixed', 'air', 'arty']) {
  const idx = rows.map((r, i) => (r.style === s ? i : -1)).filter((i) => i >= 0)
  console.log(`  ${s.padEnd(6)} ${String(idx.length).padStart(5)} 人次  平均 ${mean(idx.map((i) => ratings[i])).toFixed(3)}  龙 ${((100 * idx.filter((i) => ratings[i] >= marks.dragon).length) / idx.length).toFixed(1)}%`)
}

// ---------- 5. 简版：列表数据 + 构成 → 完整版 Rating ----------
const sX: number[][] = []
const sY: number[] = []
for (let i = 0; i < rows.length; i++) {
  const x = simpleX(rows[i].entry, rows[i].pid, rows[i].roles)
  if (!x) continue
  sX.push(x)
  sY.push(ratings[i])
}
const sCoef = ridge(sX, sY, sX[0].map((_, j) => (j === 0 ? 0 : 1e-3)))
const sPred = sX.map((x) => x.reduce((s, v, j) => s + v * sCoef[j], 0))
const sRes = sY.map((y, i) => y - sPred[i])
RATING3.simple = { names: RATING3.simple.names, coef: sCoef.map(r4), resSd: r4(sd(sRes)) }
console.log(`\n简版：解释 ${(100 * (1 - sd(sRes) ** 2 / sd(sY) ** 2)).toFixed(0)}%，误差 SD ${sd(sRes).toFixed(3)}（样本内）`)

// ---------- 6. 龙蛆分：预期 Rating = g0 + g1·分差 + g2·(E − 0.5) ----------
const gX: number[][] = []
const gY: number[] = []
for (let i = 0; i < rows.length; i++) {
  const f = matchFeatures(rows[i].entry, rows[i].pid)
  if (!f) continue
  gX.push([1, f.gapN, f.E - 0.5])
  gY.push(ratings[i])
}
const g = ridge(gX, gY, [0, 0, 0])
const gRes = gY.map((y, i) => y - gX[i].reduce((s, v, j) => s + v * g[j], 0))
RATING3.dragon = { g0: r4(g[0]), g1: r4(g[1]), g2: r4(g[2]), sd: r4(sd(gRes)) }
console.log(`\n龙蛆分预期：g0 ${g[0].toFixed(3)}，分差每 400 分 ${g[1] >= 0 ? '+' : ''}${g[1].toFixed(3)}，预期胜率每 +10% ${(0.1 * g[2]).toFixed(3)}，残差 SD ${sd(gRes).toFixed(3)}`)

// ---------- 7. 卡尔曼和玩家百分位（随机玩家的列表数据，简版） ----------
const seqs: { d: number; minutes: number }[][] = []
for (const f of readdirSync(PLAYER_DIR)) {
  const m = /^ap-(\d+)\.json$/.exec(f)
  if (!m) continue
  const pid = m[1]
  const pmFile = readdirSync(PLAYER_DIR).find((x) => x.startsWith(`pm-${pid}-o`))
  if (!pmFile) continue
  const ap = J(PLAYER_DIR, f)
  const roles = rolesFromCareer(ap.categoryPreferences, ap.highlightUnits) || MODEL.avgRoles
  const list = ((J(PLAYER_DIR, pmFile).matches || []) as MatchEntry[]).slice().reverse() // 从旧到新
  const seq: { d: number; minutes: number }[] = []
  for (const e of list) {
    const fe = matchFeatures(e, pid)
    const x = fe && simpleX(e, pid, roles)
    if (!fe || !x) continue
    const r = Math.min(3, Math.max(0, x.reduce((s, v, j) => s + v * sCoef[j], 0)))
    seq.push({ d: (r - expectedRating(fe.gapN, fe.E)) / RATING3.dragon.sd, minutes: fe.minutes })
  }
  if (seq.length >= 5) seqs.push(seq)
}
const shortMin = RATING3.kalman.shortMin
const run = (seq: { d: number; minutes: number }[], P0: number, r: number): { ll: number; m: number; P: number } => {
  let m = 0
  let P = P0
  let ll = 0
  for (const s of seq) {
    const R = r / Math.min(1, Math.max(0.3, s.minutes / shortMin))
    const v = P + R
    ll += -0.5 * (Math.log(2 * Math.PI * v) + (s.d - m) ** 2 / v)
    const K = P / v
    m += K * (s.d - m)
    P *= 1 - K
  }
  return { ll, m, P }
}
let best = { P0: 0.1, r: 1, ll: -Infinity }
for (const P0 of [0.02, 0.04, 0.06, 0.08, 0.1, 0.13, 0.16, 0.2, 0.25, 0.3, 0.4])
  for (const r of [0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.4]) {
    const ll = seqs.reduce((s, q2) => s + run(q2, P0, r).ll, 0)
    if (ll > best.ll) best = { P0, r, ll }
  }
// 完整局的噪声：简版每局约等于 0.86 局完整版（设计稿第 3 节）
RATING3.kalman = { P0: best.P0, r: best.r, rFull: r4(best.r * 0.86), shortMin }
const ms = seqs.map((s) => run(s.slice(-20), best.P0, best.r).m)
RATING3.playerPct = quantiles(ms)
console.log(`\n卡尔曼：${seqs.length} 名随机玩家，P0 ${best.P0}，r ${best.r}（r/P0 ≈ ${(best.r / best.P0).toFixed(1)}）`)

RATING3.meta = {
  fitted: new Date().toISOString().slice(0, 10),
  matches: full.length,
  rows: rows.length,
  players: seqs.length,
  dirs: DIRS.map((d) => d.replace(/\\/g, '/').split('/').slice(-2).join('/')),
  // 说明这组参数用了什么数据（FIT_NOTE 可以覆盖）
  note:
    process.env.FIT_NOTE ||
    (() => {
      const bj = (t: number): string => new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 10)
      const starts = full.map((x) => x.mi.StartTime as number)
      const pd = PLAYER_DIR.replace(/\\/g, '/').split('/').slice(-2).join('/')
      return `${bj(Math.min(...starts))}～${bj(Math.max(...starts))}（北京时间）的 ${full.length} 局 5v5 排位；卡尔曼和玩家百分位用 ${pd} 的 ${seqs.length} 名随机玩家`
    })()
}
if (WRITE) {
  writeFileSync(join(__dirname, '..', 'src', 'shared', 'dragon', 'rating', 'rating3.json'), JSON.stringify(RATING3) + '\n')
  console.log('\n已写回 rating3.json')
} else console.log('\n（只看，没写。加 --write 写回）')
