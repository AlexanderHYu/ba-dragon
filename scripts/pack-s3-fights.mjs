// 把 collect-s3-fights.mjs 存的零散原始文件按「号/1000」打包，省 exFAT 大簇的空间（exFAT 上一个小文件至少占一个簇：F 盘 512 KB、H 盘 128 KB）。
// 不发任何网络请求。
//
//   node scripts/pack-s3-fights.mjs pack     raw/<桶>/*.json.gz → packs/raw-<桶>.ndjson.gz（写完立刻读回校验）
//   node scripts/pack-s3-fights.mjs verify   index 里每个 200 的号都要在包里；有零散文件的逐字节比对；fit/ 里的导出文件逐个比对
//   node scripts/pack-s3-fights.mjs clean    先跑一遍 verify，全部通过才删除已打包的零散文件和 fit/（fit/ 可用 export 脚本重新生成）
// 环境变量：BA_DATA_DIR（默认 H:/github/ba-dragon-data/s3-2026-11-28）
//
// 包的格式：gzip 的 NDJSON，按号排序，每行 {"id":号,"raw":<原始 JSON 原样>}。
// 原始响应里有换行时（目前没有）改存 {"id":号,"rawText":"<JSON 字符串>"}，同样能逐字节还原。
// 读法见 readPack()；Python：for line in gzip.open(p, "rt", encoding="utf-8"): json.loads(line)
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'

const DIR = process.env.BA_DATA_DIR || 'H:/github/ba-dragon-data/s3-2026-11-28'
const RAW = path.join(DIR, 'raw')
const PACKS = path.join(DIR, 'packs')
const FIT = path.join(DIR, 'fit')
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

/** 读一个包，返回 Map<号, 原始 JSON 文本> */
export function readPack(file) {
  const out = new Map()
  for (const line of zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n')) {
    if (!line) continue
    const m = /^\{"id":(\d+),"raw":/.exec(line)
    if (m) out.set(Number(m[1]), line.slice(m[0].length, -1))
    else {
      const r = JSON.parse(line)
      out.set(r.id, r.rawText)
    }
  }
  return out
}

function loadIndex() {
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
  return rows
}

const looseFiles = (bucket) => {
  const d = path.join(RAW, bucket)
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => /^\d+\.json\.gz$/.test(f)) : []
}

function pack() {
  fs.mkdirSync(PACKS, { recursive: true })
  const buckets = fs.existsSync(RAW) ? fs.readdirSync(RAW).filter((b) => /^\d+$/.test(b)).sort() : []
  let files = 0, inBytes = 0, outBytes = 0
  for (const b of buckets) {
    const loose = looseFiles(b)
    if (!loose.length) continue
    const target = path.join(PACKS, `raw-${b}.ndjson.gz`)
    // 已有包：把零散文件并进去（同号以零散文件为准）
    const merged = fs.existsSync(target) ? readPack(target) : new Map()
    for (const f of loose) {
      const id = Number(f.slice(0, -8))
      merged.set(id, zlib.gunzipSync(fs.readFileSync(path.join(RAW, b, f))).toString('utf8'))
    }
    const ids = [...merged.keys()].sort((x, y) => x - y)
    const lines = ids.map((id) => {
      const t = merged.get(id)
      return t.includes('\n') ? JSON.stringify({ id, rawText: t }) : `{"id":${id},"raw":${t}}`
    })
    const gz = zlib.gzipSync(lines.join('\n') + '\n', { level: 9 })
    fs.writeFileSync(target + '.tmp', gz)
    // 读回校验：每个号的文本都要和原来一样
    const back = readPack(target + '.tmp')
    if (back.size !== merged.size) throw new Error(`包 ${b} 读回条数不对：${back.size} ≠ ${merged.size}`)
    for (const [id, t] of merged) if (back.get(id) !== t) throw new Error(`包 ${b} 号 ${id} 读回内容不一致`)
    fs.renameSync(target + '.tmp', target)
    files += loose.length
    inBytes += [...merged.values()].reduce((s, t) => s + t.length, 0)
    outBytes += gz.length
  }
  console.log(`打包完成：${files} 个零散文件 → ${fs.readdirSync(PACKS).filter((f) => f.endsWith('.ndjson.gz')).length} 个包；原始 ${(inBytes / 2 ** 20).toFixed(0)} MB → 压缩 ${(outBytes / 2 ** 20).toFixed(0)} MB`)
}

