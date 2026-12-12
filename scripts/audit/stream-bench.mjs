/**
 * 双人播放卡顿体检：量一遍「源站直连」与「站内 /api/hls 代理」的分片吞吐。
 *
 * 用法（需系统代理时先设 HTTP_PROXY / HTTPS_PROXY，Node 24 加 NODE_USE_ENV_PROXY=1）：
 *   node scripts/audit/stream-bench.mjs "流浪地球" 3 3
 * 参数：片名、测几条线路、每条线路测几个分片。
 */
const BASE = process.env.BENCH_BASE || 'https://only-us-lite.pages.dev'
const q = process.argv[2] || '流浪地球'
const lineLimit = Number(process.argv[3] || 3)
const segLimit = Number(process.argv[4] || 3)

const now = () => performance.now()
const kb = n => Math.round(n / 1024)
const ms = n => Math.round(n)
const speed = (bytes, totalMs) => (totalMs > 0 ? Math.round((bytes / 1024 / 1024) * (1000 / totalMs) * 100) / 100 : 0)

async function grab(url, wantBuffer = true) {
  const start = now()
  let res
  try {
    res = await fetch(url, { redirect: 'follow' })
  } catch (error) {
    return { error: error.message, ms: ms(now() - start) }
  }
  const ttfb = ms(now() - start)
  const buf = Buffer.from(await res.arrayBuffer())
  const total = ms(now() - start)
  return { status: res.status, bytes: buf.length, ttfb, total, body: wantBuffer ? buf.toString('utf8') : '', mbps: speed(buf.length, total) }
}

const isMaster = text => /#EXT-X-STREAM-INF/i.test(text)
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
function segmentsOf(text, base) {
  return text
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .map(l => {
      try {
        return new URL(l, base).toString()
      } catch {
        return null
      }
    })
    .filter(Boolean)
}
function bandwidthOf(text) {
  const m = text.match(/#EXT-X-STREAM-INF:[^\n]*BANDWIDTH=(\d+)/i)
  return m ? Math.round(Number(m[1]) / 1000) : 0
}
function fmt(r) {
  if (!r) return '-'
  if (r.error) return `ERR ${r.error}`
  return `HTTP${r.status} ${kb(r.bytes)}KB ttfb=${r.ttfb}ms 总=${r.total}ms ${r.mbps}MB/s`
}

function proxyOf(target) {
  // 生产搜索返回的 proxy 字段已经带签名，这里按同样规则现签一次
  return `${BASE}/api/hls?url=${encodeURIComponent(target)}`
}

async function main() {
  const search = await grab(`${BASE}/api/cms/search?wd=${encodeURIComponent(q)}`)
  if (search.error) throw new Error(`搜索失败: ${search.error}`)
  const films = JSON.parse(search.body).films || []
  const film = films.find(f => (f.lines || []).some(l => (l.episodes || []).length)) || films[0]
  if (!film) throw new Error('没有可用片源')
  const lines = (film.lines || []).filter(l => (l.episodes || []).length && l.episodes[0].url)
  console.log(`片名「${q}」 ${films.length} 部影片；选用 ${film.name} (${film.year || '?'})，候选线路 ${lines.length} 条`)

  const rows = []
  for (const line of lines.slice(0, lineLimit)) {
    const episode = line.episodes[0]
    const row = { name: line.sourceName || line.sourceId, directUrl: episode.url, proxyUrl: episode.proxy ? `${BASE}${episode.proxy}` : proxyOf(episode.url), segs: [] }
    rows.push(row)

    const masterP = await grab(row.proxyUrl)
    if (masterP.error || masterP.status !== 200) {
      row.error = `代理列表 ${masterP.error || 'HTTP' + masterP.status}`
      continue
    }
    const masterD = await grab(row.directUrl)
    const pMaster = isMaster(masterP.body)
    const dMaster = !masterD.error && isMaster(masterD.body)
    row.bw = bandwidthOf(masterP.body) || bandwidthOf(masterD.body || '')
    row.variants = pMaster ? (masterP.body.match(/#EXT-X-STREAM-INF/gi) || []).length : 0

    let pSegBase = row.proxyUrl
    let pText = masterP.body
    if (pMaster) {
      const v = firstVariant(masterP.body, row.proxyUrl)
      const variant = v ? await grab(v) : null
      if (!variant || variant.error || variant.status !== 200) {
        row.error = `代理子列表 ${variant?.error || 'HTTP' + variant?.status}`
        continue
      }
      pSegBase = v
      pText = variant.body
      row.variantMs = variant.total
    }

    let dSegBase = row.directUrl
    let dText = ''
    if (!masterD.error && masterD.body) {
      if (dMaster) {
        const v = firstVariant(masterD.body, row.directUrl)
        if (v) {
          const variant = await grab(v)
          if (!variant.error && variant.status === 200) {
            dSegBase = v
            dText = variant.body
          }
        }
      } else {
        dText = masterD.body
      }
    }

    const pSegs = segmentsOf(pText, pSegBase)
    const dSegs = segmentsOf(dText, dSegBase)
    row.segCount = pSegs.length
    for (let i = 0; i < Math.min(segLimit, pSegs.length); i++) {
      const p = await grab(pSegs[i], false)
      const d = dSegs[i] ? await grab(dSegs[i], false) : null
      row.segs.push({ i, proxy: p, direct: d })
    }
    console.log(`\n【${row.name}】${row.variants ? 'master ' + row.variants + ' 档' : '单档'}  BANDWIDTH ${row.bw || '?'}kbps  分片 ${row.segCount} 个`)
    for (const s of row.segs) {
      console.log(`  #${s.i} 代理 ${fmt(s.proxy)}`)
      console.log(`     直连 ${fmt(s.direct)}`)
    }
  }

  console.log('\n=== 明细 JSON ===')
  console.log(JSON.stringify(rows.map(r => ({
    source: r.name,
    bandwidthKbps: r.bw || null,
    error: r.error || null,
    proxy: r.segs.map(s => ({ kb: s.proxy.bytes ? kb(s.proxy.bytes) : 0, ttfb: s.proxy.ttfb, total: s.proxy.total, mbps: s.proxy.mbps, error: s.proxy.error || null })),
    direct: r.segs.map(s => (s.direct ? { kb: s.direct.bytes ? kb(s.direct.bytes) : 0, ttfb: s.direct.ttfb, total: s.direct.total, mbps: s.direct.mbps, error: s.direct.error || null } : null)),
  })), null, 1))

  const okProxy = rows.flatMap(r => r.segs.map(s => s.proxy)).filter(x => !x.error && x.bytes > 0)
  const okDirect = rows.flatMap(r => r.segs.map(s => s.direct)).filter(x => x && !x.error && x.bytes > 0)
  const avg = list => Math.round((list.reduce((n, x) => n + x.mbps, 0) / Math.max(1, list.length)) * 100) / 100
  const worst = list => list.reduce((a, b) => (b.total > (a?.total ?? -1) ? b : a), null)
  if (okProxy.length) {
    const w = worst(okProxy)
    console.log(`\n=== 汇总 ===\n代理分片 ${okProxy.length} 个：平均 ${avg(okProxy)}MB/s，最慢 ${w.total}ms / ${kb(w.bytes)}KB`)
  }
  if (okDirect.length) {
    const w = worst(okDirect)
    console.log(`直连分片 ${okDirect.length} 个：平均 ${avg(okDirect)}MB/s，最慢 ${w.total}ms / ${kb(w.bytes)}KB`)
  }
}

main().catch(error => {
  console.error('FATAL', error.message)
  process.exitCode = 2
})
