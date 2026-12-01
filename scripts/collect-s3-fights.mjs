// 从官方 S3（s3.brokenarrowgame.tech/fights/fight_<号>.json）按对局号连续采集单局数据，供龙蛆分 3.0 重拟用。
// 只读公开文件，不带任何凭据；不碰 BATrace 的服务器。
//
// 规则：
// - 严格串行。两次请求的开始时间至少隔 GAP_MS（默认 1000，即每秒最多 1 次；不能小于 250），带 ±15% 抖动。
// - 403 / 401 / 非 JSON 的 200（人机验证页）：立即停止，不重试，不换方式绕过。
// - 429：按 Retry-After 等（最多 5 分钟），之后间隔加倍；连续 3 次 429 就停止。
// - 超时、5xx、网络错误：等 30 秒重试一次；再失败记为 err（下次运行会重试），连续 5 个号失败就停止。
// - 数据目录里放一个名为 STOP 的文件，做完当前请求就退出。已经有结果的号不会重复请求。
//
// 用法：
//   node scripts/collect-s3-fights.mjs locate <ISO 时间> <估计的号> [上限]   找第一个 StartTime ≥ 该时间的号（开始时间随号单调）
//   node scripts/collect-s3-fights.mjs scan <起号> <止号> [上限]              连续采集 [起号, 止号]
//   node scripts/collect-s3-fights.mjs stats                                  汇总 index.ndjson
// 环境变量：BA_DATA_DIR（默认 H:/github/ba-dragon-data/s3-2026-11-28），GAP_MS，PEAK_UTC（如 16-22），PEAK_GAP_MS
//
// 存储：raw/<号/1000>/<号>.json.gz 是原始响应（gzip），index.ndjson 每个号一行，log.txt 记开始、停止原因和汇总。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const S3 = process.env.S3_BASE || 'https://s3.brokenarrowgame.tech/fights/fight_' // S3_BASE 只给本地测试用
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS) || 20000
const RETRY_WAIT_MS = Number(process.env.RETRY_WAIT_MS ?? 30000)
const DIR = process.env.BA_DATA_DIR || 'H:/github/ba-dragon-data/s3-2026-11-28'
const GAP0 = Math.max(250, Number(process.env.GAP_MS) || 1000)
// 高峰时段（UTC 小时，左闭右开，默认 16-22，即欧洲晚上）用更长的间隔 PEAK_GAP_MS（默认同 GAP_MS）
const PEAK = (process.env.PEAK_UTC || '16-22').split('-').map(Number).filter(Number.isFinite)
const PEAK_GAP = Math.max(GAP0, Number(process.env.PEAK_GAP_MS) || GAP0)
const INDEX = path.join(DIR, 'index.ndjson')
const LOG = path.join(DIR, 'log.txt')
const STOPFILE = path.join(DIR, 'STOP')
fs.mkdirSync(path.join(DIR, 'raw'), { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => new Date().toISOString()
const log = (s) => {
  console.log(s)
  fs.appendFileSync(LOG, `${now()} ${s}\n`)
}
class Stop extends Error {}

// ---------- 已有结果 ----------
/** id → 最后一条记录 */
const done = new Map()
if (fs.existsSync(INDEX))
  for (const line of fs.readFileSync(INDEX, 'utf8').split('\n')) {
    if (!line) continue
    try {
      const r = JSON.parse(line)
      done.set(r.id, r)
    } catch {
      /* 写了一半的最后一行，忽略 */
    }
  }
const finished = (id) => {
  const r = done.get(id)
  return r && (r.s === 200 || r.s === 404)
}
const rawPath = (id) => path.join(DIR, 'raw', String(Math.floor(id / 1000)), id + '.json.gz')

// ---------- 对局摘要 ----------
const teamOf = (p) => (p.TeamId == null ? 0 : p.TeamId)
const isRated = (p) =>
  typeof p.OldRating === 'number' && typeof p.NewRating === 'number' && Math.abs(p.NewRating - p.OldRating) >= 0.01
function summary(j) {
  const ps = Object.values(j?.Data || {})
  const inTeams = ps.filter((p) => teamOf(p) === 0 || teamOf(p) === 1)
  const r5 = inTeams.length === 10 && inTeams.filter((p) => teamOf(p) === 0).length === 5 && inTeams.every(isRated)
  return { type: j?.Type ?? null, map: j?.MapId ?? null, st: j?.StartTime ?? null, et: j?.EndTime ?? null, n: inTeams.length, r5 }
}

// ---------- 请求 ----------
let gap = GAP0
let last = 0
let sent = 0
let cap = Infinity
let consecFail = 0
const stat = { 200: 0, 404: 0, err: 0, r5: 0, bytes: 0, wire: 0, ms: [] }

/** 读响应体。读的过程中超时或断线时返回 Error，不往外抛 */
const readBody = (res) => res.text().catch((e) => (e instanceof Error ? e : new Error(String(e))))
const drop = (res) => res.body?.cancel().catch(() => {})

async function request(id) {
  for (let attempt = 0, r429 = 0; ; ) {
    if (fs.existsSync(STOPFILE)) throw new Stop('发现 STOP 文件，按要求停止')
    if (sent >= cap) throw new Stop(`达到本次请求上限 ${cap}`)
    const h = new Date().getUTCHours()
    const g = PEAK.length === 2 && h >= PEAK[0] && h < PEAK[1] ? Math.max(gap, PEAK_GAP) : gap
    const wait = last + g * (0.85 + Math.random() * 0.3) - Date.now()
    if (wait > 0) await sleep(wait)
    last = Date.now()
    sent++
    let res = null
    let netErr = null
    try {
      res = await fetch(S3 + id + '.json', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch (e) {
      netErr = e
    }
    const ms = Date.now() - last
    if (res) {
      const ct = res.headers.get('content-type') || ''
      const server = res.headers.get('server') || ''
      if (res.status === 401 || res.status === 403) {
        const b = await readBody(res)
        const body = (typeof b === 'string' ? b : '').slice(0, 300)
        const cf = /cloudflare/i.test(server) || /cf-ray|Just a moment|Attention Required|challenge/i.test(body)
        throw new Stop(`HTTP ${res.status}${cf ? '（Cloudflare 拦截）' : ''}，停止，不重试。号 ${id}，server=${server}，body=${JSON.stringify(body.slice(0, 120))}`)
      }
      if (res.status === 404) {
        await drop(res)
        return { s: 404, ms }
      }
      if (res.status === 429) {
        await drop(res)
        if (++r429 >= 3) throw new Stop('连续 3 次 HTTP 429，停止')
        const ra = Number(res.headers.get('retry-after'))
        const w = Math.min(300000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 60000)
        gap = Math.min(10000, gap * 2)
        log(`HTTP 429，等 ${Math.round(w / 1000)} 秒，间隔调到 ${gap} 毫秒`)
        await sleep(w)
        continue
      }
      if (res.ok) {
        // 响应头到了、响应体读到一半超时或断线：按网络错误处理（重试一次），不能让异常把整个进程带走
        const text = await readBody(res)
        if (text instanceof Error) {
          netErr = text
        } else {
          if (!/json/i.test(ct) && !/^\s*[{[]/.test(text))
            throw new Stop(`HTTP 200 但不是 JSON（可能是人机验证页），停止。号 ${id}，content-type=${ct}`)
          let j
          try {
            j = JSON.parse(text)
          } catch {
            throw new Stop(`HTTP 200 但 JSON 解析失败，停止。号 ${id}`)
          }
          return { s: 200, ms, text, j, wire: Number(res.headers.get('content-length')) || null, ce: res.headers.get('content-encoding') }
        }
      } else {
        await drop(res)
        netErr = new Error('HTTP ' + res.status)
      }
    }
    if (attempt >= 1) return { s: 'err', ms, reason: String(netErr?.message || netErr) }
    attempt++
    log(`号 ${id}：${netErr?.message || netErr}，${Math.round(RETRY_WAIT_MS / 1000)} 秒后重试一次`)
    await sleep(RETRY_WAIT_MS)
  }
}

/** 请求一个号并落盘、记 index。已有结果就直接返回记录。 */
async function fetchId(id) {
  if (finished(id)) return done.get(id)
  const r = await request(id)
  const rec = { id, s: r.s, ms: r.ms, at: now() }
  if (r.s === 200) {
    const file = rawPath(id)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const gz = zlib.gzipSync(r.text)
    fs.writeFileSync(file + '.tmp', gz)
    fs.renameSync(file + '.tmp', file)
    Object.assign(rec, { b: r.text.length, gz: gz.length, wire: r.wire, ce: r.ce }, summary(r.j))
    stat[200]++
    stat.bytes += r.text.length
    stat.wire += r.wire || r.text.length
    if (rec.r5) stat.r5++
    consecFail = 0
  } else if (r.s === 404) {
    stat[404]++
    consecFail = 0
  } else {
    rec.reason = r.reason
    stat.err++
    if (++consecFail >= 5) {
      fs.appendFileSync(INDEX, JSON.stringify(rec) + '\n')
      throw new Stop('连续 5 个号请求失败，停止')
    }
  }
  stat.ms.push(r.ms)
  fs.appendFileSync(INDEX, JSON.stringify(rec) + '\n')
  done.set(id, rec)
  return rec
}

function progressLine(i, total, t0) {
  const el = (Date.now() - t0) / 1000
  const rate = sent / Math.max(el, 1)
  const left = (total - i) / Math.max(rate, 0.01)
  const ms = stat.ms.slice(-200).sort((a, b) => a - b)
  return (
    `进度 ${i}/${total} | 本次请求 ${sent}（${rate.toFixed(2)} 次/秒）| 200:${stat[200]} 404:${stat[404]} err:${stat.err} | 排位5v5 ${stat.r5}` +
    ` | 平均 ${stat[200] ? Math.round(stat.bytes / stat[200] / 1024) : 0} KB，传输 ${(stat.wire / 1048576).toFixed(0)} MB` +
    ` | 延迟中位 ${ms[ms.length >> 1] ?? '-'} ms | 剩余约 ${(left / 3600).toFixed(1)} 小时`
  )
}

async function main() {
  const [cmd, ...a] = process.argv.slice(2)
  const t0 = Date.now()
  if (cmd === 'scan') {
    const [lo, hi] = [Number(a[0]), Number(a[1])]
    if (!(lo > 0 && hi >= lo)) throw new Error('号段不对')
    cap = Number(a[2]) || Infinity
    const todo = []
    for (let id = lo; id <= hi; id++) if (!finished(id)) todo.push(id)
    log(`scan ${lo}..${hi}：共 ${hi - lo + 1} 个号，待请求 ${todo.length}，间隔 ${gap} 毫秒，上限 ${cap}`)
    let i = 0
    for (const id of todo) {
      await fetchId(id)
      i++
      if (i % 200 === 0) {
        const line = progressLine(i, todo.length, t0)
        console.log(line)
        fs.writeFileSync(path.join(DIR, 'progress.txt'), `${now()} scan ${lo}..${hi}\n${line}\n`)
      }
    }
    log(`scan ${lo}..${hi} 完成。` + progressLine(i, todo.length, t0))
  } else if (cmd === 'locate') {
    const T = Date.parse(a[0]) / 1000
    let guess = Number(a[1])
    cap = Number(a[2]) || 80
    if (!Number.isFinite(T) || !(guess > 0)) throw new Error('用法：locate <ISO 时间> <估计的号>')
    /** 从 id 往后找第一个存在的对局，返回 [号, StartTime] */
    const probe = async (id) => {
      for (let k = 0; k < 30; k++) {
        const r = await fetchId(id + k)
        if (r.s === 200 && r.st) return [id + k, r.st]
      }
      throw new Stop(`号 ${id} 往后 30 个都没有对局`)
    }
    // 先按每号约 4.9 秒的速度用指数步长夹住，再二分
    let [id0, st0] = await probe(guess)
    let lo, hi
    if (st0 >= T) {
      hi = id0
      let step = Math.max(500, Math.round((st0 - T) / 4.9))
      for (;;) {
        const [id, st] = await probe(Math.max(1, hi - step))
        if (st < T) { lo = id; break }
        hi = id
        step *= 2
      }
    } else {
      lo = id0
      let step = Math.max(500, Math.round((T - st0) / 4.9))
      for (;;) {
        const [id, st] = await probe(lo + step)
        if (st >= T) { hi = id; break }
        lo = id
        step *= 2
      }
    }
    // top：搜索上界。[top, hi) 已确认没有对局，所以答案在 (lo, top) 或正好是 hi
    let top = hi
    while (top - lo > 30) {
      const mid = Math.floor((lo + top) / 2)
      const [id, st] = await probe(mid)
      if (id >= top) { top = mid; continue }
      if (st >= T) hi = top = id
      else lo = id
    }
    log(`locate ${a[0]}：第一个 StartTime ≥ 该时间的号在 (${lo}, ${hi}] 内（本次请求 ${sent} 次）`)
    console.log(JSON.stringify({ time: a[0], lo, hi }))
  } else if (cmd === 'stats') {
    const c = { 200: 0, 404: 0, err: 0, r5: 0, b: 0, gz: 0 }
    let minId = Infinity, maxId = 0
    for (const r of done.values()) {
      c[r.s] = (c[r.s] || 0) + 1
      if (r.r5) c.r5++
      c.b += r.b || 0
      c.gz += r.gz || 0
      minId = Math.min(minId, r.id)
      maxId = Math.max(maxId, r.id)
    }
    console.log(JSON.stringify({ ids: done.size, minId, maxId, ...c, rawMB: Math.round(c.b / 1048576), gzMB: Math.round(c.gz / 1048576) }))
  } else {
    console.error('用法见文件头注释')
    process.exit(1)
  }
}

main()
  .catch((e) => {
    log(`停止：${e.message}（本次请求 ${sent} 次）`)
    process.exitCode = e instanceof Stop ? 2 : 1
  })
