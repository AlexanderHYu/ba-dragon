// BA rating 的参数：单局 Rating（不看 ELO）和玩家龙蛆分（看 ELO）。
// 全部由 scripts/fit-rating3.ts 用真实数据拟合，存在 rating3.json。这里只声明形状。
// 设计见 docs/superpowers/specs/2026-11-26-rating-3.0-design.md
import raw from './rating3.json'
import type { RoleShare } from '../model'

/** 五个分项：战局摆动、摧毁、伤害、保存、有效出兵 */
export const SUB_KEYS = ['swing', 'des', 'dmg', 'save', 'eff'] as const
export type SubKey = (typeof SUB_KEYS)[number]

/** 本局风格：空军为主、炮兵为主、填线为主、混编 */
export const STYLE_KEYS = ['front', 'air', 'arty', 'mixed'] as const
export type StyleKey = (typeof STYLE_KEYS)[number]

export interface Rating3Model {
  /**
   * 胜率模型：logit P_A = bL[段] · 损失差(千分) + bN · 在线人数差；edges 是分段的起始分钟。
   * 知道两队阵营时（见 faction.ts）用下面几项，缺省时等于上式：
   *   损失按损失方阵营取系数 bLF[阵营][段]；加阵营项 s · fac[段]、地图 A 方项 side[地图]、地图阵营项 s · mapFac[地图]，
   *   s 是从 A 队看的阵营符号（A 俄 B 美为 +1，A 美 B 俄为 −1，内战为 0）
   */
  winProb: {
    edges: number[]
    bL: number[]
    bN: number
    bLF?: Record<string, number[]>
    fac?: number[]
    side?: Record<string, number>
    mapFac?: Record<string, number>
  }
  /** 各分项按兵种的均值和离散度（用未加权的数据拟合）；fac 是美俄对局里俄方的均值偏移（美方取反） */
  subs: Record<SubKey, { mu: RoleShare; sigma: RoleShare; fac?: number }>
  weights: Record<SubKey, number>
  /** Rating = 1 + scale · (c − center) */
  center: number
  scale: number
  /** 全体单局 Rating 的分位表（101 个点） */
  q: number[]
  /** 龙 / 蛆的 Rating 门槛（前 20% / 后 20%） */
  marks: { dragon: number; qu: number }
  /** 有效出兵：单位伤害达到这个值才算「打出了作用」 */
  effDmgMin: number
  /** 简版：只有列表数据时，用回归估完整版 Rating */
  simple: { names: string[]; coef: number[]; resSd: number }
  /** 龙蛆分：预期 Rating = g0 + g1 · 分差/400 + g2 · (E − 0.5)，d = (Rating − 预期) / sd */
  dragon: { g0: number; g1: number; g2: number; sd: number }
  /** 卡尔曼：r 是简版局的观测噪声，rFull 是完整版局的 */
  kalman: { P0: number; r: number; rFull: number; shortMin: number }
  /** 全体玩家龙蛆分（卡尔曼 m）的分位表 */
  playerPct: number[]
  meta: Record<string, unknown>
}

export const RATING3 = raw as unknown as Rating3Model
