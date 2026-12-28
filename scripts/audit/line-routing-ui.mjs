/**
 * 1.8.2 线路最优解回归：
 * 1) 探测按真实播放路径：https 先直连且不带 Range；直连被拒才回退代理，并标记「· 代理」；
 * 2) 测速成功写入本机健康账本（路径/成功/失败归零），不误锁；
 * 3) 选中「代理」线路开播时，首播直接走站内代理并在出帧后回写本机账本 + 上报 startup 遥测；
 * 4) 遥测接口校验、URL 脱敏、P50/P90 聚合与后台线路面板展示。
 *
 * 用法：
 *   BASE=http://127.0.0.1:4174 ADMIN_TOKEN=localtest CHROME_PATH=/usr/local/bin/chromium \
 *     node scripts/audit/line-routing-ui.mjs
 */
import { chromium } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = (process.env.BASE || 'http://127.0.0.1:4174').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const SHOTS = process.env.SHOTS || '/home/user/shots/1.8.2'
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const APP_VERSION = await fetch(`${BASE}/version.json`).then(res => res.json()).then(data => String(data.version || '')).catch(() => '')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}

// 生成一段真实可解码的 HLS 素材，让 hls.js 真正走到 loadedmetadata / 首帧。
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-us-line-audit-'))
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
  '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
  '-g', '25', '-keyint_min', '25', '-sc_threshold', '0', '-b:v', '220k', '-an',
  '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
  '-hls_segment_filename', path.join(workDir, 'seg%d.ts'),
  path.join(workDir, 'index.m3u8'),
], { stdio: 'pipe' })
const segments = fs.readdirSync(workDir).filter(name => name.endsWith('.ts')).sort().map(name => fs.readFileSync(path.join(workDir, name)))
if (segments.length === 0) throw new Error('ffmpeg 没产出 HLS 分片')
const maxSegBytes = Math.max(...segments.map(item => item.byteLength))
check('测试素材可用（ffmpeg 生成 HLS 分片）', maxSegBytes >= 8192, `${segments.length} 片 · 最大 ${maxSegBytes} 字节`)

const LINE_DIRECT = 'mock:0:直连站'
const LINE_PROXY = 'mock:1:代理站'
const FILM_KEY = 'routing-film'
const FILM_NAME = '路由测试'
const compact = {
  key: FILM_KEY, name: FILM_NAME, year: '2025', type: '电影', remarks: 'HD',
  poster: '', lineCount: 2, siteCount: 2, episodeCount: 1,
}
const directProxy = `/api/hls?url=${encodeURIComponent('https://cdn0.example.com/a.m3u8')}`
const proxiedProxy = `/api/hls?url=${encodeURIComponent('https://cdn1.example.com/b.m3u8')}`
const full = {
  query: FILM_NAME,
  sources: [{ id: 'mock', name: 'Mock', ok: true, count: 1 }],
  films: [{
    ...compact,
    lines: [
      {
        id: LINE_DIRECT, sourceId: 'mock0', sourceName: '直连站', from: '直连站',
        episodes: [{ name: 'HD', url: 'https://cdn0.example.com/a.m3u8', proxy: directProxy, direct: true }],
      },
      {
        id: LINE_PROXY, sourceId: 'mock1', sourceName: '代理站', from: '代理站',
        episodes: [{ name: 'HD', url: 'https://cdn1.example.com/b.m3u8', proxy: proxiedProxy }],
      },
    ],
  }],
}

// 按线路返回站内代理播放列表（分片也走 /api/hls，复刻真实服务端重写）。
function proxyPlaylist(host, prefix) {
  const segs = segments.map((_, index) => `/api/hls?url=${encodeURIComponent(`https://${host}/${prefix}${index}.ts`)}`)
  return ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0',
    ...segs.flatMap(seg => ['#EXTINF:2.0,', seg]), '#EXT-X-ENDLIST'].join('\n')
}

function segmentIndexFor(target) {
  const hit = /(\d+)\.ts(?:$|\?)/.exec(target)
  return hit ? Math.min(segments.length - 1, Number(hit[1])) : 0
}

