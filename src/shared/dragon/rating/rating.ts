// 单局 Rating（对应 HLTV Rating 3.0）：单局表现评分，不含 ELO 修正。
// 五个分项各自和「本局兵种构成相同的人」比，换成标准分后加权：
//   战局摆动 30%、摧毁 32%、伤害 10%、保存 18%、有效出兵 10%（摆动以外「输出 : 代价」= 60 : 40）
// Rating = 1 + scale · (c − center)：全体平均 1.00，单局标准差 0.30。
import { num, type MatchInfo, type PlayerData } from '../../types/batrace'
import { MODEL, ROLE_KEYS, type RoleKey, type RoleShare } from '../model'
import type { UnitMap } from '../roles'
import { RATING3, SUB_KEYS, type Rating3Model, type StyleKey, type SubKey } from './model3'
import { computeSwing, type SwingResult } from './swing'
import { factionSign, teamFactions } from './faction'

/** 和 score.ts 的 Mark 相同（这里不 import，免得循环引用） */
export type RatingMark = 'dragon' | 'qu' | 'min'

export interface RawSubs {
  /** 战局摆动（胜率单位）；没有单位时间数据时为 null */
  swing: number | null
  des: number
  /** 伤害；列表数据没有时为 null */
  dmg: number | null
  save: number
  /** logit(有效出兵率)；没有单位数据时为 null */
  eff: number | null
  effRate: number | null
  /** 美俄对局里本人是俄方为 +1、美方为 −1，内战或认不出为 0（分项基准按它加阵营偏移） */
  fac?: number
}

const C_SCORE = 200
const C_DMG = 20
const AIR: RoleKey[] = ['heli', 'jet']
const teamOf = (p: PlayerData): number => (p.TeamId == null ? 0 : p.TeamId)

/** 本局风格：空军 ≥ 40% → 空军为主；炮兵 ≥ 25% → 炮兵为主；正面 ≥ 65% → 填线为主；其余混编 */
export function styleOf(r: RoleShare): StyleKey {
  const g = (k: RoleKey): number => r[k] || 0
  if (g('heli') + g('jet') >= 0.4) return 'air'
  if (g('arty') >= 0.25) return 'arty'
  if (g('armor') + g('inf') + g('recon') >= 0.65) return 'front'
  return 'mixed'
}

/** 有效出兵率：击杀 ≥ 1，或伤害 ≥ 门槛，或（不是飞机且活到结束 / 被回收）。按单位基础价格加权，只算有兵种的单位 */
export function effRateOf(p: PlayerData, unitMap?: UnitMap, m: Rating3Model = RATING3): number | null {
  const um = unitMap || MODEL.units || {}
  let val = 0
  let eff = 0
  for (const u of Object.values(p.UnitData || {})) {
    const e = um[u.Id]
    if (!e || !e[0]) continue
    const c = e[1] || 1
    val += c
    const alive = !u.DeathTime || !!u.WasRefunded
    if (num(u.KilledCount) >= 1 || num(u.TotalDamageDealt) >= m.effDmgMin || (alive && !AIR.includes(e[0]))) eff += c
  }
  return val > 0 ? eff / val : null
}

const logit = (p: number): number => {
  const q = Math.min(0.98, Math.max(0.02, p))
  return Math.log(q / (1 - q))
}

/**
 * 一局里每个人五个分项的原始值。
 * @param o.trade 玩家 ID → 交换倍数（摧毁分 × k、损失分 × l）
 * @param o.inactive 掉线/挂机的人：不进全场人均
 * @param o.leaveAt 掉线的人离开的分钟数（摆动用）
 */
