// 胜率模型（不含 ELO）：只看到第 t 分钟为止双方的累计兵力损失和在线人数。
// ELO 预期属于龙蛆分，不进这里，所以人数相同时开局是 50%。
import { RATING3, type Rating3Model } from './model3'

/** 第 t 分钟时，每 1000 分损失差对应的 logit 系数（按分段取） */
export function lossCoef(tMin: number, m: Rating3Model = RATING3): number {
  const { edges, bL } = m.winProb
  let i = 0
  while (i + 1 < edges.length && tMin >= edges[i + 1]) i++
  return bL[Math.min(i, bL.length - 1)]
}

/**
 * A 队的胜率。
 * @param lossDiffK （B 队累计损失 − A 队累计损失）÷ 1000，损失分的尺度
 * @param nDiff A 队在线人数 − B 队在线人数
 */
export function winProbA(tMin: number, lossDiffK: number, nDiff: number, m: Rating3Model = RATING3): number {
  const z = lossCoef(tMin, m) * lossDiffK + m.winProb.bN * nDiff
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))
}
