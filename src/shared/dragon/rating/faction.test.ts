import { describe, expect, it } from 'vitest'
import type { MatchInfo, PlayerData } from '../../types/batrace'
import { factionOf, factionSign, RU, teamFactions, US } from './faction'

// 假单位表：1、2 是俄制，3 是美制（国家在第 10 位，和 combat.json 一样）
const units: Record<string, unknown[]> = {
  '1': ['T-90', 0, 0, 0, 0, 0, 0, 0, 0, RU],
  '2': ['BMP-3', 0, 0, 0, 0, 0, 0, 0, 0, RU],
  '3': ['M1A2', 0, 0, 0, 0, 0, 0, 0, 0, US]
}
const player = (id: number, team: number, ids: number[]): PlayerData =>
  ({ Id: id, TeamId: team || undefined, UnitData: Object.fromEntries(ids.map((u, i) => [String(i), { Id: u }])) }) as unknown as PlayerData
const match = (ps: PlayerData[]): MatchInfo => ({ Data: Object.fromEntries(ps.map((p) => [String(p.Id), p])) }) as unknown as MatchInfo

describe('阵营推断', () => {
  it('一个人取出兵最多的国家，没有出兵或单位查不到为 null', () => {
    expect(factionOf(player(1, 0, [1, 2, 2]), units)).toBe(RU)
    expect(factionOf(player(1, 0, [3]), units)).toBe(US)
    expect(factionOf(player(1, 0, []), units)).toBeNull()
    expect(factionOf(player(1, 0, [99]), units)).toBeNull()
  })

  it('一队取多数，TeamId 缺失算 A 队；平票为 null', () => {
    const mi = match([player(1, 0, [1]), player(2, 0, [2]), player(3, 0, []), player(4, 1, [3]), player(5, 1, [3])])
    expect(teamFactions(mi, units)).toEqual([RU, US])
    expect(teamFactions(match([player(1, 0, [1]), player(2, 0, [3])]), units)[0]).toBeNull()
  })

  it('美俄对局从 A 队看：A 俄为 +1、A 美为 −1，内战和认不出为 0', () => {
    expect(factionSign(RU, US)).toBe(1)
    expect(factionSign(US, RU)).toBe(-1)
    expect(factionSign(RU, RU)).toBe(0)
    expect(factionSign(null, US)).toBe(0)
  })
})
