/**
 * 播放可持续性模拟：分别按「直连源站」和「站内代理」串行拉分片，模拟缓冲区涨落。
 * 目的：回答「看着看着就卡」是源站供片速度跟不上，还是同步逻辑在拽。
 *
 * 用法：node scripts/audit/stream-sim.mjs "流浪地球" 2 12
 * 参数：片名、测几条线路、每线拉几个分片（总请求 = 线数 × 分片 × 2 路）。
 */
const BASE = process.env.BENCH_BASE || 'https://only-us-lite.pages.dev'
const q = process.argv[2] || '流浪地球'
const lineLimit = Number(process.argv[3] || 2)
const segLimit = Number(process.argv[4] || 12)

const now = () => performance.now()

async function get(url, asText = true) {
  const start = now()
  let res
  try {
    res = await fetch(url, { redirect: 'follow' })
  } catch (error) {
    return { error: error.message, total: Math.round(now() - start), ttfb: Math.round(now() - start), bytes: 0, body: '' }
  }
  const ttfb = Math.round(now() - start)
  const buf = Buffer.from(await res.arrayBuffer())
  return { status: res.status, bytes: buf.length, ttfb, total: Math.round(now() - start), body: asText ? buf.toString('utf8') : '' }
}

function segments(text, base) {
  const out = []
  const lines = text.split('\n').map(l => l.trim())
  let dur = 0
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) dur = Number(line.slice(8).split(',')[0]) || 0
    else if (line && !line.startsWith('#')) {
      try {
        out.push({ url: new URL(line, base).toString(), dur })
      } catch {
        /* ignore */
      }
      dur = 0
    }
  }
  return out
}
function firstVariant(text, base) {
  const lines = text.split('\n').map(l => l.trim())
  const at = lines.findIndex(l => /^#EXT-X-STREAM-INF/i.test(l))
  if (at < 0) return null
  for (let i = at + 1; i < lines.length; i++) {
    if (lines[i] && !lines[i].startsWith('#')) {
      try {
        return new URL(lines[i], base).toString()
      } catch {
        return null
      }
    }
  }
  return null
}

async function playlistOf(url) {
  let text = (await get(url)).body || ''
  let base = url
  if (!text) return { text: '', base }
  if (/#EXT-X-STREAM-INF/i.test(text)) {
    const v = firstVariant(text, base)
    if (!v) return { text: '', base }
    base = v
    text = (await get(v)).body || ''
  }
  return { text, base }
}

async function simulate(label, playlistUrl) {
  const { text, base } = await playlistOf(playlistUrl)
  const segs = segments(text, base).slice(0, segLimit)
  if (segs.length < 4) return { label, skipped: `分片只有 ${segs.length} 个` }
  let buffer = segs.slice(0, 3).reduce((n, s) => n + (s.dur || 3), 0)
  let stalls = 0
  const samples = []
  let worst = { total: 0, i: -1, bytes: 0 }
  for (let i = 3; i < segs.length; i++) {
    const s = segs[i]
    const r = await get(s.url, false)
    const dur = s.dur || 3
    buffer = buffer + dur - r.total / 1000
    if (buffer <= 0) stalls++
    if (r.total > worst.total) worst = { i, total: r.total, bytes: r.bytes }
    samples.push(r.total)
  }
  const avg = Math.round(samples.reduce((n, x) => n + x, 0) / samples.length)
  return { label, stalls, endBuffer: Math.round(buffer * 10) / 10, avg, worst, segDur: segs[0].dur }
}

async function main() {
  const search = JSON.parse((await get(`${BASE}/api/cms/search?wd=${encodeURIComponent(q)}`)).body)
  const films = search.films || []
  const film = films.find(f => (f.lines || []).some(l => (l.episodes || []).length))
  if (!film) throw new Error('没有可用片源')
  const lines = (film.lines || []).filter(l => (l.episodes || []).length && l.episodes[0].url)
  console.log(`片名「${q}」选用 ${film.name}，线路 ${lines.length} 条，每线 ${segLimit} 段\n`)

  for (const line of lines.slice(0, lineLimit)) {
    const ep = line.episodes[0]
    const name = line.sourceName || line.sourceId
    // 真实播放路径：direct=true 走源站；否则走签名代理
    const directUrl = ep.direct ? ep.url : null
    const proxyUrl = ep.proxy ? `${BASE}${ep.proxy}` : null

    if (directUrl) {
      const r = await simulate(`${name} · 直连`, directUrl)
      print(r)
    }
    if (proxyUrl) {
      const r = await simulate(`${name} · 代理`, proxyUrl)
      print(r)
    }
  }
}

function print(r) {
  if (r.skipped) {
    console.log(`【${r.label}】${r.skipped}，跳过`)
    return
  }
  const verdict = r.stalls === 0 ? '供片够快，缓冲不掉' : `缓冲断粮 ${r.stalls} 次 → 必然出现卡顿`
  console.log(`【${r.label}】分片 ${r.segDur}s｜平均下载 ${r.avg}ms｜最慢 #${r.worst.i} ${r.worst.total}ms / ${Math.round(r.worst.bytes / 1024)}KB｜结束余量 ${r.endBuffer}s → ${verdict}`)
}

main().catch(e => {
  console.error('FATAL', e.message)
  process.exitCode = 2
})
