import { describe, expect, it } from 'vitest'
import type { MatchEntry, MatchInfo, PlayerData } from '../../types/batrace'
import { ROLE_KEYS, emptyRoles, type RoleShare } from '../model'
import { computeDragonScore } from '../score'
import { computeDragon3, expectedRating } from './dragon3'
import { RATING3, type Rating3Model } from './model3'
import { markOfRating, rateFromRaw, styleOf, type RawSubs } from './rating'

const flat: Rating3Model = {
  ...RATING3,
  subs: Object.fromEntries(
    (['swing', 'des', 'dmg', 'save', 'eff'] as const).map((k) => [
      k,
      { mu: Object.fromEntries(ROLE_KEYS.map((r) => [r, 0])), sigma: Object.fromEntries(ROLE_KEYS.map((r) => [r, 1])) }
    ])
  ) as Rating3Model['subs'],
  weights: { swing: 0.3, des: 0.32, dmg: 0.1, save: 0.18, eff: 0.1 },
  center: 0,
  scale: 0.3,
  marks: { dragon: 1.25, qu: 0.75 }
}
const roles = (p: Partial<RoleShare>): RoleShare => ({ ...emptyRoles(), ...p })
const zero: RawSubs = { swing: 0, des: 0, dmg: 0, save: 0, eff: 0, effRate: 0.7 }

describe('单局 Rating', () => {
  it('每项都等于同构成的均值时是 1.00', () => {
    expect(rateFromRaw(zero, roles({ armor: 0.5, jet: 0.5 }), flat).rating).toBeCloseTo(1, 12)
  })

  it('按权重加分', () => {
    expect(rateFromRaw({ ...zero, des: 1 }, roles({ armor: 1 }), flat).rating).toBeCloseTo(1 + 0.3 * 0.32, 12)
  })

  it('缺摆动时其余权重按比例放大', () => {
    const r = rateFromRaw({ ...zero, swing: null, des: 1 }, roles({ armor: 1 }), flat).rating
    expect(r).toBeCloseTo(1 + (0.3 * 0.32) / 0.7, 12)
  })

  it('风格依次判断空军、炮兵、填线', () => {
    expect(styleOf(roles({ jet: 0.4, arty: 0.3, armor: 0.3 }))).toBe('air')
    expect(styleOf(roles({ arty: 0.25, armor: 0.75 }))).toBe('arty')
    expect(styleOf(roles({ armor: 0.4, inf: 0.3 }))).toBe('front')
    expect(styleOf(roles({ armor: 0.3, aa: 0.4, inf: 0.3 }))).toBe('mixed')
  })

  it('龙 / 蛆按门槛', () => {
    expect(markOfRating(1.25, flat)).toBe('dragon')
    expect(markOfRating(1.0, flat)).toBe('min')
    expect(markOfRating(0.75, flat)).toBe('qu')
  })
})

// 一局 5v5 排位：me 在 A 队
const T0 = 2_000_000
function entry(fid: number, win: boolean, withUnits: boolean): { e: MatchEntry; mi: MatchInfo } {
  const Data: Record<string, PlayerData> = {}
  for (let i = 0; i < 10; i++) {
    const team = i < 5 ? 0 : 1
    const won = team === 0 ? win : !win
    const id = i === 0 ? 'me' : `p${fid}_${i}`
    Data[id] = {
      Id: id,
      ...(team ? { TeamId: 1 } : {}),
      OldRating: 2000 + i * 10,
      NewRating: 2000 + i * 10 + (won ? 20 : -20),
      DestructionScore: 3000 + 500 * i,
      LossesScore: 4000,
      ObjectivesCaptured: i % 3,
      DamageDealt: 500 + 50 * i,
      ...(withUnits
        ? { UnitData: { a: { Id: 1, SpawnTime: T0 + 5, DeathTime: T0 + 300 + 20 * i, KilledCount: 1 }, b: { Id: 1, SpawnTime: T0 + 10 } } }
        : {})
    }
  }
  const mi: MatchInfo = { StartTime: T0, EndTime: T0 + 1500, TotalPlayTimeInSec: 1500, Data }
  return { e: { matchId: String(fid), data: mi }, mi }
}

describe('BA rating', () => {
  it('没有排位局时返回 noRated', () => {
    expect(computeDragon3({ stbid: 'me', matches: [] })).toEqual({ error: 'noRated', stbid: 'me' })
  })

  it('本地有单局数据的局用完整版', () => {
    const a = entry(1, true, true)
    const b = entry(2, false, false)
    const r = computeDragon3({ stbid: 'me', matches: [a.e, b.e], full: { '1': a.mi } })
    if ('error' in r && r.error) throw new Error('noRated')
    const rows = (r as Exclude<typeof r, { error: 'noRated' }>).rows
    expect(rows.find((x) => x.fid === '1')?.full).toBe(true)
    expect(rows.find((x) => x.fid === '2')?.full).toBe(false)
    expect((r as { v3?: { fullCount: number } }).v3?.fullCount).toBe(1)
  })

  it('旧版分数原样保留，方便对比', () => {
    const list = [entry(1, true, false).e, entry(2, false, false).e, entry(3, true, false).e]
    const old = computeDragonScore({ stbid: 'me', matches: list })
    const r = computeDragon3({ stbid: 'me', matches: list })
    if ('error' in old || 'error' in r) throw new Error('noRated')
    expect(r.v3?.legacy.value).toBe(old.value)
  })

  it('预期 Rating 按公式随分差和预期胜率变化', () => {
    const g = RATING3.dragon
    expect(expectedRating(1, 0.5) - expectedRating(0, 0.5)).toBeCloseTo(g.g1, 12)
    expect(expectedRating(0, 0.7) - expectedRating(0, 0.5)).toBeCloseTo(0.2 * g.g2, 12)
  })
})
