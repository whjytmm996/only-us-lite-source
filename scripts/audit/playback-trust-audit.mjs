/**
 * 1.9.20 起播可靠性与数据同源专项审计（全 mock 真实 HLS 解码，不触碰生产数据）：
 * A 可播标签动态化：仅 5 秒真实成功写 playable，72h 过期降级待验证，连续失败 2 次熔断锁定；
 * B 冷启动主动拨测拿到首帧但不冒充可播；连续播放 ≥5 秒才上报 confirmed=true 且带 filmKey；
 * C 8 秒未出首帧自动换源、提示原因、不重复重试失败线；
 * D 全失败最多尝试 3 条、明确报错不静默、失败遥测 confirmed=false；
 * E 数据同源：集数按实际可播集号并集、评分固定 TMDB 主源；
 * F 解码/分片错误自动换源并提示；
 * G 熔断冷却后半开小流量探测成功恢复（不直接冒充可播，5 秒后转可播）。
 *
 * 用法：
 *   BASE=http://127.0.0.1:8895 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/playback-trust-audit.mjs [--out path]
 */
import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
import { HLS_M3U8, HLS_SEGS_B64 } from './lib/playback-hls-fixture.mjs'
const BASE = (process.env.BASE || 'http://127.0.0.1:8895').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}
const m3u8 = HLS_M3U8
const segs = HLS_SEGS_B64.map(b64 => Buffer.from(b64, 'base64'))
const poster = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#32536b"/></svg>')

function makeFilm(key, name, lineDefs) {
  const lines = lineDefs.map(l => ({
    id: l.id, sourceId: l.sourceId || l.id, sourceName: l.sourceName || l.id, from: l.from || l.id,
    episodes: l.episodes || [{ name: '第1集', url: l.url, direct: true }],
  }))
  const TOTAL = lineDefs.reduce((m,l)=>Math.max(m, (l.episodes||[{name:'第1集'}]).length), 1)
  return {
    key, name, year: '2025', type: '剧集', remarks: `更新至第${TOTAL}集`, poster,
    episodeCount: TOTAL, lines,
  }
}

async function setupPage(browser, { film, detail, cleanLines = null, dirtyLines = [], seedTrust = null, mediaHandler, reports = [], requests = [] }) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  const page = await ctx.newPage()
  const errors = []
  if (seedTrust) await page.addInitScript(map => localStorage.setItem('only-us-playback-trust-v1', JSON.stringify(map)), seedTrust)
  await page.route('https://media.example.com/**', async route => {
    const u = route.request().url()
    requests.push(u)
    if (mediaHandler) return mediaHandler(route, u)
    if (u.endsWith('ok.m3u8')) return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/vnd.apple.mpegurl' }, body: m3u8 })
    const m = /seg(\d+)\.ts/.exec(u)
    if (m) return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'video/mp2t' }, body: segs[Number(m[1])] })
    return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: 'no' })
  })
  await page.route('https://hang.example.com/**', async route => {
    requests.push(route.request().url())
    await sleep(15000)
    await route.abort().catch(() => {})
  })
  await page.route('https://bad.example.com/**', async route => {
    requests.push(route.request().url())
    await route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: 'no' })
  })
  await page.route('https://bad2.example.com/**', async route => {
    requests.push(route.request().url())
    await route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: 'no' })
  })
  await page.route('https://bad3.example.com/**', async route => {
    requests.push(route.request().url())
    await route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: 'no' })
  })
  await page.route('https://bad4.example.com/**', async route => {
    requests.push(route.request().url())
    await route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: 'no' })
  })
  await page.route('**/api/**', async route => {
    const req = route.request(); const url = new URL(req.url()); const p = url.pathname
    const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (p === '/api/playback/report') {
      let body = {}; try { body = JSON.parse(req.postData() || '{}') } catch {}
      reports.push(body); return ok({ ok: true, recorded: true })
    }
    if (p === '/api/playback/health') return ok({ filmKey: url.searchParams.get('film'), windowHours: 24, generatedAt: Date.now(), lines: [] })
    if (p === '/api/cms/cleanliness') return ok({ sources: [], cleanLines: cleanLines ?? film.lines.map(l=>l.id), dirtyLines, blockedLines: [], updatedAt: Date.now() })
    if (p === '/api/cms/search') return ok({ query: film.name, sources: film.lines.map(l=>({ id: l.sourceId, name: l.sourceName, ok: true, count: l.episodes.length })), films: [film] })
    if (p === '/api/catalog/film/990101') return ok(detail)
    if (p === '/api/catalog/hot-searches') return ok({ items: [] })
    if (p === '/api/douban/suggest') return ok({ items: [] })
    if (p === '/api/douban/subject') return ok({ id: 'douban-1', title: detail.title, rating: 7.9, ratingCount: 99999, intro: '豆瓣简介', genres: ['剧情'], year: 2025, reviews: [] })
    if (p.startsWith('/api/catalog/')) return ok({ provider: 'tmdb', page: 1, totalPages: 0, totalResults: 0, results: [] })
    return ok({ ok: true, items: [], results: [], matches: {}, pending: [] })
  })
  await page.route('**/__solo-test.mp4', async route => {
    const { TEST_WEBM_B64 } = await import('./lib/test-video.mjs')
    const buf = Buffer.from(TEST_WEBM_B64, 'base64')
    const range = route.request().headers()['range'] || ''
    const m = /^bytes=(\d*)-(\d*)/.exec(range)
    if (m) {
      const start = m[1] ? Number(m[1]) : 0
      const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1
      const chunk = buf.subarray(start, end + 1)
      return route.fulfill({ status: 206, headers: { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': String(chunk.length) }, body: chunk })
    }
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': String(buf.length) }, body: buf })
  })
  page.on('pageerror', e => errors.push(String(e?.message || e).slice(0, 200)))
  return { ctx, page, errors, reports, requests }
}

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] })

