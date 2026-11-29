// 复盘页：按兵力损失估计的 A 队胜率曲线（BA rating 的战局摆动就是按这条曲线分的）
import { useRef, useState } from 'react'
import { MODEL } from '@shared/dragon'
import type { MatchReport } from '@shared/match'
import Hint from '../../components/Hint'

const W = 720
const H = 200
const PAD = { l: 36, r: 12, t: 12, b: 24 }
const pct = (p: number): string => Math.round(p * 100) + '%'

export default function WinProb({ r }: { r: MatchReport }): React.JSX.Element | null {
  const wp = r.winProb
  const svg = useRef<SVGSVGElement>(null)
  const [hover, setHover] = useState<{ x: number; t: number; p: number } | null>(null)
  if (!wp || wp.curve.length < 2) return null
  const tMax = Math.max(r.durationSec / 60, wp.curve[wp.curve.length - 1].t, 1)
  const x = (t: number): number => PAD.l + (t / tMax) * (W - PAD.l - PAD.r)
  const y = (p: number): number => PAD.t + (1 - p) * (H - PAD.t - PAD.b)
  // 阶梯线：胜率在两次事件之间不变
  let d = `M${x(wp.curve[0].t)},${y(wp.curve[0].p)}`
  for (let i = 1; i < wp.curve.length; i++) d += `H${x(wp.curve[i].t)}V${y(wp.curve[i].p)}`
  const area = (above: boolean): string => {
    let s = `M${x(0)},${y(0.5)}`
    for (let i = 0; i < wp.curve.length; i++) {
      const p = above ? Math.max(0.5, wp.curve[i].p) : Math.min(0.5, wp.curve[i].p)
      if (i) s += `H${x(wp.curve[i].t)}`
      s += `V${y(p)}`
    }
    return s + `H${x(tMax)}V${y(0.5)}Z`
  }
  const name = new Map(r.players.map((p) => [p.id, p.name]))
  // 下面的文字列表只列影响最大的 5 次（图上的圆点全部保留，悬停看详情）
  const top = [...wp.events]
    .sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before))
    .slice(0, 5)
    .sort((a, b) => a.t - b.t)
  const unitName = (id: number): string => (MODEL.units[String(id)] && MODEL.units[String(id)][2]) || '单位#' + id
  const ticks = [0, 0.25, 0.5, 0.75, 1]
  const minTicks: number[] = []
  for (let m = 0; m <= tMax; m += tMax > 40 ? 10 : 5) minTicks.push(m)

  const onMove = (e: React.MouseEvent<SVGSVGElement>): void => {
    const box = svg.current?.getBoundingClientRect()
    if (!box) return
    const vx = ((e.clientX - box.left) / box.width) * W
    const t = Math.min(tMax, Math.max(0, ((vx - PAD.l) / (W - PAD.l - PAD.r)) * tMax))
    let p = wp.curve[0].p
    for (const c of wp.curve) if (c.t <= t) p = c.p
    setHover({ x: x(t), t, p })
  }

  return (
    <div className="card wp-card">
      <h2>
        胜率曲线
        <Hint text={'实时胜率，依据双方累计兵力损失、在场人数、地图 A / B 方和阵营估算。\n每次阵亡引起的胜率变化计入相关玩家，即 Rating 的「战局摆动」分项。\n圆点标出胜率变化最大的阵亡，颜色对应损失方。'} />
      </h2>
      <div className="wp-box">
        <svg
          ref={svg}
          viewBox={`0 0 ${W} ${H}`}
          className="wp-svg"
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
          role="img"
          aria-label="A 队胜率曲线"
        >
          {ticks.map((p) => (
            <g key={p}>
              <line x1={PAD.l} x2={W - PAD.r} y1={y(p)} y2={y(p)} className={p === 0.5 ? 'wp-mid' : 'wp-grid'} />
              <text x={PAD.l - 6} y={y(p) + 4} className="wp-ax" textAnchor="end">
                {pct(p)}
              </text>
            </g>
          ))}
          {minTicks.map((m) => (
            <text key={m} x={x(m)} y={H - 6} className="wp-ax" textAnchor="middle">
              {m}′
            </text>
          ))}
          <path d={area(true)} className="wp-a" />
          <path d={area(false)} className="wp-b" />
          <path d={d} className="wp-line" />
          <text x={PAD.l + 6} y={PAD.t + 12} className="wp-lab">A 队领先</text>
          <text x={PAD.l + 6} y={H - PAD.b - 6} className="wp-lab">B 队领先</text>
          {wp.events.map((e, i) => (
            <circle key={i} cx={x(e.t)} cy={y(e.after)} r={4.5} className={'wp-ev t' + e.team}>
              <title>
                {`${e.t.toFixed(1)} 分钟：${name.get(e.pid) || e.pid} 损失 ${unitName(e.unitId)}（${Math.round(e.value)} 分）\nA 队胜率 ${pct(e.before)} → ${pct(e.after)}`}
              </title>
            </circle>
          ))}
          {hover && <line x1={hover.x} x2={hover.x} y1={PAD.t} y2={H - PAD.b} className="wp-cross" />}
        </svg>
        {hover && (
          <div className="wp-tip" style={{ left: `${(hover.x / W) * 100}%` }}>
            {hover.t.toFixed(1)} 分钟 · A 队 {pct(hover.p)}
          </div>
        )}
      </div>
      {!!top.length && (
        <ul className="wp-events">
          {top.map((e, i) => (
            <li key={i}>
              <span className="m">{e.t.toFixed(1)}′</span>
              <span className={'t' + e.team}>{name.get(e.pid) || e.pid}</span> 损失 {unitName(e.unitId)}（{Math.round(e.value)} 分），A 队胜率{' '}
              {pct(e.before)} → {pct(e.after)}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
