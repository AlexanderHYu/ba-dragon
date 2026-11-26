// 问号提示：鼠标停上去（或键盘聚焦）显示浮窗。浮窗挂在 body 上，不会被表格、卡片的滚动区域裁掉。
import { useState } from 'react'
import { createPortal } from 'react-dom'

export default function Hint({ text }: { text: string }): React.JSX.Element {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  const show = (e: React.SyntheticEvent<HTMLSpanElement>): void => {
    const r = e.currentTarget.getBoundingClientRect()
    const half = 150
    setPos({ x: Math.min(window.innerWidth - half - 8, Math.max(half + 8, r.left + r.width / 2)), y: r.bottom + 6 })
  }
  const hide = (): void => setPos(null)
  return (
    <span
      className="hint"
      tabIndex={0}
      aria-label={text}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      onClick={(e) => e.stopPropagation()}
    >
      ?
      {pos &&
        createPortal(
          <span className="hint-pop" style={{ left: pos.x, top: pos.y }}>
            {text}
          </span>,
          document.body
        )}
    </span>
  )
}
