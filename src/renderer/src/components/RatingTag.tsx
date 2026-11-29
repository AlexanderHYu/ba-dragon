// 单局 Rating 后面的「龙」「蛆」小字：前 20% 龙、后 20% 蛆，中间段不显示。
// 颜色跟随外层的 Rating 数字（绿 / 红），和玩家龙蛆分的金白徽章（Mark）区分开。只放在单局 Rating 后面，平均值不标。
import { RATING_TAG_TIP, ratingTag } from './rating'

export default function RatingTag({ v }: { v: number | null | undefined }): React.JSX.Element | null {
  const t = ratingTag(v)
  if (!t) return null
  return (
    <span className="rt-tag" title={RATING_TAG_TIP[t]}>
      {t}
    </span>
  )
}
