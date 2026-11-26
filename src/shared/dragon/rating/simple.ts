// 简版 Rating：只有「最近对局」列表数据（没有单位明细）时，用回归估完整版 Rating。
// 输入只用列表里有的东西：摧毁分、损失分、占点、胜负、全队交换、在线人数，加上这个人的风格档案。
// 回归系数由 scripts/fit-rating3.ts 在有完整数据的对局上拟合（RATING3.simple）。
import { num, type MatchEntry, type PlayerData } from '../../types/batrace'
import type { RoleShare } from '../model'
import { detectInactive, isRated, tradeMult } from '../score'
import { RATING3, type Rating3Model } from './model3'

const C_SCORE = 200
const teamOf = (p: PlayerData): number => (p.TeamId == null ? 0 : p.TeamId)

/** 简版特征，顺序和 RATING3.simple.names 一致。观战或找不到人时返回 null */
export function simpleX(entry: MatchEntry, stbid: string | number, roles: RoleShare, winnerTeam?: number | null): number[] | null {
  const d = entry?.data || {}
  const all = Object.values(d.Data || {}).filter((p) => teamOf(p) === 0 || teamOf(p) === 1)
  const me = all.find((p) => String(p.Id) === String(stbid))
  if (!me) return null
  const t = teamOf(me)
  const inactive = detectInactive(d)
  const on = all.filter((p) => !inactive.has(String(p.Id)))
  const pool = on.length ? on : all
  const avg = (f: (p: PlayerData) => number): number => pool.reduce((s, p) => s + f(p), 0) / (pool.length || 1)
  // 和玩家龙蛆分一样：自己按风格档案估交换倍数，别人按 1
  const tm = tradeMult({ Id: me.Id }, roles)
  const D = num(me.DestructionScore)
  const L = num(me.LossesScore)
  const des = Math.log2((D * tm.k + C_SCORE) / (avg((p) => num(p.DestructionScore)) + C_SCORE))
  const save = -Math.log2((L * tm.l + C_SCORE) / (avg((p) => num(p.LossesScore)) + C_SCORE))
  const kd = Math.log2((D * tm.k + C_SCORE) / (L * tm.l + C_SCORE))
  const obj = Math.log2((num(me.ObjectivesCaptured) + 1) / (avg((p) => num(p.ObjectivesCaptured)) + 1))
  let S = 0.5
  if (isRated(me)) S = (me.NewRating as number) > (me.OldRating as number) ? 1 : 0
  else if (winnerTeam === 0 || winnerTeam === 1) S = winnerTeam === t ? 1 : 0
  const tdl = all.filter((p) => teamOf(p) === t).reduce((s, p) => s + num(p.DestructionScore) - num(p.LossesScore), 0) / 1000
  const non = on.filter((p) => teamOf(p) === t).length - on.filter((p) => teamOf(p) === 1 - t).length
  return [1, des, save, kd, obj, S, tdl, non, S * des, S * save, roles.inf || 0, roles.recon || 0, roles.arty || 0, roles.aa || 0, roles.heli || 0, roles.jet || 0]
}

export function simpleRating(x: number[], m: Rating3Model = RATING3): number {
  const c = m.simple.coef
  let r = 0
  for (let i = 0; i < Math.min(x.length, c.length); i++) r += x[i] * c[i]
  return Math.min(3, Math.max(0, r))
}