const probeLog = []
const cdn0Log = []
const cdn1Log = []
const playbackLog = []
const telemetry = []
let phase = 'probe'

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})
const context = await browser.newContext({ viewport: { width: 1280, height: 860 } })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', error => pageErrors.push(String(error?.message ?? error).slice(0, 160)))

// 假 CDN：cdn0 直连正常，cdn1 直连 403（模拟源站防盗链）。
await page.route(/^https:\/\/cdn0\.example\.com\//, async route => {
  const req = route.request()
  cdn0Log.push({ url: req.url(), range: req.headers()['range'] || '', phase })
  const cors = { 'access-control-allow-origin': '*' }
  if (req.url().includes('.m3u8')) {
    const body = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0',
      ...segments.flatMap((_, index) => ['#EXTINF:2.0,', `seg${index}.ts`]), '#EXT-X-ENDLIST'].join('\n')
    return route.fulfill({ status: 200, headers: cors, contentType: 'application/vnd.apple.mpegurl', body })
  }
  const index = segmentIndexFor(req.url())
  return route.fulfill({ status: 200, headers: cors, contentType: 'video/mp2t', body: segments[index] })
})
await page.route(/^https:\/\/cdn1\.example\.com\//, async route => {
  const req = route.request()
  cdn1Log.push({ url: req.url(), range: req.headers()['range'] || '', phase, method: req.method(), resourceType: req.resourceType(), at: Date.now() })
  return route.fulfill({ status: 403, headers: { 'access-control-allow-origin': '*' }, contentType: 'text/plain', body: 'forbidden' })
})

await page.route('**/api/**', async route => {
  const req = route.request()
  const url = new URL(req.url())
  const pathname = url.pathname
  const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  if (pathname.startsWith('/api/room/') || pathname === '/api/playback/report') return route.continue()
  if (pathname === '/api/catalog/trending' || pathname === '/api/catalog/top-rated' || pathname === '/api/catalog/discover') {
    return ok({ provider: 'tmdb', page: 1, totalPages: 0, results: [] })
  }
  if (pathname === '/api/catalog/search') return ok({ provider: 'tmdb', query: '', page: 1, totalPages: 0, totalResults: 0, results: [] })
  if (pathname === '/api/douban/suggest') return ok({ items: [] })
  if (pathname === '/api/cms/search') {
    const wd = url.searchParams.get('wd') || ''
    if (url.searchParams.get('compact') === '1') {
      return ok({ query: wd, sources: full.sources, films: wd === FILM_NAME ? [compact] : [], adultFilms: [] })
    }
    return ok(wd === FILM_NAME ? full : { query: wd, sources: [], films: [], adultFilms: [] })
  }
  if (pathname === '/api/hls') {
    const target = url.searchParams.get('url') || ''
    const entry = { target, range: req.headers()['range'] || '', phase }
    if (phase === 'playback') playbackLog.push(entry)
    else probeLog.push(entry)
    if (target.startsWith('https://cdn1.example.com/')) {
      await sleep(25)
      if (target.includes('.m3u8')) {
        return route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: proxyPlaylist('cdn1.example.com', 'b') })
      }
      return route.fulfill({ status: 200, contentType: 'video/mp2t', body: segments[segmentIndexFor(target)] })
    }
    if (target.includes('.m3u8')) {
      return route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: proxyPlaylist('cdn0.example.com', 'seg') })
    }
    return route.fulfill({ status: 200, contentType: 'video/mp2t', body: segments[segmentIndexFor(target)] })
  }
  return ok({ ok: true })
})

// 捕获遥测上报，但仍转发到本地服务端写入 D1。
const reportRequests = []
const roomPosts = []
page.on('request', req => {
  if (req.url().endsWith('/api/playback/report') && req.method() === 'POST') {
    try { reportRequests.push(JSON.parse(req.postData() || '{}')) } catch { /* ignore */ }
  }
  if (req.url().includes('/api/room/') && req.method() === 'POST') {
    try {
      const body = JSON.parse(req.postData() || '{}')
      if (body.state) roomPosts.push({ url: body.state.url, sourceId: body.state.sourceId, event: body.state.event })
    } catch { /* ignore */ }
  }
})

