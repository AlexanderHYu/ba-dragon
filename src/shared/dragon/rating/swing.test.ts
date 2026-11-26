import { describe, expect, it } from 'vitest'
import type { MatchInfo, PlayerData, UnitData } from '../../types/batrace'
import { computeSwing } from './swing'
import { winProbA } from './winprob'

const T0 = 1_000_000
// 单位 ID 不在单位表里时按价格 1 算，损失再按本人损失分缩放
const unit = (id: number, spawn: number, death?: number, extra: Partial<UnitData> = {}): UnitData => ({
  Id: id,
  SpawnTime: T0 + spawn,
  ...(death != null ? { DeathTime: T0 + death } : {}),
  ...extra
})
const player = (id: number, team: number, D: number, L: number, units: UnitData[], extra: Partial<PlayerData> = {}): PlayerData => ({
  Id: id,
  ...(team ? { TeamId: team } : {}),
  DestructionScore: D,
  LossesScore: L,
  UnitData: Object.fromEntries(units.map((u, i) => [String(i), u])),
  ...extra
})

function match(): MatchInfo {
  const data: Record<string, PlayerData> = {}
  // A 队前期亏、后期赚；B 队反过来
  for (let i = 0; i < 5; i++) {
    data[String(i + 1)] = player(i + 1, 0, 1000 + 300 * i, 800, [unit(900001, 10, 300 + 60 * i), unit(900001, 20, 1200), unit(900001, 30)], {
      ObjectivesCaptured: i
    })
    data[String(i + 11)] = player(i + 11, 1, 900, 1000 + 200 * i, [unit(900001, 10, 600 + 30 * i), unit(900001, 15, 900 + 30 * i), unit(900001, 25)])
  }
  return { StartTime: T0, EndTime: T0 + 1500, TotalPlayTimeInSec: 1500, Data: data }
}

const teamSum = (by: Record<string, number>, ids: number[]): number => ids.reduce((s, id) => s + by[String(id)], 0)
const A = [1, 2, 3, 4, 5]
const B = [11, 12, 13, 14, 15]

describe('战局摆动', () => {
  it('一队摆动之和 = 实际结果 − 开局胜率，两队互为相反数', () => {
    for (const w of [0, 1]) {
      const r = computeSwing(match(), { winnerTeam: w, leaveAt: new Map() })!
      expect(r.start).toBeCloseTo(0.5, 12)
      expect(teamSum(r.byPlayer, A)).toBeCloseTo((w === 0 ? 1 : 0) - 0.5, 9)
      expect(teamSum(r.byPlayer, B)).toBeCloseTo((w === 1 ? 1 : 0) - 0.5, 9)
    }
  })

  it('胜率随损失差单调', () => {
    let last = -1
    for (const d of [-5, -2, -0.5, 0, 0.5, 2, 5]) {
      const p = winProbA(12, d, 0)
      expect(p).toBeGreaterThan(last)
      last = p
    }
  })

  it('没有开局时间或单位数据时返回 null', () => {
    const mi = match()
    expect(computeSwing({ ...mi, StartTime: 0 }, { winnerTeam: 0, leaveAt: new Map() })).toBeNull()
    const bare: MatchInfo = { ...mi, Data: Object.fromEntries(Object.entries(mi.Data!).map(([k, p]) => [k, { ...p, UnitData: undefined }])) }
    expect(computeSwing(bare, { winnerTeam: 0, leaveAt: new Map() })).toBeNull()
  })

  it('掉线的人记离开造成的胜率下降，不分剩余部分', () => {
    const r0 = computeSwing(match(), { winnerTeam: 1, leaveAt: new Map() })!
    const r1 = computeSwing(match(), { winnerTeam: 1, leaveAt: new Map([['3', 5]]) })!
    expect(r1.byPlayer['3']).toBeLessThan(r0.byPlayer['3'])
    expect(teamSum(r1.byPlayer, A)).toBeCloseTo(-0.5, 9)
  })

  it('曲线从开局胜率开始，事件按时间排序', () => {
    const r = computeSwing(match(), { winnerTeam: 0, leaveAt: new Map() })!
    expect(r.curve[0]).toEqual({ t: 0, p: r.start })
    for (let i = 1; i < r.events.length; i++) expect(r.events[i].t).toBeGreaterThanOrEqual(r.events[i - 1].t)
  })
})
