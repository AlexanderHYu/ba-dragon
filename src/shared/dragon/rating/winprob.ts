// 胜率模型（不含 ELO）：到第 t 分钟为止双方的累计兵力损失、在线人数，以及地图 A / B 方和阵营带来的结构性差异。
// ELO 预期属于龙蛆分，不进这里。没有地图和阵营项时，人数相同的开局是 50%。
import type { MatchInfo } from '../../types/batrace'
import { factionSign, teamFactions } from './faction'
import { RATING3, type Rating3Model } from './model3'

/** 胜率模型要用的对局信息：两队阵营和地图 */
export interface WinCtx {
  fA: number | null
  fB: number | null
  map: number | null
}

export function winCtx(mi: MatchInfo): WinCtx {
  const [fA, fB] = teamFactions(mi)
  return { fA, fB, map: mi?.MapId != null ? Number(mi.MapId) : null }
}

const segOf = (tMin: number, edges: number[], n: number): number => {
  let i = 0
  while (i + 1 < edges.length && tMin >= edges[i + 1]) i++
  return Math.min(i, n - 1)
}

/** 第 t 分钟时，每 1000 分损失差对应的 logit 系数（按分段取） */
export function lossCoef(tMin: number, m: Rating3Model = RATING3): number {
  const { edges, bL } = m.winProb
  return bL[segOf(tMin, edges, bL.length)]
}

/**
 * A 队胜率的 logit。
 * @param lostA / lostB 两队到这一刻的累计损失（损失分的尺度）
 * @param nDiff A 队在线人数 − B 队在线人数
 * @param ctx 两队阵营和地图；为 null 时只用损失和人数
 */
export function winLogitA(
  tMin: number,
  lostA: number,
  lostB: number,
  nDiff: number,
  ctx: WinCtx | null = null,
  m: Rating3Model = RATING3
): number {
  const wp = m.winProb
  const i = segOf(tMin, wp.edges, wp.bL.length)
  let z = wp.bN * nDiff
  const kA = ctx?.fA != null ? wp.bLF?.[String(ctx.fA)] : undefined
  const kB = ctx?.fB != null ? wp.bLF?.[String(ctx.fB)] : undefined
  if (kA && kB) z += (kB[i] * lostB - kA[i] * lostA) / 1000
  else z += (wp.bL[i] * (lostB - lostA)) / 1000
  if (ctx) {
    const s = factionSign(ctx.fA, ctx.fB)
    const map = ctx.map != null ? String(ctx.map) : null
    if (s && wp.fac) z += s * (wp.fac[Math.min(i, wp.fac.length - 1)] ?? 0)
    if (map != null) {
      z += wp.side?.[map] ?? 0
      if (s) z += s * (wp.mapFac?.[map] ?? 0)
    }
  }
  return z
}

const sig = (z: number): number => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))

/**
 * A 队胜率（只看损失差和人数，不分阵营和地图）。
 * @param lossDiffK （B 队累计损失 − A 队累计损失）÷ 1000，损失分的尺度
 * @param nDiff A 队在线人数 − B 队在线人数
 */
export function winProbA(tMin: number, lossDiffK: number, nDiff: number, m: Rating3Model = RATING3): number {
  return sig(lossCoef(tMin, m) * lossDiffK + m.winProb.bN * nDiff)
}

/** A 队胜率（按阵营和地图） */
export function winProbCtx(tMin: number, lostA: number, lostB: number, nDiff: number, ctx: WinCtx | null, m: Rating3Model = RATING3): number {
  return sig(winLogitA(tMin, lostA, lostB, nDiff, ctx, m))
}
