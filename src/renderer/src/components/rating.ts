// 龙蛆分 3.0 的显示文字（复盘、档案、玩家页共用）
import type { StyleKey, SubKey } from '@shared/dragon'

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

const sgn = (v: number, d = 1): string => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(d)

/** 复盘页 Rating 的悬停说明：百分位、风格、五个分项（和同打法的人比，单位是标准差）、旧版分数 */
export function ratingTip(p: {
  rating: number | null
  ratingPct: number | null
  style: StyleKey | null
  ratingZ: Partial<Record<SubKey, number>> | null
  ratingRaw: { swing: number | null; effRate: number | null } | null
  score?: number | null
}): string {
  if (p.rating == null) return ''
  const lines = [`Rating ${fmtRating(p.rating)}` + (p.ratingPct != null ? `（全体单局前 ${Math.max(1, Math.round((1 - p.ratingPct) * 100))}%）` : '')]
  lines.push('本局风格：' + (p.style ? STYLE_NAME[p.style] : '没有单位数据'))
  const z = p.ratingZ || {}
  const parts: string[] = []
  for (const k of ['swing', 'des', 'dmg', 'save', 'eff'] as SubKey[]) {
    if (z[k] == null) continue
    let extra = ''
    if (k === 'swing' && p.ratingRaw?.swing != null) extra = `，胜率 ${sgn(p.ratingRaw.swing * 100)} 个百分点`
    if (k === 'eff' && p.ratingRaw?.effRate != null) extra = `，${Math.round(p.ratingRaw.effRate * 100)}%`
    parts.push(`${SUB_NAME[k]} ${sgn(z[k] as number)}${extra}`)
  }
  if (parts.length) lines.push('和同打法的人比（标准差）：' + parts.join('；'))
  if (p.score != null) lines.push(`旧版龙蛆分 ${p.score.toFixed(1)}`)
  return lines.join('\n')
}
