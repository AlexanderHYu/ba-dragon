// BA rating 的龙蛆分（玩家）：这个人在他的分段里算不算强。
//   每局：d = (Rating − 预期 Rating) / sd，预期 Rating = g0 + g1 · 分差/400 + g2 · (本队预期胜率 − 0.5)
//   Rating 已经按本局兵种构成调整过；摆动之和是 S − 0.5，减掉 g2 项后相当于 S − E，所以不再单独加胜负项。
//   本地有单局数据的局用完整版 Rating，其余用简版（风格档案 + 列表数据回归）。
//   最近 20 场的 d 从旧到新进卡尔曼，完整局的观测噪声更小。结果换成百分位 → 1~10，档位不变。
import type { CategoryPreference, HighlightUnit, MatchEntry, MatchInfo } from '../../types/batrace'
import { ROLE_KEYS, emptyRoles, type RoleShare } from '../model'
import { defaultRoles, rolesFromCareer, rolesFromUnits } from '../roles'
import { analyzeMatch, computeDragonScore, matchFeatures, pctOf, tierOf, to10, type DragonScore } from '../score'
import { RATING3, type Rating3Model, type StyleKey } from './model3'
import { simpleRating, simpleX } from './simple'

export interface Dragon3Extra {
  /** 这些局的平均 Rating（不看 ELO 的原始水平） */
  avgRating: number
  /** 用完整数据算的局数 */
  fullCount: number
  /** 各风格的局数和平均 Rating（只算有完整数据的局） */
  byStyle: Partial<Record<StyleKey, { n: number; avg: number }>>
  /** 风格档案从哪来：最近的完整局 / 生涯 / 全体平均 */
  styleSource: 'recent' | 'career' | 'default'
  /** 旧版龙蛆分（alpha 期间对比用） */
  legacy: { value: number; tier: string; range: [number, number] }
}

export function expectedRating(gapN: number, E: number, m: Rating3Model = RATING3): number {
  const g = m.dragon
  return g.g0 + g.g1 * gapN + g.g2 * (E - 0.5)
}

const r2 = (x: number): number => Math.round(x * 100) / 100

export function computeDragon3(
  input: {
    stbid: string | number
    matches?: MatchEntry[]
    /** fid → 本地存着的单局原始数据 */
    full?: Record<string, MatchInfo>
    categoryPreferences?: CategoryPreference[]
    highlightUnits?: HighlightUnit[]
  },
  m: Rating3Model = RATING3
): DragonScore | { error: 'noRated'; stbid: string } {
  const legacy = computeDragonScore(input)
  if ('error' in legacy) return legacy
  const id = String(input.stbid)
  const full = input.full || {}
  const entries = (Array.isArray(input.matches) ? input.matches : []).filter((e) => !!matchFeatures(e, id)).slice(0, 20)

  // 风格档案：最近（最多 5 局）有单局数据的实际构成 → 生涯构成 → 全体平均
  let profile: RoleShare | null = null
  let styleSource: Dragon3Extra['styleSource'] = 'default'
  const recent = entries
    .map((e) => full[String(e.matchId)]?.Data?.[id])
    .filter((p) => !!p)
    .map((p) => rolesFromUnits(p!))
    .filter((r): r is NonNullable<typeof r> => !!r)
    .slice(0, 5)
  if (recent.length) {
    profile = emptyRoles()
    for (const r of recent) for (const k of ROLE_KEYS) profile[k] += r[k] / recent.length
    styleSource = 'recent'
  } else {
    const career = rolesFromCareer(input.categoryPreferences, input.highlightUnits)
    if (career) {
      profile = career
      styleSource = 'career'
    }
  }
  const roles = profile || defaultRoles()

  type Row = { fid: string; rating: number; full: boolean; style: StyleKey | null; d: number; minutes: number }
  const rows: Row[] = []
  for (const e of entries) {
    const f = matchFeatures(e, id)!
    const fid = String(e.matchId ?? '')
    const mi = full[fid]
    let rating: number | null = null
    let style: StyleKey | null = null
    let isFull = false
    if (mi?.Data?.[id]) {
      const me = analyzeMatch(mi, fid).players.find((p) => p.id === id)
      if (me) {
        rating = me.rating
        style = me.style
        isFull = true
      }
    }
    if (rating == null) {
      const x = simpleX(e, id, roles)
      if (!x) continue
      rating = simpleRating(x, m)
    }
    const d = (rating - expectedRating(f.gapN, f.E, m)) / m.dragon.sd
    rows.push({ fid, rating, full: isFull, style, d, minutes: f.minutes })
  }
  if (!rows.length) return legacy

  // 卡尔曼从旧到新（列表是新的在前）
  const k = m.kalman
  let mm = 0
  let P = k.P0
  for (const r of [...rows].reverse()) {
    const R = (r.full ? k.rFull : k.r) / Math.min(1, Math.max(0.3, (r.minutes || 0) / k.shortMin))
    const K = P / (P + R)
    mm += K * (r.d - mm)
    P *= 1 - K
  }
  const pct = pctOf(mm, m.playerPct)
  const sd = Math.sqrt(P)
  const byStyle: Dragon3Extra['byStyle'] = {}
  for (const r of rows) {
    if (!r.full || !r.style) continue
    const b = (byStyle[r.style] ||= { n: 0, avg: 0 })
    b.avg = (b.avg * b.n + r.rating) / (b.n + 1)
    b.n++
  }
  for (const b of Object.values(byStyle)) if (b) b.avg = r2(b.avg)
  const byFid = new Map(rows.map((r) => [r.fid, r]))
  return {
    ...legacy,
    value: to10(pct),
    range: [to10(pctOf(mm - sd, m.playerPct)), to10(pctOf(mm + sd, m.playerPct))],
    tier: tierOf(pct),
    confidence: r2(1 - P / k.P0),
    rows: legacy.rows.map((row) => {
      const r = byFid.get(row.fid)
      return r ? { ...row, rating: r2(r.rating), full: r.full, style: r.style } : row
    }),
    v3: {
      avgRating: r2(rows.reduce((s, r) => s + r.rating, 0) / rows.length),
      fullCount: rows.filter((r) => r.full).length,
      byStyle,
      styleSource,
      legacy: { value: legacy.value, tier: legacy.tier, range: legacy.range }
    }
  }
}
