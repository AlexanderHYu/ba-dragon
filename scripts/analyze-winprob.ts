// 胜率曲线要不要加阵营和地图边（A / B 方）：几种模型在留出段上比，选出要实装的形式。只读数据，不写文件。
//   BA_DATA_DIRS=<目录1,目录2> TEST_FROM=2026-11-25T16:00:00Z
//   npx vite-node -c vitest.config.ts scripts/analyze-winprob.ts
// 特征和 fit-rating3 第 1 节相同（每分钟一个时刻），在线人数系数固定在设计稿的封顶值（缺 1 人 = 弱 500 分）。
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import combat from '../src/shared/game/combat.json'
import type { MatchInfo, PlayerData } from '../src/shared/types/batrace'
import { MODEL } from '../src/shared/dragon/model'
import { isRated, teamOf } from '../src/shared/dragon/score'
import { awardTitles } from '../src/shared/dragon/titles'
import { RATING3 } from '../src/shared/dragon/rating/model3'

const DIRS = (process.env.BA_DATA_DIRS || '').split(',').map((s) => s.trim()).filter(Boolean)
const TEST_FROM = Date.parse(process.env.TEST_FROM || '2026-11-25T16:00:00Z') / 1000
const RU = '1', US = '2'
const EDGES = RATING3.winProb.edges
const NS = EDGES.length
const BN_CAP = (MODEL.expect.afkPenalty / MODEL.expect.scale) * Math.LN10
const units = (combat as unknown as { units: Record<string, unknown[]> }).units
const um = MODEL.units
const mean = (a: number[]): number => a.reduce((s, x) => s + x, 0) / (a.length || 1)
const sig = (z: number): number => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))
const ll = (p: number, y: number): number => -(y ? Math.log(Math.max(1e-9, p)) : Math.log(Math.max(1e-9, 1 - p)))
const pct = (x: number): string => (x * 100).toFixed(1) + '%'
let seed = 99
const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296)
const binOf = (t: number): number => {
  let i = 0
  while (i + 1 < NS && t >= EDGES[i + 1]) i++
  return i
}

// ---------- 数据 → 每分钟一个时刻 ----------
type Mom = { m: number; test: boolean; seg: number; t: number; lA: number; lB: number; n: number; fA: string; fB: string; map: number; y: number }
const moms: Mom[] = []
const maps = new Map<number, number>()
let nMatch = 0
const facOf = (p: PlayerData): string | null => {
  const c: Record<string, number> = {}
  for (const u of Object.values(p.UnitData || {})) {
    const e = units[String(u.Id)]
    if (e) c[String(e[9])] = (c[String(e[9])] || 0) + 1
  }
  const top = Object.entries(c).sort((a, b) => b[1] - a[1])[0]
  return top ? top[0] : null
}
for (const dir of DIRS)
  for (const f of readdirSync(dir)) {
    if (!/^m-\d+\.json$/.test(f)) continue
    const mi = JSON.parse(readFileSync(join(dir, f), 'utf8')).matchInfo as MatchInfo
    const all = Object.values(mi?.Data || {}).filter((p) => teamOf(p) === 0 || teamOf(p) === 1)
    if (all.length !== 10 || all.filter((p) => teamOf(p) === 0).length !== 5 || !all.every(isRated)) continue
    if (!mi.StartTime || (mi.TotalPlayTimeInSec || 0) < 480 || !all.every((p) => p.UnitData)) continue
    const teamFac = (t: number): string | null => {
      const c: Record<string, number> = {}
      for (const p of all) if (teamOf(p) === t) { const x = facOf(p); if (x) c[x] = (c[x] || 0) + 1 }
      const e = Object.entries(c).sort((a, b) => b[1] - a[1])
      return e.length && (e.length === 1 || e[0][1] > e[1][1]) ? e[0][0] : null
    }
    const fA = teamFac(0), fB = teamFac(1)
    if (!fA || !fB) continue
    const p0 = all.find((p) => teamOf(p) === 0)!
    const y = (p0.NewRating as number) > (p0.OldRating as number) ? 1 : 0
    const start = mi.StartTime as number
    const dur = (mi.TotalPlayTimeInSec as number) / 60
    const aw = awardTitles(mi, { winnerTeam: y ? 0 : 1 })
    const ev: { t: number; team: number; v: number; leave: boolean }[] = []
    for (const p of all) {
      const dead = Object.values(p.UnitData || {}).filter((u) => u.DeathTime && !u.WasRefunded)
      const base = dead.reduce((s, u) => s + ((um[u.Id] && um[u.Id][1]) || 1), 0)
      const k = base > 0 ? (p.LossesScore || 0) / base : 0
      for (const u of dead) ev.push({ t: ((u.DeathTime as number) - start) / 60, team: teamOf(p), v: ((um[u.Id] && um[u.Id][1]) || 1) * k, leave: false })
      const a = aw[String(p.Id)]
      if (a?.gone) ev.push({ t: (1 - a.absence) * dur, team: teamOf(p), v: 0, leave: true })
    }
    ev.sort((a, b) => a.t - b.t)
    const map = mi.MapId as number
    maps.set(map, (maps.get(map) || 0) + 1)
    let i = 0, lA = 0, lB = 0, n = 0
    for (let t = 1; t < dur; t++) {
      while (i < ev.length && ev[i].t <= t) {
        const e = ev[i++]
        if (e.leave) n += e.team === 0 ? -1 : 1
        else if (e.team === 0) lA += e.v
        else lB += e.v
      }
      moms.push({ m: nMatch, test: start >= TEST_FROM, seg: binOf(t), t, lA, lB, n, fA, fB, map, y })
    }
    nMatch++
  }
