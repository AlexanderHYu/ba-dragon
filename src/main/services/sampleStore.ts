// 本地存着原始数据的对局：自己的对局（match 表）和为了算龙蛆分补拉的别人的对局（sample_match 表）。
// 补拉的局只存原始数据，不进对局档案和单位效能统计。
import type { MatchInfo } from '@shared/types/batrace'
import type { BatraceClient } from './batrace'
import type { Db } from './db'

/** 本地存着原始数据的对局（自己的对局 + 补拉的），fid → 原始数据。算玩家龙蛆分的完整版用 */
export function storedRaw(db: Db, fids: string[]): Record<string, MatchInfo> {
  const out: Record<string, MatchInfo> = {}
  const ids = [...new Set(fids.filter(Boolean))]
  if (!ids.length) return out
  const q = ids.map(() => '?').join(',')
  for (const table of ['sample_match', 'match']) {
    for (const r of db.all<{ fid: string; raw: string | null }>(`SELECT fid, raw FROM ${table} WHERE raw IS NOT NULL AND fid IN (${q})`, ids)) {
      try {
        out[r.fid] = JSON.parse(r.raw as string) as MatchInfo
      } catch {
        /* 坏了跳过 */
      }
    }
  }
  return out
}

/** 补拉一局别人的对局，只存原始数据（不进对局档案）。已有的不再请求，返回是否新拉到 */
export async function sampleMatch(client: BatraceClient, db: Db, fid: string): Promise<boolean> {
  if (db.get('SELECT fid FROM sample_match WHERE fid = ?', [fid]) || db.get('SELECT fid FROM match WHERE fid = ?', [fid])) return false
  const res = await client.matchById(fid)
  const mi = res?.matchInfo
  if (!mi?.Data || !Object.keys(mi.Data).length) return false
  db.run('INSERT OR REPLACE INTO sample_match (fid, raw, fetched_at) VALUES (?, ?, ?)', [fid, JSON.stringify(mi), Date.now()])
  return true
}