await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 })
await page.waitForSelector('.discover-form input', { timeout: 15000 })
await page.locator('.discover-form input').fill(FILM_NAME)
await page.locator('.discover-form input').press('Enter')
await page.waitForSelector('.search-cms-section:not(.is-adult) .cms-result-card .catalog-open', { timeout: 20000 })
await page.locator('.search-cms-section:not(.is-adult) .cms-result-card .catalog-open').first().click()
await page.waitForSelector('.dt-page', { timeout: 10000 })
await page.waitForFunction(() => document.querySelectorAll('.cms-src-group').length >= 2, null, { timeout: 15000 })

// 等两条线路都测出毫秒数
let chips = []
for (let i = 0; i < 30; i += 1) {
  chips = await page.locator('.cms-line-chip').evaluateAll(nodes => nodes.map(node => ({
    text: node.innerText.replace(/\n+/g, ' ').trim(),
    active: node.classList.contains('is-active'),
  })))
  if (chips.length >= 2 && chips.every(item => /\d+ms/.test(item.text))) break
  await sleep(300)
}
const directChip = chips.find(item => item.text.includes('直连站')) || { text: '', active: false }
const proxyChip = chips.find(item => item.text.includes('代理站')) || { text: '', active: false }
check('直连线按真实播放路径直连测速成功', /\d+ms/.test(directChip.text) && !directChip.text.includes('代理'), directChip.text)
check('被拒线路自动回退代理并标记「· 代理」', /\d+ms/.test(proxyChip.text) && proxyChip.text.includes('代理'), proxyChip.text)
check('自动选中更快的直连线', directChip.active && !proxyChip.active, `直连 active=${directChip.active} / 代理 active=${proxyChip.active}`)

const directPlaylistHits = cdn0Log.filter(item => item.url.includes('a.m3u8') && item.phase === 'probe').length
const directSegHits = cdn0Log.filter(item => item.url.includes('seg') && item.phase === 'probe').length
const proxyFallbackHits = probeLog.filter(item => item.target.includes('b.m3u8') || item.target.includes('/b')).length
check('直连线先直连源站（清单 + 分片）', directPlaylistHits >= 1 && directSegHits >= 1, `m3u8=${directPlaylistHits} seg=${directSegHits}`)
check('直连被 403 后才回退站内代理', cdn1Log.some(item => item.url.includes('b.m3u8') && item.phase === 'probe') && proxyFallbackHits >= 1, `cdn1=${cdn1Log.length} proxy=${proxyFallbackHits}`)
const rangedProbe = [...cdn0Log, ...cdn1Log, ...probeLog].filter(item => item.phase === 'probe' && item.range)
check('测速请求不再携带自定义 Range 头', rangedProbe.length === 0, rangedProbe.map(item => item.range).join(','))

const ledger = await page.evaluate(() => ({
  health: JSON.parse(localStorage.getItem('only-us-line-health') || '{}'),
  lock: JSON.parse(localStorage.getItem('only-us-line-lock') || '{}'),
  speed: JSON.parse(localStorage.getItem('only-us-line-speed') || '{}'),
}))
const hDirect = ledger.health[LINE_DIRECT]
const hProxy = ledger.health[LINE_PROXY]
check('直连测速成功写入本机健康账本', hDirect?.ok >= 1 && hDirect?.fail === 0 && hDirect?.path === 'direct', JSON.stringify(hDirect))
check('代理回退成功写入账本并记录 proxy 路径', hProxy?.ok >= 1 && hProxy?.fail === 0 && hProxy?.path === 'proxy', JSON.stringify(hProxy))
check('测速成功不会误锁线路', !ledger.lock[LINE_DIRECT] && !ledger.lock[LINE_PROXY], JSON.stringify(ledger.lock))
const speedPaths = Object.values(ledger.speed).map(entry => entry?.value?.path)
check('测速缓存记录实际路径', speedPaths.includes('direct') && speedPaths.includes('proxy'), speedPaths.join(','))

