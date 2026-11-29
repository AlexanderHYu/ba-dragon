// 单局 Rating 的显示（复盘、档案、玩家页共用）。
// 颜色和龙蛆分分开：Rating 高绿、低红、中间白；龙蛆分用金 / 白（scoreColor）。
import { RATING3, type StyleKey, type SubKey } from '@shared/dragon'

export const STYLE_NAME: Record<StyleKey, string> = {
  front: '填线为主',
  air: '空军为主',
  arty: '炮兵为主',
  mixed: '混编'
}

export const SUB_NAME: Record<SubKey, string> = {
  swing: '战局摆动',
  des: '摧毁',
  dmg: '伤害',
  save: '保存',
  eff: '有效出兵'
}

/** 1.00 制的 Rating，保留两位 */
export const fmtRating = (v: number | null | undefined): string => (v == null ? '—' : v.toFixed(2))

/** Rating 的颜色：全体单局前 20% 绿、后 20% 红、中间白 */
export function ratingColor(v: number | null | undefined): string {
  if (v == null) return 'var(--dim)'
  if (v >= RATING3.marks.dragon) return 'var(--rt-hi)'
  if (v <= RATING3.marks.qu) return 'var(--rt-lo)'
  return 'var(--text-hi)'
}

/** 单局龙 / 蛆：和颜色同一门槛，全体单局前 20% 为龙、后 20% 为蛆，中间不标。和玩家龙蛆分的金白徽章是两回事 */
export function ratingTag(v: number | null | undefined): '' | '龙' | '蛆' {
  if (v == null) return ''
  if (v >= RATING3.marks.dragon) return '龙'
  if (v <= RATING3.marks.qu) return '蛆'
  return ''
}
export const RATING_TAG_TIP: Record<'龙' | '蛆', string> = {
  龙: '本局龙：Rating 位于全体单局前 20%',
  蛆: '本局蛆：Rating 位于全体单局后 20%'
}

/** 问号浮窗里的说明 */
export const RATING_HINT =
  'Rating：单局表现评分，按本局兵种构成标准化，不含 ELO 修正。\n1.00 为平均水平；前 20% 为绿色并标「龙」，后 20% 为红色并标「蛆」。'
export const DRAGON_HINT = '龙蛆分：玩家在所处分段内的相对水平，1～10。\n依据最近 20 场 Rating 相对分段预期的偏差计算，近期权重更高。'

const sgn = (v: number, d = 1): string => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(d)

/** Rating 的悬停说明：百分位、风格、五个分项（和同打法的人比，单位是标准差） */
export function ratingTip(p: {
  rating: number | null
  ratingPct: number | null
  style: StyleKey | null
  ratingZ: Partial<Record<SubKey, number>> | null
  ratingRaw: { swing: number | null; effRate: number | null } | null
}): string {
  if (p.rating == null) return ''
  const tag = ratingTag(p.rating)
  const where = [p.ratingPct != null ? `全体单局前 ${Math.max(1, Math.round((1 - p.ratingPct) * 100))}%` : '', tag ? '本局' + tag : ''].filter(Boolean)
  const lines = [`Rating ${fmtRating(p.rating)}` + (where.length ? `（${where.join('，')}）` : '')]
  lines.push('本局风格：' + (p.style ? STYLE_NAME[p.style] : '无单位数据'))
  const z = p.ratingZ || {}
  for (const k of ['swing', 'des', 'dmg', 'save', 'eff'] as SubKey[]) {
    if (z[k] == null) continue
    let extra = ''
    if (k === 'swing' && p.ratingRaw?.swing != null) extra = `（胜率 ${sgn(p.ratingRaw.swing * 100)} 个百分点）`
    if (k === 'eff' && p.ratingRaw?.effRate != null) extra = `（${Math.round(p.ratingRaw.effRate * 100)}%）`
    lines.push(`${SUB_NAME[k]} ${sgn(z[k] as number)}${extra}`)
  }
  if (Object.keys(z).length) lines.push('分项为相对同兵种构成玩家的标准分，0 为平均，±1 为一个标准差。')
  return lines.join('\n')
}
