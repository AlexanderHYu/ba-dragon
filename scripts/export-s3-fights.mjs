// 把 collect-s3-fights.mjs 采集的原始数据导出成 fit-rating3.ts 能直接读的格式（m-<号>.json，内容 {"matchInfo": 原始 JSON}）。
// 只导出时间窗口内的排位 5v5（10 人、两边各 5、全员有 ELO 变化），按 StartTime 筛选。不发任何网络请求。
//
//   node scripts/export-s3-fights.mjs <开始 ISO> <结束 ISO> [输出目录]
//   例：node scripts/export-s3-fights.mjs 2026-11-20T16:00:00Z 2026-11-27T16:00:00Z
// 环境变量：BA_DATA_DIR（采集目录，默认 H:/github/ba-dragon-data/s3-2026-11-28）
// 输出目录别放在大簇的 exFAT 盘上（F 盘一个文件至少占 512 KB、H 盘 128 KB），放 C 盘（NTFS，4 KB 簇）之类的地方，用完可删。
// 之后：BA_DATA_DIRS=<输出目录> BA_PLAYER_DIR=H:/github/ba-dragon-data/2026-11-11 npx vite-node -c vitest.config.ts scripts/fit-rating3.ts
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { readPack } from './pack-s3-fights.mjs'

const DIR = process.env.BA_DATA_DIR || 'H:/github/ba-dragon-data/s3-2026-11-28'
const [from, to, outArg] = process.argv.slice(2)
const T0 = Date.parse(from) / 1000
const T1 = Date.parse(to) / 1000
if (!Number.isFinite(T0) || !Number.isFinite(T1) || T1 <= T0) {
  console.error('用法：node scripts/export-s3-fights.mjs <开始 ISO> <结束 ISO> [输出目录]')
  process.exit(1)
}
const OUT = outArg || path.join(DIR, 'fit')
fs.mkdirSync(OUT, { recursive: true })

const rows = new Map()
for (const line of fs.readFileSync(path.join(DIR, 'index.ndjson'), 'utf8').split('\n')) {
  if (!line) continue
  try {
    const r = JSON.parse(line)
    rows.set(r.id, r)
  } catch {
    /* 写了一半的行 */
  }
}
// 原文先从 pack-s3-fights.mjs 打的包里找，没打包的再读零散文件
let curBucket = null, curPack = new Map()
function rawOf(id) {
  const b = String(Math.floor(id / 1000))
  if (b !== curBucket) {
    const p = path.join(DIR, 'packs', `raw-${b}.ndjson.gz`)
    curBucket = b
    curPack = fs.existsSync(p) ? readPack(p) : new Map()
  }
  if (curPack.has(id)) return curPack.get(id)
  return zlib.gunzipSync(fs.readFileSync(path.join(DIR, 'raw', b, id + '.json.gz'))).toString('utf8')
}
let n = 0, skipped = 0
const wanted = [...rows.values()].filter((r) => r.s === 200 && r.r5 && r.st >= T0 && r.st < T1).sort((a, b) => a.id - b.id)
for (const r of wanted) {
  const out = path.join(OUT, `m-${r.id}.json`)
  if (fs.existsSync(out)) { skipped++; continue }
  fs.writeFileSync(out, `{"matchInfo":${rawOf(r.id)}}`)
  n++
}
console.log(`导出 ${n} 局到 ${OUT}（已存在跳过 ${skipped}）`)