// 选「代理站」开播：验证 buildCmsPlayable 走 preferProxy，首播直接请求站内代理。
phase = 'playback'
const beforePlaybackDirect = cdn1Log.length
await page.locator('.cms-line-chip', { hasText: '代理站' }).click()
await page.waitForFunction(() => {
  const button = document.querySelector('.cms-play-go')
  return button && !button.disabled
}, null, { timeout: 10000 })
await page.screenshot({ path: `${SHOTS}/local-detail-line-proxy.png` })
await page.locator('.cms-play-go').click()

await page.waitForFunction(() => window.location.search.includes('room='), null, { timeout: 20000 }).catch(() => {})
await page.waitForFunction(() => {
  const video = document.querySelector('video')
  return Boolean(video && video.readyState >= 2)
}, null, { timeout: 20000 }).catch(() => {})
// 等出帧遥测落地
for (let i = 0; i < 20; i += 1) {
  if (reportRequests.some(item => item.kind === 'startup' && item.ok === true && item.lineId === LINE_PROXY)) break
  await sleep(300)
}
const playbackRequests = playbackLog.filter(item => item.target.includes('b.m3u8') || item.target.includes('/b'))
const newDirectHits = cdn1Log.slice(beforePlaybackDirect).length
const videoState = await page.evaluate(() => {
  const video = document.querySelector('video')
  return video ? { readyState: video.readyState, currentTime: video.currentTime, paused: video.paused } : null
})
const startupEvent = reportRequests.find(item => item.kind === 'startup' && item.ok === true && item.lineId === LINE_PROXY)
check('选中的代理线路开播时首选站内代理地址', playbackRequests.length >= 1 && newDirectHits === 0, `proxy=${playbackRequests.length} 直连新增=${newDirectHits}${newDirectHits ? ` (${JSON.stringify(cdn1Log.slice(beforePlaybackDirect))} roomPosts=${JSON.stringify(roomPosts)})` : ''}`)
check('真实播放加载到可播（hls.js readyState≥2）', Boolean(videoState && videoState.readyState >= 2), JSON.stringify(videoState))
check('出首帧后回写本机健康账本', await page.evaluate(id => {
  const health = JSON.parse(localStorage.getItem('only-us-line-health') || '{}')[id]
  return health && health.ok >= 2 && health.fail === 0 && health.path === 'proxy'
}, LINE_PROXY), JSON.stringify(await page.evaluate(id => JSON.parse(localStorage.getItem('only-us-line-health') || '{}')[id], LINE_PROXY)))
check('出首帧后上报 startup 遥测（路径/耗时/版本）', Boolean(startupEvent && startupEvent.path === 'proxy' && startupEvent.ms >= 0 && startupEvent.sourceId === `cms-${LINE_PROXY}-e1` && startupEvent.version === APP_VERSION && /^\d+\.\d+\.\d+$/.test(APP_VERSION)), JSON.stringify(startupEvent))
check('页面无 JS 异常', pageErrors.length === 0, pageErrors.join(' / '))

const probeHealthRaw = await page.evaluate(() => localStorage.getItem('only-us-line-health'))
await context.close()

