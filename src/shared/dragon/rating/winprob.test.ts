import { describe, expect, it } from 'vitest'
import { RU, US } from './faction'
import type { Rating3Model } from './model3'
import { RATING3 } from './model3'
import { subZ } from './rating'
import { winLogitA, winProbA } from './winprob'

const base: Rating3Model = { ...RATING3, winProb: { edges: [0, 10], bL: [0.6, 0.4], bN: 2 } }
const withCtx: Rating3Model = {
  ...base,
  winProb: { ...base.winProb, bLF: { [RU]: [0.7, 0.5], [US]: [0.5, 0.3] }, fac: [0.1, 0.2], side: { '23': 0.3 }, mapFac: { '23': 0.05 } }
}

describe('胜率模型：阵营和地图', () => {
  it('没有阵营 / 地图项时和只看损失差的公式一样', () => {
    const z = winLogitA(12, 1000, 3000, 1, { fA: RU, fB: US, map: 23 }, base)
    expect(1 / (1 + Math.exp(-z))).toBeCloseTo(winProbA(12, 2, 1, base), 12)
  })

  it('损失按损失方阵营取系数，再加阵营项、地图 A 方项、地图阵营项', () => {
    // 12 分钟在第 2 段：A 俄损失 1000，B 美损失 3000
    const z = winLogitA(12, 1000, 3000, 0, { fA: RU, fB: US, map: 23 }, withCtx)
    expect(z).toBeCloseTo((0.3 * 3000 - 0.5 * 1000) / 1000 + 0.2 + 0.3 + 0.05, 12)
  })

  it('A 美 B 俄时阵营项取反；内战只有地图 A 方项；不认识的地图没有地图项', () => {
    const swap = winLogitA(3, 0, 0, 0, { fA: US, fB: RU, map: 23 }, withCtx)
    expect(swap).toBeCloseTo(-0.1 + 0.3 - 0.05, 12)
    expect(winLogitA(3, 0, 0, 0, { fA: RU, fB: RU, map: 23 }, withCtx)).toBeCloseTo(0.3, 12)
    expect(winLogitA(3, 0, 0, 0, { fA: RU, fB: US, map: 99 }, withCtx)).toBeCloseTo(0.1, 12)
  })

  it('阵营认不出时退回对称系数，不加阵营项', () => {
    const z = winLogitA(3, 1000, 2000, 0, { fA: null, fB: US, map: null }, withCtx)
    expect(z).toBeCloseTo(0.6, 12)
  })
})

describe('分项基准的阵营偏移', () => {
  it('美俄对局里俄方基准加 fac、美方减 fac，内战不变', () => {
    const m: Rating3Model = JSON.parse(JSON.stringify(RATING3))
    m.subs.dmg.fac = 0.2
    const roles = { armor: 1, inf: 0, recon: 0, arty: 0, aa: 0, heli: 0, jet: 0 }
    const sd = m.subs.dmg.sigma.armor
    expect(subZ('dmg', 0.5, roles, m, 1)).toBeCloseTo(subZ('dmg', 0.5, roles, m, 0) - 0.2 / sd, 12)
    expect(subZ('dmg', 0.5, roles, m, -1)).toBeCloseTo(subZ('dmg', 0.5, roles, m, 0) + 0.2 / sd, 12)
  })
})