/** 返回问题列表；空数组表示全部通过 */
function verify() {
  const rows = loadIndex()
  const problems = []
  const cache = new Map()
  const packOf = (id) => {
    const b = String(Math.floor(id / 1000))
    if (!cache.has(b)) {
      const f = path.join(PACKS, `raw-${b}.ndjson.gz`)
      cache.clear() // 号是排好序的，一次只留一个包在内存
      cache.set(b, fs.existsSync(f) ? readPack(f) : new Map())
    }
    return cache.get(b)
  }
  const ids200 = [...rows.values()].filter((r) => r.s === 200).map((r) => r.id).sort((x, y) => x - y)
  let checkedLoose = 0
  for (const id of ids200) {
    const t = packOf(id).get(id)
    if (t == null) { problems.push(`号 ${id} 不在包里`); continue }
    const loose = path.join(RAW, String(Math.floor(id / 1000)), id + '.json.gz')
    if (fs.existsSync(loose)) {
      checkedLoose++
      if (sha(zlib.gunzipSync(fs.readFileSync(loose)).toString('utf8')) !== sha(t)) problems.push(`号 ${id} 包里内容和零散文件不一致`)
    }
    try { JSON.parse(t) } catch { problems.push(`号 ${id} 包里的 JSON 解析失败`) }
  }
  // fit/ 里的导出文件：内容必须等于 {"matchInfo":<包里原文>}
  let checkedFit = 0
  const fitFiles = fs.existsSync(FIT) ? fs.readdirSync(FIT).filter((f) => /^m-\d+\.json$/.test(f)).map((f) => Number(f.slice(2, -5))).sort((x, y) => x - y) : []
  for (const id of fitFiles) {
    const t = packOf(id).get(id)
    checkedFit++
    if (t == null || fs.readFileSync(path.join(FIT, `m-${id}.json`), 'utf8') !== `{"matchInfo":${t}}`) problems.push(`fit/m-${id}.json 和包里内容对不上`)
  }
  console.log(`校验：index 里 200 的号 ${ids200.length} 个，逐字节比对零散文件 ${checkedLoose} 个，比对 fit/ 文件 ${checkedFit} 个，问题 ${problems.length} 个`)
  for (const p of problems.slice(0, 20)) console.log('  ' + p)
  return problems
}

function clean() {
  const problems = verify()
  if (problems.length) {
    console.log('校验没通过，什么都没删')
    process.exitCode = 1
    return
  }
  let n = 0
  for (const b of fs.existsSync(RAW) ? fs.readdirSync(RAW) : []) {
    for (const f of looseFiles(b)) {
      fs.unlinkSync(path.join(RAW, b, f))
      n++
    }
    if (!fs.readdirSync(path.join(RAW, b)).length) fs.rmdirSync(path.join(RAW, b))
  }
  let m = 0
  if (fs.existsSync(FIT)) {
    for (const f of fs.readdirSync(FIT).filter((f) => /^m-\d+\.json$/.test(f))) {
      fs.unlinkSync(path.join(FIT, f))
      m++
    }
    if (!fs.readdirSync(FIT).length) fs.rmdirSync(FIT)
  }
  console.log(`已删除零散原始文件 ${n} 个、fit/ 导出文件 ${m} 个（内容都在包里，fit/ 可用 export-s3-fights.mjs 重新生成）`)
}

const cmd = process.argv[2]
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  if (cmd === 'pack') pack()
  else if (cmd === 'verify') process.exitCode = verify().length ? 1 : 0
  else if (cmd === 'clean') clean()
  else {
    console.error('用法见文件头注释')
    process.exit(1)
  }
}