// ---------- A. 标签动态化：playable / expired / circuit_open ----------
{
  const film = makeFilm('trustfilm', '信任测试片', [
    { id: 'line-a', episodes: [{ name: '第1集', url: 'https://media.example.com/trust/ok.m3u8', direct: true }] },
    { id: 'line-b', episodes: [{ name: '第1集', url: 'https://bad.example.com/x.m3u8', direct: true }] },
    { id: 'line-c', episodes: [{ name: '第1集', url: 'https://bad2.example.com/x.m3u8', direct: true }] },
  ])
  const detail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'tv', title: film.name, originalTitle: 'Trust Test', year: 2025, poster, overview: '测试', genres: ['剧情'], voteAverage: 8.4 }
  const now = Date.now()
  const seed = {
    'trustfilm::line-a': { attempts: [{ at: now - 2000, ok: true, ms: 800 }], verifiedAt: now - 2000, firstFrameAt: now - 2000, consecutiveFailures: 0 },
    'trustfilm::line-b': { attempts: [{ at: now - 73 * 3600 * 1000, ok: true, ms: 800 }], verifiedAt: now - 73 * 3600 * 1000, firstFrameAt: now - 73 * 3600 * 1000, consecutiveFailures: 0 },
    'trustfilm::line-c': { attempts: [{ at: now - 1000, ok: false, reason: '8 秒未出首帧' }], lastFailureAt: now - 1000, lastFailureReason: '8 秒未出首帧', consecutiveFailures: 2, circuitOpenUntil: now + 10 * 60 * 1000 },
  }
  const h = await setupPage(browser, { film, detail, seedTrust: seed })
  await h.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await sleep(600)
  const chips = await h.page.evaluate(() => Array.from(document.querySelectorAll('.cms-line-chip')).map(el => ({ id: el.getAttribute('data-line-id'), text: (el.textContent || '').replace(/\s+/g, ' ').trim() })))
  const byId = Object.fromEntries(chips.map(c => [c.id, c.text]))
  check('真实5秒成功才显示可播/快', /快|可播/.test(byId['line-a'] || ''), JSON.stringify(byId['line-a']))
  check('超过72h过期降级待验证', (byId['line-b'] || '').includes('待验证') && !/快|可播/.test(byId['line-b'] || ''), JSON.stringify(byId['line-b']))
  check('同一影片连续失败2次熔断显示已锁定', (byId['line-c'] || '').includes('已锁定'), JSON.stringify(byId['line-c']))
  check('无JS报错', h.errors.length === 0, h.errors.join('|'))
  await h.ctx.close()
}

