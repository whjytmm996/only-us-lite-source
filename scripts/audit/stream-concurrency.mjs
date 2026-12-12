/**
 * 同一出口 IP 下，单路 vs 双路并发拉流对比。
 * 目的：验证「一个人看顺畅、两个人一起看就轮流缓冲」是否源站按 IP/连接限速。
 *
 * 用法：node scripts/audit/stream-concurrency.mjs "流浪地球" 6
 */
const BASE = process.env.BENCH_BASE || 'https://only-us-lite.pages.dev'
const q = process.argv[2] || '流浪地球'
const COUNT = Number(process.argv[3] || 6)
const now = () => performance.now()

async function get(url, asText = true) {
  const start = now()
  const res = await fetch(url, { redirect: 'follow' })
  const buf = Buffer.from(await res.arrayBuffer())
  return { status: res.status, bytes: buf.length, total: Math.round(now() - start), body: asText ? buf.toString('utf8') : '' }
}
function segments(text, base) {
  const lines = text.split('\n').map(l => l.trim())
  const out = []
  let dur = 0
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) dur = Number(line.slice(8).split(',')[0]) || 0
    else if (line && !line.startsWith('#')) {
      try {
        out.push({ url: new URL(line, base).toString(), dur })
      } catch {}
      dur = 0
    }
  }
  return out
}
function firstVariant(text, base) {
  const lines = text.split('\n').map(l => l.trim())
  const at = lines.findIndex(l => /^#EXT-X-STREAM-INF/i.test(l))
  if (at < 0) return null
  for (let i = at + 1; i < lines.length; i++) if (lines[i] && !lines[i].startsWith('#')) return new URL(lines[i], base).toString()
  return null
}

async function main() {
  const search = JSON.parse((await get(`${BASE}/api/cms/search?wd=${encodeURIComponent(q)}`)).body)
  const film = (search.films || []).find(f => (f.lines || []).some(l => (l.episodes || []).length))
  const line = film.lines.find(l => (l.episodes || []).some(e => e.direct))
  const ep = line.episodes[0]
  const url = ep.url
  console.log(`线路：${line.sourceName}  ${url}`)
  let text = (await get(url)).body
  let base = url
  if (/#EXT-X-STREAM-INF/i.test(text)) {
    base = firstVariant(text, base)
    text = (await get(base)).body
  }
  const segs = segments(text, base).slice(3, 3 + COUNT)
  const kb = b => Math.round(b / 1024)

  // 单路基线
  let bytes = 0
  const t0 = now()
  for (const s of segs) bytes += (await get(s.url, false)).bytes
  const singleMs = Math.round(now() - t0)
  const singleSec = singleMs / 1000
  console.log(`\n单路：${COUNT} 段 ${kb(bytes)}KB / ${singleMs}ms = ${(bytes / 1024 / 1024 / singleSec).toFixed(2)}MB/s`)

  // 双路并发，各拉同一组分片（模拟两台设备同时看同一条线）
  const t1 = now()
  let b1 = 0
  let b2 = 0
  await Promise.all([
    (async () => {
      for (const s of segs) b1 += (await get(s.url, false)).bytes
    })(),
    (async () => {
      for (const s of segs) b2 += (await get(s.url, false)).bytes
    })(),
  ])
  const dualMs = Math.round(now() - t1)
  const dualSec = dualMs / 1000
  console.log(`双路：各 ${COUNT} 段，用时 ${dualMs}ms`)
  console.log(`  A ${kb(b1)}KB = ${(b1 / 1024 / 1024 / dualSec).toFixed(2)}MB/s`)
  console.log(`  B ${kb(b2)}KB = ${(b2 / 1024 / 1024 / dualSec).toFixed(2)}MB/s`)
  console.log(`  单路/双路 单连接吞吐比：x${((b1 / dualSec) / (bytes / singleSec)).toFixed(2)}`)
  console.log(`\n单段时长 ${segs[0]?.dur}s；双路各自平均单段 ${Math.round(dualMs / COUNT)}ms，超过 ${Math.round((segs[0]?.dur || 3) * 1000)}ms 就会断粮`)
}

main().catch(e => {
  console.error('FATAL', e.message)
  process.exitCode = 2
})