// 场景 B：单线路代理直接 403 -> 真实播放失败回写健康账本（一次锁定）+ startup 失败遥测。
const badLineId = 'mock:2:badcd'
const badSourceId = `cms-${badLineId}-e1`
const badProxy = `/api/hls?url=${encodeURIComponent('https://cdn2.example.com/c.m3u8')}`
const roomCode = Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('')
const seedClient = `probe-line-audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const seeded = await fetch(`${BASE}/api/room/${roomCode}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    clientId: seedClient,
    create: true,
    state: {
      url: badProxy,
      filmId: 'cms-fail-film',
      sourceId: badSourceId,
      sourceList: [{ id: badSourceId, name: '坏线 · HD', url: badProxy }],
      title: '坏线测试',
      event: 'load',
      time: 0,
      paused: true,
      playbackRate: 1,
      by: seedClient,
      clock: 500,
      seq: 1,
      ts: Date.now(),
    },
    presence: { ready: true, buffering: false },
  }),
})
check('坏线测试房间创建成功', seeded.ok, `HTTP ${seeded.status}`)
const failCtx = await browser.newContext({ viewport: { width: 1100, height: 760 } })
const failPage = await failCtx.newPage()
const failReports = []
failPage.on('request', req => {
  if (req.url().endsWith('/api/playback/report') && req.method() === 'POST') {
    try { failReports.push(JSON.parse(req.postData() || '{}')) } catch { /* ignore */ }
  }
})
await failPage.route(/^https:\/\/cdn2\.example\.com\//, route =>
  route.fulfill({ status: 403, headers: { 'access-control-allow-origin': '*' }, contentType: 'text/plain', body: 'forbidden' }),
)
await failPage.route('**/api/**', route => {
  const url = new URL(route.request().url())
  if (url.pathname.startsWith('/api/room/') || url.pathname === '/api/playback/report') return route.continue()
  if (url.pathname === '/api/hls') {
    return route.fulfill({
      status: 403,
      headers: { 'access-control-allow-origin': '*' },
      contentType: 'application/json',
      body: JSON.stringify({ error: '上游返回 HTTP 403', code: 'hls_proxy_error', blocked: true }),
    })
  }
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) })
})
await failPage.goto(`${BASE}/?room=${roomCode}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
for (let i = 0; i < 40; i += 1) {
  const locked = await failPage.evaluate(id => Boolean(JSON.parse(localStorage.getItem('only-us-line-lock') || '{}')[id]), badLineId)
  if (locked && failReports.some(item => item.kind === 'startup' && item.ok === false && item.lineId === badLineId)) break
  await sleep(250)
}
const failedEvent = failReports.find(item => item.kind === 'startup' && item.ok === false && item.lineId === badLineId)
const failHealth = await failPage.evaluate(id => JSON.parse(localStorage.getItem('only-us-line-health') || '{}')[id], badLineId)
const failLock = await failPage.evaluate(id => JSON.parse(localStorage.getItem('only-us-line-lock') || '{}')[id], badLineId)
check('真实播放 403 一次即锁线并写健康账本', failHealth?.fail >= 2 && Boolean(failLock) && String(failHealth?.lastReason || '').includes('403'), `health=${JSON.stringify(failHealth)} lock=${JSON.stringify(failLock)}`)
check('真实播放失败上报 startup（含 HTTP 403）且不重复计数', Boolean(failedEvent && failedEvent.path === 'proxy' && failedEvent.httpStatus === 403) && failReports.filter(item => item.lineId === badLineId).length === 1, JSON.stringify(failReports.filter(item => item.lineId === badLineId)))
await failCtx.close()

// 遥测接口校验 + 聚合 + URL 脱敏（直接打本地服务端）。
async function postReport(body) {
  const res = await fetch(`${BASE}/api/playback/report`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  let data = {}
  try { data = await res.json() } catch { /* ignore */ }
  return { status: res.status, data }
}

if (ADMIN_TOKEN) {
  const runTag = Date.now().toString(36)
  const reportSource = `mock-telemetry-${runTag}`
  const reportLine = `${reportSource}:0:telem`
  const baseEvent = { lineId: reportLine, sourceId: reportSource, path: 'direct', version: '1.8.2' }
  const valid = [
    await postReport({ ...baseEvent, kind: 'startup', ok: true, ms: 700 }),
    await postReport({ ...baseEvent, kind: 'startup', ok: true, ms: 1300 }),
    await postReport({ ...baseEvent, kind: 'startup', ok: true, ms: 900, path: 'proxy' }),
    await postReport({ ...baseEvent, kind: 'startup', ok: false, ms: 4000, reason: '源站拒绝', httpStatus: 403 }),
    await postReport({ ...baseEvent, kind: 'rebuffer', ok: true, ms: 1800 }),
    await postReport({ ...baseEvent, kind: 'fatal', ok: false, reason: '播放器报错 https://secret.example.com/private.m3u8' }),
  ]
  check('合法遥测事件全部接收', valid.every(item => item.status === 200 && item.data.recorded === true), valid.map(item => `${item.status}:${item.data.recorded}`).join(','))
  const badKind = await postReport({ ...baseEvent, kind: 'weird', ok: true })
  const badLine = await postReport({ ...baseEvent, lineId: 'https://evil.example.com', kind: 'startup', ok: true })
  const tooBig = await postReport({ ...baseEvent, kind: 'startup', ok: true, reason: 'x'.repeat(2200) })
  const getRes = await fetch(`${BASE}/api/playback/report`)
  check('遥测接口拒绝非法 kind / lineId / 超大 body / GET', badKind.status === 400 && badKind.data.code === 'invalid_kind' && badLine.status === 400 && badLine.data.code === 'invalid_line' && tooBig.status === 413 && getRes.status === 405, `${badKind.status}:${badKind.data.code} / ${badLine.status}:${badLine.data.code} / ${tooBig.status} / GET=${getRes.status}`)

  const noAuth = await fetch(`${BASE}/api/admin/playback?days=7`)
  const withAuth = await fetch(`${BASE}/api/admin/playback?days=7`, { headers: { 'x-admin-token': ADMIN_TOKEN } })
  const stats = await withAuth.json()
  const row = (stats.lines || []).find(item => item.lineId === reportLine)
  check('后台遥测接口鉴权生效', noAuth.status === 401, `无令牌 ${noAuth.status}`)
  check('后台聚合：起播成功率与样本数', row?.runs === 4 && row?.okRuns === 3 && row?.startupRate === 75, JSON.stringify(row))
  check('后台聚合：首帧 P50 / P90 正确', row?.p50Ms === 900 && row?.p90Ms === 1300, `P50=${row?.p50Ms} P90=${row?.p90Ms}`)
  check('后台聚合：直连/代理路径与卡顿/异常计数', row?.directRuns === 3 && row?.proxyRuns === 1 && row?.rebuffers === 1 && row?.rebufferMs === 1800 && row?.fatalCount === 1, `direct=${row?.directRuns} proxy=${row?.proxyRuns} rebuffer=${row?.rebuffers} fatal=${row?.fatalCount}`)
  check('最近失败原因已剥离 URL', Boolean(row?.lastFailReason && row.lastFailReason.includes('播放器报错') && !row.lastFailReason.includes('http')), row?.lastFailReason)

  // 后台线路面板 UI
  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
  await adminCtx.addInitScript(({ token, health }) => {
    sessionStorage.setItem('only-us-admin-token', token)
    if (health) localStorage.setItem('only-us-line-health', health)
  }, { token: ADMIN_TOKEN, health: probeHealthRaw })
  const adminPage = await adminCtx.newPage()
  await adminPage.goto(`${BASE}/admin`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await adminPage.waitForSelector('.admin-panel', { timeout: 15000 }).catch(() => {})
  const lineTab = adminPage.locator('button', { hasText: '线路' }).first()
  await lineTab.click()
  await adminPage.waitForSelector('text=服务端播放遥测（近 7 天）', { timeout: 10000 })
  await adminPage.waitForFunction(src => document.body.innerText.includes(src), reportSource, { timeout: 10000 }).catch(() => {})
  const adminText = await adminPage.locator('body').innerText()
  const telemetryTableText = adminText.slice(adminText.indexOf('服务端播放遥测（近 7 天）'), adminText.indexOf('本机线路账本'))
  check('后台线路面板展示服务端遥测行', telemetryTableText.includes(reportSource) && telemetryTableText.includes('75%') && telemetryTableText.includes('900 / 1300 ms'), telemetryTableText.replace(/\s+/g, ' ').slice(0, 180))
  check('后台线路面板展示路径/卡顿/异常且不泄露 URL', telemetryTableText.includes('3 / 1') && telemetryTableText.includes('1 次 · 1.8s') && !telemetryTableText.includes('secret.example.com'), telemetryTableText.replace(/\s+/g, ' ').slice(0, 180))
  const localLedgerText = adminText.slice(adminText.indexOf('本机线路账本'))
  check('后台线路面板展示本机账本（含代理标记）', localLedgerText.includes(LINE_PROXY) || localLedgerText.includes('代理'), localLedgerText.replace(/\s+/g, ' ').slice(0, 140))
  await adminPage.screenshot({ path: `${SHOTS}/local-admin-line-quality.png`, fullPage: true })
  await adminCtx.close()
}

await browser.close()
fs.rmSync(workDir, { recursive: true, force: true })

const failed = results.filter(item => !item.ok)
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS`)
if (failed.length > 0) process.exitCode = 2