// ---------- A2. 默认线不推荐预检失败/历史失败线（即使有首帧探测或旧成功） ----------
{
  const film = makeFilm('pickfilm', '默认线选择测试片', [
    { id: 'line-speedfail', sourceName: '预检失败线', url: 'https://bad.example.com/pick.m3u8' },
    { id: 'line-oldfail', sourceName: '历史失败线', url: 'https://bad2.example.com/pick.m3u8' },
    { id: 'line-ok', sourceName: '可播线', url: 'https://media.example.com/trust/ok.m3u8' },
  ])
  const detail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'tv', title: film.name, year: 2025, poster, overview: '测试', genres: ['剧情'], voteAverage: 8.4 }
  const nowPick = Date.now()
  const seed = {
    // 预检失败但冷启动首帧探测成功过：不得因此被推荐
    'pickfilm::line-speedfail': { attempts: [], firstFrameAt: nowPick - 5000, firstFrameMs: 400, consecutiveFailures: 0 },
    // 曾经可播但最近真实失败更晚：不得推荐
    'pickfilm::line-oldfail': { attempts: [{ at: nowPick - 60000, ok: true, ms: 500 }, { at: nowPick - 1000, ok: false, reason: '网络失败' }], verifiedAt: nowPick - 60000, firstFrameAt: nowPick - 60000, lastFailureAt: nowPick - 1000, lastFailureReason: '网络失败', consecutiveFailures: 1 },
  }
  const h = await setupPage(browser, { film, detail, seedTrust: seed })
  await h.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await sleep(3200)
  const pick = await h.page.evaluate(() => ({
    active: document.querySelector('.cms-line-chip.is-active')?.getAttribute('data-line-id') || '',
    rec: document.querySelector('.cms-line-recommend')?.textContent?.replace(/\s+/g, ' ').trim() || '',
    chips: Array.from(document.querySelectorAll('.cms-line-chip')).map(el => ({ id: el.getAttribute('data-line-id'), text: (el.textContent || '').replace(/\s+/g, ' ').trim() })),
  }))
  check('预检失败线即使首帧拨测成功也不被推荐', pick.active === 'line-ok' && /可播线/.test(pick.rec) && !/预检失败线/.test(pick.rec), JSON.stringify(pick))
  check('历史失败未恢复线不进默认位', pick.active !== 'line-oldfail' && !/历史失败线/.test(pick.rec), JSON.stringify(pick))
  check('预检失败/历史失败线标签不显示可播', pick.chips.filter(c => c.id !== 'line-ok').every(c => !/快|可播/.test(c.text)), JSON.stringify(pick.chips))
  check('无JS报错', h.errors.length === 0, h.errors.join('|'))
  await h.ctx.close()
}