const mapList = [...maps.keys()].sort((a, b) => a - b)
const mapIdx = new Map(mapList.map((m, i) => [m, i]))
const M = mapList.length
console.log(`对局 ${nMatch}，时刻 ${moms.length}（留出 ${moms.filter((o) => o.test).length}），地图 ${M} 张`)

// ---------- 稀疏逻辑回归 ----------
type Row = { idx: number[]; val: number[]; off: number; y: number }
const fsign = (o: Mom): number => (o.fA === o.fB ? 0 : o.fA === RU ? 1 : -1)
type Variant = { name: string; K: number; pen: (j: number, lam: number) => number; row: (o: Mom) => Row }
const base = (o: Mom): Row => ({ idx: [], val: [], off: BN_CAP * o.n, y: o.y })
const V: Variant[] = [
  { name: '现在的形式（对称，一组系数）', K: NS, pen: () => 1e-3, row: (o) => { const r = base(o); r.idx.push(o.seg); r.val.push((o.lB - o.lA) / 1000); return r } },
  {
    name: '俄 / 美损失分开系数', K: 2 * NS, pen: () => 1e-3,
    row: (o) => {
      const r = base(o)
      const lr = ((o.fB === RU ? o.lB : 0) - (o.fA === RU ? o.lA : 0)) / 1000
      const lu = ((o.fB === US ? o.lB : 0) - (o.fA === US ? o.lA : 0)) / 1000
      r.idx.push(o.seg, NS + o.seg); r.val.push(lr, lu)
      return r
    }
  }
]
const withFac = (prev: Variant): Variant => ({
  name: prev.name + ' + 阵营项（分段）', K: prev.K + NS, pen: prev.pen,
  row: (o) => { const r = prev.row(o); const s = fsign(o); if (s) { r.idx.push(prev.K + o.seg); r.val.push(s) } return r }
})
const withSide = (prev: Variant): Variant => ({
  name: prev.name + ' + 地图 A 方', K: prev.K + M, pen: (j, lam) => (j >= prev.K ? lam : prev.pen(j, lam)),
  row: (o) => { const r = prev.row(o); r.idx.push(prev.K + mapIdx.get(o.map)!); r.val.push(1); return r }
})
const withMapFac = (prev: Variant): Variant => ({
  name: prev.name + ' + 地图 × 阵营', K: prev.K + M, pen: (j, lam) => (j >= prev.K ? lam : prev.pen(j, lam)),
  row: (o) => { const r = prev.row(o); const s = fsign(o); if (s) { r.idx.push(prev.K + mapIdx.get(o.map)!); r.val.push(s) } return r }
})
V.push(withFac(V[1]))
V.push(withSide(V[2]))
V.push(withMapFac(V[3]))
V.push(withSide(V[0]))

