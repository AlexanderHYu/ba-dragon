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

/** 问号浮窗里的说明 */
export const RATING_HINT =
  'Rating：这一局打得怎么样\n不看 ELO，只和本局兵种构成相同的玩家比\n1.00 是平均，绿色是全体前 20%，红色是后 20%'
export const DRAGON_HINT = '龙蛆分：这个人在他的分段里算不算强\n最近 20 场的 Rating 和同分段的预期比，1～10 分'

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
  const lines = [`Rating ${fmtRating(p.rating)}` + (p.ratingPct != null ? `（全体单局前 ${Math.max(1, Math.round((1 - p.ratingPct) * 100))}%）` : '')]
  lines.push('本局风格：' + (p.style ? STYLE_NAME[p.style] : '没有单位数据'))
  const z = p.ratingZ || {}
  for (const k of ['swing', 'des', 'dmg', 'save', 'eff'] as SubKey[]) {
    if (z[k] == null) continue
    let extra = ''
    if (k === 'swing' && p.ratingRaw?.swing != null) extra = `（胜率 ${sgn(p.ratingRaw.swing * 100)} 个百分点）`
    if (k === 'eff' && p.ratingRaw?.effRate != null) extra = `（${Math.round(p.ratingRaw.effRate * 100)}%）`
    lines.push(`${SUB_NAME[k]} ${sgn(z[k] as number)}${extra}`)
  }
  if (Object.keys(z).length) lines.push('分项是和同打法的人比，0 是普通，±1 是高 / 低一个标准差')
  return lines.join('\n')
}