// ---------- B. 真实播放 5 秒确认 + 冷启动首帧拨测 + 上报 filmKey/confirmed ----------
{
  const film = makeFilm('trustfilm', '真实播放测试片', [
    { id: 'line-ok', sourceName: '好线', episodes: [{ name: '第1集', url: 'https://media.example.com/trust/ok.m3u8', direct: true }] },
  ])
  const detail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'tv', title: film.name, year: 2025, poster, overview: '测试', genres: ['剧情'], voteAverage: 8.4 }
  const h = await setupPage(browser, { film, detail, cleanLines: ['line-ok'] })
  await h.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await sleep(500)
  const before = await h.page.evaluate(() => JSON.parse(localStorage.getItem('only-us-playback-trust-v1') || '{}'))
  check('冷启动拨测拿到首帧但不写可播', Boolean(before['trustfilm::line-ok']?.firstFrameAt) && !before['trustfilm::line-ok']?.verifiedAt, JSON.stringify(before['trustfilm::line-ok']))
  await h.page.locator('.cms-play-go.is-solo').first().click({ force: true, timeout: 5000 })
  await h.page.waitForSelector('.room-page', { timeout: 10000 })
  await h.page.waitForSelector('.player-shell:not(.is-empty)', { timeout: 15000 })
  const t0 = Date.now()
  await sleep(3200)
  const early = h.reports.filter(r => r.kind === 'startup' && r.ok === true)
  check('播放未满5秒不提前上报成功', early.length === 0, JSON.stringify(h.reports))
  let confirmed = null
  for (let i = 0; i < 100; i++) {
    confirmed = h.reports.find(r => r.kind === 'startup' && r.ok === true && r.confirmed === true)
    if (confirmed) break
    await sleep(200)
  }
  const elapsed = Date.now() - t0
  check('连续播放≥5秒才确认成功且带 filmKey/confirmed', Boolean(confirmed && confirmed.filmKey === 'trustfilm' && confirmed.lineId === 'line-ok'), JSON.stringify({ confirmed, elapsed }))
  const after = await h.page.evaluate(() => JSON.parse(localStorage.getItem('only-us-playback-trust-v1') || '{}'))
  check('5秒确认写 verifiedAt', Boolean(after['trustfilm::line-ok']?.verifiedAt), JSON.stringify(after['trustfilm::line-ok']))
  const video = await h.page.evaluate(() => { const v = document.querySelector('video'); return v ? { t: v.currentTime, paused: v.paused, rs: v.readyState, w: v.videoWidth, h: v.videoHeight } : null })
  check('视频真实解码出帧', Boolean(video && video.rs >= 2 && video.w > 0 && video.t > 4), JSON.stringify(video))
  check('无JS报错', h.errors.length === 0, h.errors.join('|'))
  await h.ctx.close()
}

// ---------- C. 6-8秒未出首帧自动换源 ----------
{
  const film = makeFilm('hangfilm', '首帧超时测试片', [
    { id: 'line-hang', sourceName: '挂起线', url: 'https://hang.example.com/x.m3u8' },
    { id: 'line-ok', sourceName: '好线', url: 'https://media.example.com/trust/ok.m3u8' },
  ])
  const detail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'tv', title: film.name, year: 2025, poster, overview: '测试', genres: ['剧情'], voteAverage: 8.4 }
  const nowHang = Date.now()
  // 预置本片该线已有 5 秒成功，跳过详情冷启动拨测，确保统计的请求只来自进房后的真实起播/换源。
  const h = await setupPage(browser, { film, detail, cleanLines: ['line-hang'], seedTrust: { 'hangfilm::line-hang': { attempts: [{ at: nowHang - 10000, ok: true, ms: 300 }], verifiedAt: nowHang - 10000, firstFrameAt: nowHang - 10000, consecutiveFailures: 0 } } })
  await h.page.addInitScript(() => {
    window.__noticeSeen = ''
    const tick = () => {
      const t = document.body?.innerText || ''
      const m = t.match(/[^\n]*8 秒没出帧，已自动换到[^\n]*/)
      if (m) window.__noticeSeen = m[0]
    }
    setInterval(tick, 25)
  })
  await h.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await h.page.waitForFunction(() => document.querySelector('.cms-line-chip.is-active')?.getAttribute('data-line-id') === 'line-hang', { timeout: 5000 }).catch(()=>{})
  const clickReqStart = h.requests.length
  await h.page.locator('.cms-play-go.is-solo').first().click({ force: true, timeout: 5000 })
  await h.page.waitForSelector('.room-page', { timeout: 10000 })
  await h.page.waitForSelector('.player-shell:not(.is-empty)', { timeout: 15000 })
  const t0 = Date.now()
  let swapped = false, notice = '', okReq = 0
  for (let i = 0; i < 160; i++) {
    const state = await h.page.evaluate(() => ({ text: document.body.innerText, rs: document.querySelector('video')?.readyState || 0, cur: document.querySelector('video')?.currentTime || 0 }))
    if (!notice && /8 秒没出帧，已自动换到/.test(state.text)) notice = (state.text.match(/[^\n]*8 秒没出帧，已自动换到[^\n]*/) || [''])[0]
    okReq = h.requests.filter(u => u.includes('media.example.com')).length
    if (okReq > 0 && state.rs >= 2) { swapped = true; if (!notice) notice = (state.text.match(/[^\n]*8 秒没出帧，已自动换到[^\n]*/) || [''])[0]; break }
    await sleep(200)
    if (Date.now() - t0 > 24000) break
  }
  for (let i = 0; i < 12 && !/8 秒没出帧，已自动换到/.test(notice); i++) {
    await sleep(200)
    const seen = await h.page.evaluate(() => window.__noticeSeen || '')
    if (seen) notice = seen
  }
  const hangReqs = h.requests.slice(clickReqStart).filter(u => u.includes('hang.example.com')).length
  check('8秒未出首帧自动换到可用线路并出帧', swapped && okReq > 0, JSON.stringify({ elapsed: Date.now() - t0, hangReqs, okReq, notice }))
  check('换源提示明确含8秒没出帧', /8 秒没出帧，已自动换到/.test(notice), notice)
  check('已失败线路不被反复重试', hangReqs <= 1, `hangReqs=${hangReqs} detail=${JSON.stringify(h.requests.slice(clickReqStart))}`)
  await h.ctx.close()
}