function fit(rows: Row[], K: number, pen: (j: number) => number): number[] {
  let w = new Array(K).fill(0)
  for (let it = 0; it < 30; it++) {
    const g = new Array(K).fill(0)
    const H = Array.from({ length: K }, (_, a) => Array.from({ length: K }, (_, c) => (a === c ? pen(a) : 0)))
    for (let a = 0; a < K; a++) g[a] = -pen(a) * w[a]
    for (const r of rows) {
      let z = r.off
      for (let q = 0; q < r.idx.length; q++) z += w[r.idx[q]] * r.val[q]
      const p = sig(z), h = p * (1 - p)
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
function solve(A: number[][], b: number[]): number[] {
  const n = b.length
  const Mx = A.map((row, i) => [...row, b[i]])
  for (let c = 0; c < n; c++) {
    let piv = c
    for (let r = c + 1; r < n; r++) if (Math.abs(Mx[r][c]) > Math.abs(Mx[piv][c])) piv = r
    ;[Mx[c], Mx[piv]] = [Mx[piv], Mx[c]]
    if (Math.abs(Mx[c][c]) < 1e-12) continue
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const f = Mx[r][c] / Mx[c][c]
      for (let q = c; q <= n; q++) Mx[r][q] -= f * Mx[c][q]
    }
  }
  return Mx.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]))
}
const predict = (w: number[], r: Row): number => {
  let z = r.off
  for (let q = 0; q < r.idx.length; q++) z += w[r.idx[q]] * r.val[q]
  return sig(z)
}

// ---------- 选收缩强度（训练段按局 3 折），拟合，留出段比较 ----------
const tr = moms.filter((o) => !o.test), te = moms.filter((o) => o.test)
const results: { v: Variant; w: number[]; lam: number; loss: number }[] = []
for (const v of V) {
  const trR = tr.map(v.row), teR = te.map(v.row)
  let lam = 0
  if (v.K > 3 * NS) {
    let best = Infinity
    for (const L of [30, 100, 300, 1000, 3000, 10000]) {
      let s = 0, n = 0
      for (let f = 0; f < 3; f++) {
        const inF = tr.map((o) => o.m % 3 === f)
        const w = fit(trR.filter((_, i) => !inF[i]), v.K, (j) => v.pen(j, L))
        trR.forEach((r, i) => { if (inF[i]) { s += ll(predict(w, r), r.y); n++ } })
      }
      if (s / n < best) { best = s / n; lam = L }
    }
  }
  const w = fit(trR, v.K, (j) => v.pen(j, lam))
  const loss = mean(teR.map((r) => ll(predict(w, r), r.y)))
  results.push({ v, w, lam, loss })
  console.log(`  ${loss.toFixed(5)}  ${v.name}${lam ? `（地图项收缩 λ=${lam}）` : ''}`)
}
const cur = mean(te.map((o) => ll(sig(RATING3.winProb.bL[o.seg] * (o.lB - o.lA) / 1000 + RATING3.winProb.bN * o.n), o.y)))
console.log(`  ${cur.toFixed(5)}  对照：rating3.json 现在的参数（拟合用了全部 7 天，包括留出段）`)