export function rawSubs(
  mi: MatchInfo,
  o: {
    winnerTeam: number | null
    inactive: Set<string>
    leaveAt: Map<string, number>
    trade?: Map<string, { k: number; l: number }>
    unitMap?: UnitMap
    model?: Rating3Model
  }
): { raw: Record<string, RawSubs>; swing: SwingResult | null } {
  const m = o.model || RATING3
  const all = Object.values(mi?.Data || {}).filter((p) => teamOf(p) === 0 || teamOf(p) === 1)
  const on = all.filter((p) => !o.inactive.has(String(p.Id)))
  const pool = on.length ? on : all
  const tm = (p: PlayerData): { k: number; l: number } => o.trade?.get(String(p.Id)) || { k: 1, l: 1 }
  const avg = (f: (p: PlayerData) => number): number => pool.reduce((s, p) => s + f(p), 0) / (pool.length || 1)
  const avgD = avg((p) => num(p.DestructionScore) * tm(p).k)
  const avgL = avg((p) => num(p.LossesScore) * tm(p).l)
  const hasDmg = all.some((p) => p.DamageDealt != null)
  const avgG = avg((p) => num(p.DamageDealt))
  const swing = computeSwing(mi, { winnerTeam: o.winnerTeam, leaveAt: o.leaveAt, unitMap: o.unitMap, model: m })
  const [fA, fB] = teamFactions(mi)
  const sA = factionSign(fA, fB)
  const raw: Record<string, RawSubs> = {}
  for (const p of all) {
    const id = String(p.Id)
    const effRate = p.UnitData ? effRateOf(p, o.unitMap, m) : null
    raw[id] = {
      swing: swing ? swing.byPlayer[id] ?? 0 : null,
      des: Math.log2((num(p.DestructionScore) * tm(p).k + C_SCORE) / (avgD + C_SCORE)),
      dmg: hasDmg ? Math.log2((num(p.DamageDealt) + C_DMG) / (avgG + C_DMG)) : null,
      save: -Math.log2((num(p.LossesScore) * tm(p).l + C_SCORE) / (avgL + C_SCORE)),
      eff: effRate == null ? null : logit(effRate),
      effRate,
      fac: teamOf(p) === 0 ? sA : -sA
    }
  }
  return { raw, swing }
}

/** 在分位表里查百分位 0~1（和 score.ts 的 pctOf 相同，这里不 import，免得循环引用） */
export function pctIn(v: number, q: number[]): number {
  const n = q.length - 1
  if (n < 1) return 0.5
  if (v <= q[0]) return 0
  if (v >= q[n]) return 1
  let lo = 0
  let hi = n
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (q[mid] <= v) lo = mid
    else hi = mid
  }
  const span = q[hi] - q[lo]
  return (lo + (span > 0 ? (v - q[lo]) / span : 0.5)) / n
}

/**
 * 分项标准分：以本局兵种构成为基准；美俄对局再按阵营偏移基准。
 * @param fac 美俄对局里本人是俄方为 +1、美方为 −1，其余为 0
 */
export function subZ(key: SubKey, x: number, roles: RoleShare, m: Rating3Model = RATING3, fac = 0): number {
  const s = m.subs[key]
  let mu = 0
  let v = 0
  let w = 0
  for (const r of ROLE_KEYS) {
    const sh = roles[r] || 0
    mu += sh * s.mu[r]
    v += sh * s.sigma[r] * s.sigma[r]
    w += sh
  }
  if (w > 0 && Math.abs(w - 1) > 1e-6) {
    mu /= w
    v /= w
  }
  mu += (s.fac ?? 0) * fac
  return (x - mu) / Math.sqrt(v > 0 ? v : 1)
}

/** 原始分项 → Rating。缺的分项（没有单位数据）不算，其余权重按比例放大 */
export function rateFromRaw(
  x: RawSubs,
  roles: RoleShare,
  m: Rating3Model = RATING3
): { rating: number; pct: number; z: Partial<Record<SubKey, number>> } {
  const z: Partial<Record<SubKey, number>> = {}
  let c = 0
  let wHave = 0
  let wAll = 0
  for (const k of SUB_KEYS) {
    wAll += m.weights[k]
    const v = x[k]
    if (v == null || !Number.isFinite(v)) continue
    z[k] = subZ(k, v, roles, m, x.fac ?? 0)
    c += m.weights[k] * (z[k] as number)
    wHave += m.weights[k]
  }
  if (wHave > 0) c *= wAll / wHave
  const rating = Math.min(3, Math.max(0, 1 + m.scale * (c - m.center)))
  return { rating, pct: pctIn(rating, m.q), z }
}

/** 单局龙 / 蛆 / 泯：Rating 在全体单局里前 20% 龙、后 20% 蛆 */
export function markOfRating(r: number, m: Rating3Model = RATING3): RatingMark {
  return r >= m.marks.dragon ? 'dragon' : r <= m.marks.qu ? 'qu' : 'min'
}