// ---------- D. 全部线路失败：最多3条，明确报错不静默 ----------
{
  const film = makeFilm('failfilm', '全失败测试片', [
    { id: 'line-1', sourceName: '坏线1', url: 'https://bad.example.com/1.m3u8' },
    { id: 'line-2', sourceName: '坏线2', url: 'https://bad2.example.com/2.m3u8' },
    { id: 'line-3', sourceName: '坏线3', url: 'https://bad3.example.com/3.m3u8' },
    { id: 'line-4', sourceName: '坏线4', url: 'https://bad4.example.com/4.m3u8' },
  ])
  const detail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'tv', title: film.name, year: 2025, poster, overview: '测试', genres: ['剧情'], voteAverage: 8.4 }
  const h = await setupPage(browser, { film, detail, cleanLines: film.lines.map(l=>l.id) })
  await h.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  // 冷启动默认线全失败会先被主动拨测拦住，不进房；这里手动选线验证房间内换源状态机最多 3 条。
  await h.page.locator('.cms-line-chip[data-line-id="line-1"]').click()
  const failClickReqStart = h.requests.length
  await h.page.locator('.cms-play-go.is-solo').first().click({ force: true, timeout: 5000 })
  await h.page.waitForSelector('.room-page', { timeout: 10000 })
  let errText = ''
  for (let i = 0; i < 120; i++) {
    errText = await h.page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').trim())
    if (/所有线路都没连上|已自动尝试 3 条线路/.test(errText)) break
    await sleep(250)
  }
  const hosts = [...new Set(h.requests.slice(failClickReqStart).map(u => new URL(u).hostname))]
  const badAttempts = h.reports.filter(r => r.kind === 'startup' && r.ok === false)
  check('全失败给出明确错误不静默卡死', /所有线路都没连上|已自动尝试|线路没连上/.test(errText), errText)
  check('起播最多尝试3条线路（不碰第4条）', hosts.length <= 3 && !hosts.includes('bad4.example.com'), JSON.stringify({ hosts, badAttempts: badAttempts.length }))
  check('失败遥测带 filmKey 且 confirmed=false', badAttempts.length >= 1 && badAttempts.every(r => r.filmKey === 'failfilm' && !r.confirmed), JSON.stringify(badAttempts.slice(0, 3)))
  await h.ctx.close()

  // 冷启动默认线：拨测全失败时停在详情页并明确报错，不进房、不保存失败片。
  const h2 = await setupPage(browser, { film, detail, cleanLines: film.lines.map(l=>l.id) })
  const savesBefore = []
  await h2.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h2.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await h2.page.locator('.cms-play-go.is-solo').first().click({ force: true, timeout: 5000 })
  let coldErr = ''
  for (let i = 0; i < 80; i++) {
    coldErr = await h2.page.evaluate(() => {
      const el = document.querySelector('.cms-auto .form-error')?.textContent || ''
      return el || (document.body.innerText.includes('候选线路拨测都没拿到首帧') ? document.body.innerText.match(/[^\n]*拨测都没拿到首帧[^\n]*/)?.[0] || '' : '')
    })
    if (/拨测都没拿到首帧/.test(coldErr)) break
    await sleep(200)
  }
  const entered = await h2.page.locator('.room-page').count()
  check('冷启动默认线拨测全失败：明确提示且不进房', /拨测都没拿到首帧/.test(coldErr) && entered === 0, JSON.stringify({ coldErr, entered, savesBefore }))
  await h2.ctx.close()
}