// 逐步改进的置信区间（按局自助法）
{
  const byM = new Map<number, number[]>()
  te.forEach((o, i) => byM.set(o.m, [...(byM.get(o.m) || []), i]))
  const keys = [...byM.keys()]
  const preds = results.map((r) => te.map((o) => predict(r.w, r.v.row(o))))
  const pairs: [number, number][] = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 4], [0, 5]]
  for (const [a, b] of pairs) {
    const d: number[] = []
    for (let k = 0; k < 1000; k++) {
      let s = 0, n = 0
      for (let i = 0; i < keys.length; i++) for (const j of byM.get(keys[Math.floor(rnd() * keys.length)])!) {
        s += ll(preds[a][j], te[j].y) - ll(preds[b][j], te[j].y)
        n++
      }
      d.push(s / n)
    }
    d.sort((x, y) => x - y)
    console.log(`  「${results[b].v.name}」比「${results[a].v.name}」低 ${(results[a].loss - results[b].loss).toFixed(5)}（95% 区间 ${d[25].toFixed(5)} ~ ${d[974].toFixed(5)}）`)
  }
}

// ---------- 最完整的模型：参数和校准 ----------
const full = results[4]
const w = full.w
console.log(`\n完整模型参数（${full.v.name}）`)
console.log('  分段  俄损失系数  美损失系数  阵营项（A 俄 B 美为正）')
for (let s = 0; s < NS; s++) console.log(`  ${String(EDGES[s]).padStart(2)}+   ${w[s].toFixed(3)}      ${w[NS + s].toFixed(3)}      ${w[2 * NS + s].toFixed(3)}`)
console.log('  地图：局数  A 方项  阵营项')
for (const mp of mapList) console.log(`    ${String(mp).padStart(2)}  ${String(maps.get(mp)).padStart(5)}  ${w[3 * NS + mapIdx.get(mp)!].toFixed(3).padStart(6)}  ${w[3 * NS + M + mapIdx.get(mp)!].toFixed(3).padStart(6)}`)
const pf = (o: Mom): number => predict(w, full.v.row(o))
const p0 = (o: Mom): number => predict(results[0].w, results[0].v.row(o))
const calib = (label: string, sel: (o: Mom) => boolean, persp: (o: Mom) => number): void => {
  const g = te.filter(sel)
  if (g.length < 500) return
  const fl = (p: number, o: Mom): number => (persp(o) > 0 ? p : 1 - p)
  console.log(`  ${label.padEnd(22)} ${String(g.length).padStart(7)} 时刻  实际 ${pct(mean(g.map((o) => fl(o.y, o))))}  现在形式 ${pct(mean(g.map((o) => fl(p0(o), o))))}  完整模型 ${pct(mean(g.map((o) => fl(pf(o), o))))}`)
}
console.log('\n留出段校准（平均预测 vs 实际）：')
for (const [lo, hi] of [[1, 5], [5, 15], [15, 30], [30, 999]] as const) {
  calib(`美俄局 ${lo}~${hi === 999 ? '' : hi} 分钟（俄方）`, (o) => fsign(o) !== 0 && o.t >= lo && o.t < hi, (o) => fsign(o))
}
const big = mapList.filter((mp) => (maps.get(mp) || 0) >= 900)
for (const mp of big) calib(`地图 ${mp} 前 5 分钟（A 方）`, (o) => o.map === mp && o.t < 5, () => 1)
console.log('  分档（全部时刻）：预测档  时刻数  完整模型平均预测  实际')
for (let b = 0; b < 10; b++) {
  const g = te.filter((o) => Math.min(9, Math.floor(pf(o) * 10)) === b)
  if (g.length < 500) continue
  console.log(`    ${b * 10}~${b * 10 + 10}%  ${String(g.length).padStart(7)}  ${pct(mean(g.map(pf)))}  ${pct(mean(g.map((o) => o.y)))}`)
}
console.log('\nJSON:' + JSON.stringify({ edges: EDGES, lossRU: w.slice(0, NS), lossUS: w.slice(NS, 2 * NS), fac: w.slice(2 * NS, 3 * NS), side: Object.fromEntries(mapList.map((mp) => [mp, w[3 * NS + mapIdx.get(mp)!]])), mapFac: Object.fromEntries(mapList.map((mp) => [mp, w[3 * NS + M + mapIdx.get(mp)!]])) }))
