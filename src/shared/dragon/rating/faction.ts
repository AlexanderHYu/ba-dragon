// 阵营：对局 JSON 里没有阵营字段，按出兵推断。combat.json 里每个单位都有国家（1 = 俄、2 = 美），
// 一个人出的兵都是同一国；一队取多数（出过兵的人里）。纯函数、无 I/O。
import type { MatchInfo, PlayerData } from '../../types/batrace'
import raw from '../../game/combat.json'

export const RU = 1
export const US = 2

const UNITS = (raw as unknown as { units: Record<string, unknown[]> }).units
/** combat.json 单位数组里国家所在的位置（见 game/combat.ts 的 U.country） */
const COUNTRY = 9

const teamOf = (p: PlayerData): number => (p.TeamId == null ? 0 : p.TeamId)

/** 一个人的阵营：出过的兵里最多的国家；没有出兵或单位查不到时为 null */
export function factionOf(p: PlayerData, units: Record<string, unknown[]> = UNITS): number | null {
  const c = new Map<number, number>()
  for (const u of Object.values(p?.UnitData || {})) {
    const e = units[String(u.Id)]
    const k = e ? Number(e[COUNTRY]) : NaN
    if (k === RU || k === US) c.set(k, (c.get(k) || 0) + 1)
  }
  let best: number | null = null
  let n = 0
  for (const [k, v] of c) if (v > n) [best, n] = [k, v]
  return best
}

/** 两队的阵营 [A 队, B 队]：队里出过兵的人取多数，平票或认不出为 null */
export function teamFactions(mi: MatchInfo, units: Record<string, unknown[]> = UNITS): [number | null, number | null] {
  const out: [number | null, number | null] = [null, null]
  for (const t of [0, 1] as const) {
    const c = new Map<number, number>()
    for (const p of Object.values(mi?.Data || {})) {
      if (teamOf(p) !== t) continue
      const f = factionOf(p, units)
      if (f != null) c.set(f, (c.get(f) || 0) + 1)
    }
    const e = [...c].sort((a, b) => b[1] - a[1])
    out[t] = e.length && (e.length === 1 || e[0][1] > e[1][1]) ? e[0][0] : null
  }
  return out
}

/** 美俄对局里从 A 队看：A 俄 B 美为 +1，A 美 B 俄为 −1；内战或认不出为 0 */
export function factionSign(fA: number | null, fB: number | null): number {
  if (fA == null || fB == null || fA === fB) return 0
  return fA === RU ? 1 : -1
}