// ---------- E. 数据同源：主源评分/实际可播集数 ----------
{
  const film = makeFilm('datafilm', '数据同源测试片', [
    { id: 'line-a', episodes: [
      { name: '第1集', url: 'https://media.example.com/1.m3u8', direct: true },
      { name: '第2集', url: 'https://media.example.com/2.m3u8', direct: true },
      { name: '第3集', url: 'https://media.example.com/3.m3u8', direct: true },
      { name: '第5集', url: 'https://media.example.com/5.m3u8', direct: true },
    ] },
    { id: 'line-b', episodes: [
      { name: '第1集', url: 'https://media.example.com/b1.m3u8', direct: true },
      { name: '第2集', url: 'https://media.example.com/b2.m3u8', direct: true },
      { name: '第3集', url: 'https://media.example.com/b3.m3u8', direct: true },
      { name: '第5集', url: 'https://media.example.com/b5.m3u8', direct: true },
    ] },
  ])
  // 声称 episodeCount=99，实际可播集号并集=4（1/2/3/5）
  film.episodeCount = 99
  const detail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'tv', title: film.name, year: 2025, poster, overview: '测试', genres: ['剧情'], voteAverage: 8.4, voteCount: 12000 }
  const h = await setupPage(browser, { film, detail, cleanLines: ['line-a','line-b'] })
  await h.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await h.page.waitForSelector('.cms-episode-btn', { timeout: 15000 })
  await sleep(800)
  const info = await h.page.evaluate(() => ({
    body: document.body.innerText,
    epButtons: Array.from(document.querySelectorAll('.cms-episode-btn')).map(el => el.textContent?.trim()),
    rating: document.querySelector('.dt-score')?.textContent?.replace(/\s+/g,' ').trim() || document.querySelector('.dt-rating')?.textContent?.replace(/\s+/g,' ').trim() || '',
    doubanScores: document.querySelectorAll('.dt-douban-score').length,
    head: document.querySelector('.cms-episode-head')?.textContent?.replace(/\s+/g,' ').trim() || '',
  }))
  check('选集/头部只按实际可播4集，不按缺集最大号/声称99集', info.epButtons.length === 4 && info.epButtons.includes('第5集') && /全 4 集可播/.test(info.body) && !/99 集/.test(info.body), JSON.stringify({ epButtons: info.epButtons, head: info.head, has4: info.body.includes('4 集'), snippet: (info.body.match(/.{0,20}集可播.{0,10}/)||[''])[0] }))
  check('评分固定TMDB主源，豆瓣不覆盖同页第二个分', /TMDB\s*8\.4/.test(info.body) && info.doubanScores === 0 && !/豆瓣\s*7\.9/.test(info.body), JSON.stringify({ rating: info.rating, doubanScores: info.doubanScores }))
  check('无JS报错', h.errors.length === 0, h.errors.join('|'))
  await h.ctx.close()
}


// ---------- E2. 数据同源：日期型跨线路并集 + 单集电影不因“正片/HD中字”算 2 集 ----------
{
  const mkDate = d => `${d.getUTCFullYear()}${String(d.getUTCMonth()+1).padStart(2,'0')}${String(d.getUTCDate()).padStart(2,'0')}`
  const dates = Array.from({ length: 183 }, (_, i) => new Date(Date.UTC(2023, 4, 7 + i * 7)))
  const epsA = dates.slice(0, 180).map((d, i) => ({ name: `第${mkDate(d).slice(2)}期`, url: `https://media.example.com/dates/a${i}.m3u8`, direct: true }))
  const epsB = dates.map((d, i) => ({ name: mkDate(d), url: `https://media.example.com/dates/b${i}.m3u8`, direct: true }))
  const film = makeFilm('datefilm', '日期集数同源片', [
    { id: 'line-date-a', sourceName: '日期A线', episodes: epsA },
    { id: 'line-date-b', sourceName: '日期B线', episodes: epsB },
  ])
  film.episodeCount = 999
  const detail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'tv', title: film.name, year: 2025, poster, overview: '测试', genres: ['综艺'], voteAverage: 8.4 }
  const h = await setupPage(browser, { film, detail, cleanLines: ['line-date-a', 'line-date-b'] })
  await h.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await sleep(1200)
  const body = await h.page.evaluate(() => ({ text: document.body.innerText, chipA: document.querySelector('.cms-line-chip[data-line-id="line-date-a"]')?.textContent?.replace(/\s+/g, ' ').trim() || '', chipB: document.querySelector('.cms-line-chip[data-line-id="line-date-b"]')?.textContent?.replace(/\s+/g, ' ').trim() || '' }))
  check('日期型集名跨线路归一并集 183 集（不吃 999 声称值）', /183 集/.test(body.text) && !/999 集/.test(body.text) && /180\/183 集/.test(body.chipA) && /183 集/.test(body.chipB), JSON.stringify(body))
  await h.ctx.close()

  const movie = makeFilm('moviefilm', '单集电影同源片', [
    { id: 'line-movie-a', sourceName: '正片线', episodes: [{ name: '正片', url: 'https://media.example.com/movie/a.m3u8', direct: true }] },
    { id: 'line-movie-b', sourceName: 'HD中字线', episodes: [{ name: 'HD中字', url: 'https://media.example.com/movie/b.m3u8', direct: true }] },
  ])
  movie.type = '爱情片'
  movie.episodeCount = 2
  const movieDetail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'movie', title: movie.name, year: 2017, poster, overview: '测试', genres: ['爱情'], voteAverage: 8.4 }
  const hm = await setupPage(browser, { film: movie, detail: movieDetail, cleanLines: ['line-movie-a', 'line-movie-b'] })
  await hm.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await hm.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await sleep(800)
  const mbody = await hm.page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '))
  check('单集电影“正片/HD中字”归一为 1 集，不显示全 2 集可播', !/全 2 集可播/.test(mbody) && !/2 集/.test(mbody), mbody.slice(0, 300))
  await hm.ctx.close()
}

// ---------- F. 解码错误自动换源 ----------
{
  const film = makeFilm('decodefilm', '解码错误测试片', [
    { id: 'line-decode', sourceName: '坏解码线', url: 'https://decode.example.com/x.m3u8' },
    { id: 'line-ok', sourceName: '好线', url: 'https://media.example.com/trust/ok.m3u8' },
  ])
  const detail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'tv', title: film.name, year: 2025, poster, overview: '测试', genres: ['剧情'], voteAverage: 8.4 }
  const nowF = Date.now()
  const h = await setupPage(browser, { film, detail, cleanLines: ['line-decode'], seedTrust: { 'decodefilm::line-decode': { attempts: [{ at: nowF - 10000, ok: true, ms: 300 }], verifiedAt: nowF - 10000, firstFrameAt: nowF - 10000, consecutiveFailures: 0 } } })
  await h.page.addInitScript(() => {
    window.__noticeSeen = ''
    setInterval(() => {
      const t = document.body?.innerText || ''
      const m = t.match(/[^\n]*(没加载成功|已切到备用源|已自动换|没出帧)[^\n]*/)
      if (m) window.__noticeSeen = m[0]
    }, 25)
  })
  await h.page.route('https://decode.example.com/**', async route => {
    const u = route.request().url(); h.requests.push(u)
    if (u.endsWith('.m3u8')) return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/vnd.apple.mpegurl' }, body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nbad.ts\n#EXT-X-ENDLIST\n' })
    return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'video/mp2t' }, body: Buffer.alloc(2048, 0) })
  })
  await h.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await h.page.waitForFunction(() => document.querySelector('.cms-line-chip.is-active')?.getAttribute('data-line-id') === 'line-decode', { timeout: 5000 }).catch(()=>{})
  await h.page.locator('.cms-play-go.is-solo').first().click({ force: true, timeout: 5000 })
  await h.page.waitForSelector('.room-page', { timeout: 10000 })
  await h.page.waitForSelector('.player-shell:not(.is-empty)', { timeout: 15000 })
  let ok = false, text = '', seen = ''
  for (let i = 0; i < 100; i++) {
    const st = await h.page.evaluate(() => ({ text: document.body.innerText, seen: window.__noticeSeen || '', rs: document.querySelector('video')?.readyState || 0, t: document.querySelector('video')?.currentTime || 0 }))
    text = st.text; seen = seen || st.seen
    if (h.requests.some(u => u.includes('media.example.com')) && st.rs >= 2) { ok = true; break }
    await sleep(200)
  }
  const decodeFirst = h.requests.findIndex(u => u.includes('decode.example.com')) < h.requests.findIndex(u => u.includes('media.example.com'))
  check('解码/分片错误自动换到可用线路', ok && decodeFirst && /已自动换|已切到备用源|没加载成功/.test(seen || text), JSON.stringify({ ok, decodeFirst, decodeReqs: h.requests.filter(u=>u.includes('decode.example.com')).length, mediaReqs: h.requests.filter(u=>u.includes('media.example.com')).length, seen }))
  await h.ctx.close()
}

// ---------- G. 熔断冷却后半开探测恢复 ----------
{
  const film = makeFilm('recoverfilm', '冷却恢复测试片', [
    { id: 'line-ok', sourceName: '恢复线', url: 'https://media.example.com/trust/ok.m3u8' },
  ])
  const detail = { id: 'tmdb-tv-990101', provider: 'tmdb', tmdbId: 990101, mediaType: 'tv', title: film.name, year: 2025, poster, overview: '测试', genres: ['剧情'], voteAverage: 8.4 }
  const now = Date.now()
  const seed = { 'recoverfilm::line-ok': { attempts: [{ at: now - 3600000, ok: false, reason: '超时' }], lastFailureAt: now - 3600000, lastFailureReason: '超时', consecutiveFailures: 2, circuitOpenUntil: now - 60000 } }
  const h = await setupPage(browser, { film, detail, cleanLines: ['line-ok'], seedTrust: seed })
  await h.page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await h.page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await sleep(1800)
  const chip = await h.page.evaluate(() => ({ text: (document.querySelector('.cms-line-chip')?.textContent||'').replace(/\s+/g,' ').trim(), trust: JSON.parse(localStorage.getItem('only-us-playback-trust-v1')||'{}')['recoverfilm::line-ok'] }))
  check('冷却后探测成功降级待验证且不抹掉失败计数', chip.trust?.firstFrameAt > 0 && chip.trust?.consecutiveFailures >= 2 && chip.text.includes('待验证') && !chip.text.includes('已锁定'), JSON.stringify(chip))
  await h.page.locator('.cms-play-go.is-solo').first().click({ force: true, timeout: 5000 })
  await h.page.waitForSelector('.room-page', { timeout: 10000 })
  let confirmed = null
  for (let i = 0; i < 100; i++) { confirmed = h.reports.find(r => r.kind === 'startup' && r.ok === true && r.confirmed === true); if (confirmed) break; await sleep(150) }
  check('半开线路真实播放5秒后恢复可播', Boolean(confirmed && confirmed.lineId === 'line-ok'), JSON.stringify(confirmed))
  const recovered = await h.page.evaluate(() => JSON.parse(localStorage.getItem('only-us-playback-trust-v1') || '{}')['recoverfilm::line-ok'])
  check('真实5秒成功后失败计数清零恢复可播', recovered?.consecutiveFailures === 0 && Boolean(recovered?.verifiedAt), JSON.stringify(recovered))
  await h.ctx.close()
}

await browser.close()
const failed = results.filter(r => !r.ok)
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} passed`)
const outIdx = process.argv.indexOf('--out')
if (outIdx >= 0 && process.argv[outIdx + 1]) {
  writeFileSync(process.argv[outIdx + 1], JSON.stringify({
    version: '1.9.22',
    generatedAt: new Date().toISOString(),
    base: BASE,
    passed: results.length - failed.length,
    total: results.length,
    failed: failed.map(item => ({ name: item.name, detail: item.detail })),
    results,
  }, null, 2) + '\n')
}
if (failed.length) { for (const f of failed) console.log('FAILED:', f.name, f.detail); process.exitCode = 1 }
