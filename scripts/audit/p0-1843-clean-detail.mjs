/**
 * 1.8.43 P0 回归（P0-1 默认线路干净 + P0-3 详情决策信息 + 房间双端水印换线）：
 * A. 详情页：脏站（艾旦）测速最快也不当推荐线；默认只露 3 条线路，脏线收在展开里并标「可能有推广水印」；
 *    干净推荐线标「推荐 · 画面干净」；主按钮带「（推荐线路）」；hero 不滚动可见简介/时长/类型/氛围/评分口径。
 * B. 满分 10.0 且无豆瓣票数时显示「暂无可靠评分」，不展示 10.0；8.4 正常显示 TMDB 8.4。
 * C. 双人房：任一端点「当前线路有水印」→ 服务端 state 带 dirtyLines 且保留进度；双端切到同一条干净线；
 *    脏线默认收进「更多线路」，展开才出现并带脏线标签。
 *
 * 用法：BASE=http://127.0.0.1:8895 API_BASE=https://only-us-lite.pages.dev CHROME_PATH=/usr/local/bin/chromium node scripts/audit/p0-1843-clean-detail.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.BASE || 'http://127.0.0.1:8895').replace(/\/$/, '')
const API_BASE = (process.env.API_BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const poster = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#32536b"/></svg>')
const LINE_DEFS = [
  { sourceId: 'smxk5u7xq9gpl', sourceName: '艾旦资源站', seg: 'dirty', ms: 0 },
  { sourceId: 'modu', sourceName: '魔都资源站', seg: 'modu', ms: 35 },
  { sourceId: 'jinying', sourceName: '金鹰资源站', seg: 'jinying', ms: 80 },
  { sourceId: 'liangzi', sourceName: '量子资源站', seg: 'liangzi', ms: 120 },
  { sourceId: 'baofeng', sourceName: '暴风资源站', seg: 'baofeng', ms: 160 },
]
const lines = LINE_DEFS.map((item, index) => ({
  id: `${item.sourceId}:0:${item.sourceName}`,
  sourceId: item.sourceId,
  sourceName: item.sourceName,
  from: item.sourceName,
  episodes: [{ name: '正片', url: `https://probe.example.com/${item.seg}.m3u8`, direct: true }],
}))
const detailBase = {
  id: 'tmdb-movie-999',
  provider: 'tmdb',
  tmdbId: 999,
  mediaType: 'movie',
  title: '你的名字',
  originalTitle: '君の名は。',
  year: 2016,
  poster,
  runtime: 106,
  genres: ['动画', '爱情', '奇幻'],
  overview: '住在东京的少年和住在山间小镇的少女，在梦中交换了身体，并追寻一颗坠落的彗星。',
  voteAverage: 10.0,
}
const searchFilm = {
  key: 'probecms',
  name: '你的名字',
  year: '2016',
  type: '动画片',
  remarks: 'HD',
  poster,
  lineCount: lines.length,
  siteCount: lines.length,
  episodeCount: 1,
  lines,
}

async function mimicProbe(page) {
  await page.route('https://probe.example.com/**', async route => {
    const requestUrl = route.request().url()
    if (requestUrl.endsWith('/seg.ts')) {
      await route.fulfill({
        status: 200,
        headers: { 'access-control-allow-origin': '*' },
        contentType: 'video/mp2t',
        body: 'x'.repeat(16 * 1024),
      })
      return
    }
    const def = LINE_DEFS.find(item => requestUrl.includes(`/${item.seg}.m3u8`))
    if (def && def.ms > 0) await sleep(def.ms)
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*' },
      contentType: 'application/vnd.apple.mpegurl',
      body: '#EXTM3U\n#EXTINF:1,\nseg.ts\n',
    })
  })
}

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const errors = []

// ---------- A/B. 详情页 ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await ctx.newPage()
  page.on('pageerror', e => errors.push(`PAGE ${String(e?.message ?? e).slice(0, 160)}`))
  await mimicProbe(page)
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (path === '/api/cms/cleanliness') return ok({ sources: ['smxk5u7xq9gpl', '艾旦资源站'], updatedAt: Date.now() })
    if (path === '/api/cms/search') return ok({ query: url.searchParams.get('wd') || '', sources: [], films: [searchFilm], adultFilms: [] })
    if (path === '/api/catalog/film/999') return ok(detailBase)
    if (path === '/api/catalog/film/998') return ok({ ...detailBase, id: 'tmdb-movie-998', tmdbId: 998, title: '你的名字 8.4 版', voteAverage: 8.4 })
    if (path.startsWith('/api/catalog/')) return ok({ provider: 'tmdb', query: '', page: 1, totalPages: 1, totalResults: 0, results: [] })
    if (path === '/api/douban/suggest') return ok({ items: [] })
    return ok({ ok: true })
  })

  await page.goto(`${BASE}/m/tmdb-movie-999`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.dt-title', { timeout: 15000 })
  await page.waitForSelector('.cms-src-row', { timeout: 15000 })
  await sleep(1200)
  const hero = await page.evaluate(() => {
    const meta = document.querySelector('.dt-meta')?.textContent?.replace(/\s+/g, ' ').trim() || ''
    const cta = document.querySelector('.dt-play:not(.is-solo)')
    const rect = cta?.getBoundingClientRect()
    const rows = [...document.querySelectorAll('.cms-src-row')]
    return {
      title: document.querySelector('.dt-title')?.textContent?.trim() || '',
      meta,
      overview: document.querySelector('.dt-overview')?.textContent?.trim() || '',
      moods: [...document.querySelectorAll('.dt-mood')].map(n => n.textContent?.trim() || ''),
      couple: document.querySelector('.dt-couple-hint')?.textContent?.replace(/\s+/g, ' ').trim() || '',
      ctaText: cta?.textContent?.replace(/\s+/g, ' ').trim() || '',
      ctaInView: Boolean(rect && rect.top >= 0 && rect.bottom <= window.innerHeight && rect.width > 0),
      lineHint: document.querySelector('.dt-line-hint')?.textContent?.replace(/\s+/g, ' ').trim() || '',
      rows: rows.length,
      activeLine: document.querySelector('.cms-line-chip.is-active strong')?.textContent?.trim() || '',
      cleanLabels: [...document.querySelectorAll('.cms-line-chip .cms-line-clean')].map(n => n.textContent?.trim() || ''),
      dirtyVisible: document.querySelectorAll('.cms-line-chip .cms-line-dirty').length,
      moreText: document.querySelector('.cms-src-more')?.textContent?.trim() || '',
      watermarkButtons: document.querySelectorAll('.cms-line-watermark').length,
      rowWatermarkButtons: document.querySelectorAll('.cms-src-row .cms-line-watermark').length,
      body: document.body.innerText,
    }
  })
  check('详情首屏不需要滚动就能看到简介、时长、评分口径、类型和主按钮', hero.overview.includes('交换了身体') && hero.meta.includes('106 分钟') && hero.meta.includes('动画 / 爱情 / 奇幻') && hero.ctaInView && hero.ctaText.includes('和 TA 一起看（推荐线路）'), JSON.stringify({ meta: hero.meta, cta: hero.ctaText, ctaInView: hero.ctaInView }))
  check('满分 10.0 且来源单一时显示「暂无可靠评分」不展示失真数字', hero.meta.includes('暂无可靠评分') && !/TMDB\s*10(\.0)?/.test(hero.meta) && !/10\.0/.test(hero.meta), hero.meta)
  check('hero 展示氛围标签与情侣化提示', hero.moods.length > 0 && hero.couple.includes('适合一起看') && hero.couple.includes('106 分钟'), JSON.stringify({ moods: hero.moods, couple: hero.couple }))
  check('默认只露出 3 条线路，其余收进展开按钮', hero.rows === 3 && hero.moreText.includes('展开全部 5 条线路'), JSON.stringify({ rows: hero.rows, more: hero.moreText }))
  check('推荐线是干净线（魔都），脏站艾旦即使测速最快也不当默认/推荐', hero.activeLine === '魔都资源站' && hero.lineHint.includes('魔都资源站') && hero.lineHint.includes('画面干净') && hero.cleanLabels.includes('推荐 · 画面干净'), JSON.stringify({ active: hero.activeLine, hint: hero.lineHint, cleanLabels: hero.cleanLabels }))
  check('默认线路里没有脏线，且每条线路不再重复挂水印按钮', hero.dirtyVisible === 0 && hero.watermarkButtons === 1 && hero.rowWatermarkButtons === 0, JSON.stringify({ dirtyVisible: hero.dirtyVisible, watermarkButtons: hero.watermarkButtons, rowButtons: hero.rowWatermarkButtons }))

  await page.locator('.cms-src-more').click()
  await sleep(200)
  const expanded = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.cms-src-row')]
    return {
      count: rows.length,
      order: rows.map(row => row.querySelector('strong')?.textContent?.trim() || ''),
      dirtyLabels: rows.map(row => row.querySelector('.cms-line-dirty')?.textContent?.trim() || ''),
      dirtyIndex: rows.findIndex(row => row.querySelector('.cms-line-dirty')),
      moreText: document.querySelector('.cms-src-more')?.textContent?.trim() || '',
    }
  })
  check('展开后 5 条全部可见，脏线排在干净线后面且带「可能有推广水印」', expanded.count === 5 && expanded.dirtyIndex === 4 && expanded.order[4] === '艾旦资源站' && expanded.dirtyLabels[4] === '可能有推广水印' && expanded.moreText === '收起线路', JSON.stringify(expanded))

  await page.goto(`${BASE}/m/tmdb-movie-998`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.dt-title', { timeout: 15000 })
  await sleep(300)
  const rated = await page.evaluate(() => document.querySelector('.dt-meta')?.textContent?.replace(/\s+/g, ' ').trim() || '')
  check('正常分数 8.4 仍显示 TMDB 8.4 且不出现暂无可靠评分', rated.includes('TMDB 8.4') && !rated.includes('暂无可靠评分'), rated)
  await ctx.close()
}

// ---------- C. 双人房：水印反馈双端同步换线 ----------
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}
const roomCode = randCode()
const now = Date.now()
const roomLines = [
  { sourceId: 'smxk5u7xq9gpl', sourceName: '艾旦资源站', seg: 'dirty' },
  { sourceId: 'modu', sourceName: '魔都资源站', seg: 'modu' },
  { sourceId: 'jinying', sourceName: '金鹰资源站', seg: 'jinying' },
  { sourceId: 'liangzi', sourceName: '量子资源站', seg: 'liangzi' },
].map((item, index) => ({
  id: `${item.sourceId}:0:${item.sourceName}`,
  sourceId: item.sourceId,
  sourceName: item.sourceName,
  from: item.sourceName,
  episodes: [{ name: '正片', url: `https://example.invalid/${item.seg}.m3u8`, direct: true }],
}))
const filmId = 'cms-probecms-1'
const roomSources = roomLines.map((line, index) => ({
  id: `cms-${line.id}-e1`,
  filmId,
  name: `${line.sourceName} · 正片`,
  url: line.episodes[0].url,
  type: 'hls',
  priority: index,
  createdAt: now,
  updatedAt: now,
  lastCheckStatus: 'unknown',
}))
const currentSourceId = `cms-${roomLines[1].id}-e1`
const seedFilm = {
  id: filmId,
  title: '水印换线测试',
  subtitle: '正片',
  url: roomSources[1].url,
  license: '苹果CMS 聚合',
  note: '4/4 条线路 · 1 集',
  tone: ['#8b7cff', '#5b8def'],
  defaultSourceId: currentSourceId,
  createdAt: now,
  updatedAt: now,
  sources: roomSources,
  cms: { key: 'probecms', name: '水印换线测试', year: '2026', type: '测试', remarks: '', poster: '', lines: roomLines },
  cmsEpisode: { lineId: roomLines[1].id, index: 0, name: '正片' },
}
const roomState = {
  filmId,
  sourceId: currentSourceId,
  sourceProvider: 'cms',
  url: roomSources[1].url,
  title: seedFilm.title,
  sourceList: roomSources.map(source => ({ id: source.id, name: source.name, url: source.url })),
  dirtyLines: [],
  event: 'load',
  time: 42,
  paused: true,
  playbackRate: 1,
}

async function roomApi(path, init) {
  const res = await fetch(`${API_BASE}${path}`, init)
  return { status: res.status, text: await res.text() }
}
async function seedRoom(code, clientId) {
  const res = await roomApi(`/api/room/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clientId,
      create: true,
      state: { ...roomState, by: clientId, clock: now, seq: 1, ts: now },
      presence: { ready: false, buffering: false },
    }),
  })
  if (res.status !== 200) throw new Error(`seed room failed ${res.status}: ${res.text.slice(0, 120)}`)
}
async function getRoomState(code) {
  const res = await roomApi(`/api/room/${code}?since=0`, {})
  if (res.status !== 200) return null
  try {
    return JSON.parse(res.text)?.state ?? null
  } catch {
    return null
  }
}
async function seedCmsFilm(page, film) {
  await page.evaluate(async ({ film }) => {
    const open = () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open('onlyus.lite.v2', 1)
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('films')) db.createObjectStore('films', { keyPath: 'id' })
          if (!db.objectStoreNames.contains('sources')) {
            const store = db.createObjectStore('sources', { keyPath: 'id' })
            store.createIndex('filmId', 'filmId', { unique: false })
          }
          if (!db.objectStoreNames.contains('progress')) db.createObjectStore('progress', { keyPath: 'filmId' })
          if (!db.objectStoreNames.contains('diagnostics')) db.createObjectStore('diagnostics', { keyPath: 'id' })
          if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' })
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error ?? new Error('open db failed'))
      })
    const db = await open()
    const { sources, ...row } = film
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['films', 'sources'], 'readwrite')
      tx.objectStore('films').put(row)
      for (const source of sources) tx.objectStore('sources').put(source)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('seed tx failed'))
    })
    db.close()
  }, { film })
}
async function setupRoomPage(clientId, host) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  const page = await ctx.newPage()
  const pageErrors = []
  const badApi = []
  const pending = []
  page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 160)))
  page.on('response', r => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/') && r.status() >= 400) badApi.push(`${r.status()} ${u.pathname}`)
  })
  await page.addInitScript(({ code, clientId, host }) => {
    try {
      sessionStorage.setItem('onlyus.lite.clientId', clientId)
      if (host) sessionStorage.setItem(`only-us-host-${code}`, '1')
    } catch {
      // ignore
    }
  }, { code: roomCode, clientId, host })
  await page.route(/\/api\//, async route => {
    const incoming = new URL(route.request().url())
    if (incoming.pathname === '/api/cms/search') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ query: '', sources: [], films: [] }) })
      return
    }
    if (incoming.pathname === '/api/cms/cleanliness') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sources: ['smxk5u7xq9gpl', '艾旦资源站'], updatedAt: Date.now() }) })
      return
    }
    try {
      const response = await route.fetch({ url: `${API_BASE}${incoming.pathname}${incoming.search}` })
      await route.fulfill({ response })
    } catch {
      await route.abort().catch(() => {})
    }
  })
  await page.route('https://example.invalid/**', route => {
    pending.push(route)
  })
  return { ctx, page, pageErrors, badApi, pending }
}
async function cleanupRoom(session, clientId) {
  for (const route of session.pending) await route.abort().catch(() => {})
  await session.page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
  await session.ctx.close()
  await roomApi(`/api/room/${roomCode}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId, dissolve: true }),
  }).catch(() => {})
}
const roomSnapshot = page =>
  page.evaluate(() => {
    const root = document.querySelector('.room-page .room-side')
    const chips = [...(root?.querySelectorAll('.line-chip') ?? [])]
    const ownName = el =>
      [...el.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent ?? '').join('').trim()
    return {
      names: chips.map(ownName),
      current: ownName(chips.find(el => el.classList.contains('is-current')) ?? document.createElement('span')),
      dirtyTags: chips.map(el => el.querySelector('.line-dirty-tag')?.textContent?.trim() || ''),
      cleanTags: chips.map(el => el.querySelector('.line-clean-tag')?.textContent?.trim() || ''),
      more: root?.querySelector('.line-more')?.textContent?.replace(/\s+/g, ' ').trim() || '',
    }
  })

try {
  const hostId = `p01843-host-${Date.now().toString(36)}`
  const guestId = `p01843-guest-${Date.now().toString(36)}`
  await seedRoom(roomCode, hostId)
  const host = await setupRoomPage(hostId, true)
  const guest = await setupRoomPage(guestId, false)

  await host.page.goto(`${BASE}/?room=${roomCode}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await sleep(250)
  await seedCmsFilm(host.page, seedFilm)
  await host.page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 })
  await guest.page.goto(`${BASE}/?room=${roomCode}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await host.page.waitForSelector('.room-page .room-side .line-chip', { timeout: 15000 }).catch(() => {})
  await guest.page.waitForSelector('.room-page .room-side .line-chip', { timeout: 15000 }).catch(() => {})
  await sleep(1200)

  const hostBefore = await roomSnapshot(host.page)
  const guestBefore = await roomSnapshot(guest.page)
  check('双端初始都在干净当前线（魔都），脏站艾旦默认收进更多线路', hostBefore.current === '魔都资源站' && guestBefore.current === '魔都资源站' && !hostBefore.names.includes('艾旦资源站') && !guestBefore.names.includes('艾旦资源站'), JSON.stringify({ host: hostBefore, guest: guestBefore }))

  await host.page.locator('.room-page .room-side .line-watermark').click()
  const hostAfter = await (async () => {
    await host.page.waitForFunction(() => (document.querySelector('.room-page .room-side .line-chip.is-current')?.childNodes[0]?.textContent ?? '').trim() === '金鹰资源站', null, { timeout: 10000 }).catch(() => {})
    await sleep(250)
    return roomSnapshot(host.page)
  })()
  const guestAfter = await (async () => {
    await guest.page.waitForFunction(() => (document.querySelector('.room-page .room-side .line-chip.is-current')?.childNodes[0]?.textContent ?? '').trim() === '金鹰资源站', null, { timeout: 10000 }).catch(() => {})
    await sleep(250)
    return roomSnapshot(guest.page)
  })()
  const serverState = await getRoomState(roomCode)
  check('房主点「当前线路有水印」后自动换到干净线（金鹰）且脏线默认收起', hostAfter.current === '金鹰资源站' && !hostAfter.names.includes('魔都资源站') && hostAfter.more.includes('更多线路'), JSON.stringify(hostAfter))
  check('加入端双端同步切到同一条干净线（金鹰）', guestAfter.current === '金鹰资源站' && !guestAfter.names.includes('魔都资源站'), JSON.stringify(guestAfter))
  check('服务端房间状态记录 dirtyLines 且换线时进度不丢', Boolean(serverState) && Array.isArray(serverState.dirtyLines) && serverState.dirtyLines.includes('modu:0:魔都资源站') && String(serverState.sourceId || '').includes('jinying') && Math.abs(Number(serverState.time) - 42) < 1.5, JSON.stringify({ dirtyLines: serverState?.dirtyLines, sourceId: serverState?.sourceId, time: serverState?.time }))

  await guest.page.locator('.room-page .room-side .line-more').click()
  await sleep(200)
  const guestExpanded = await roomSnapshot(guest.page)
  check('加入端展开更多线路后看到全部 4 条，脏线带「可能有推广水印」标签', guestExpanded.names.length === 4 && guestExpanded.dirtyTags.filter(t => t === '可能有推广水印').length === 2 && guestExpanded.cleanTags.filter(t => t === '推荐 · 画面干净').length === 2, JSON.stringify(guestExpanded))
  check('双人房流程无页面 JS 报错/接口错误', host.pageErrors.length === 0 && guest.pageErrors.length === 0 && host.badApi.length === 0 && guest.badApi.length === 0, [...host.pageErrors, ...guest.pageErrors, ...host.badApi, ...guest.badApi].slice(0, 3).join(' | ') || 'clean')
  await cleanupRoom(host, hostId)
  await cleanupRoom(guest, guestId)
} finally {
  // cleanup done above
}

check('详情页流程无页面 JS 报错', errors.length === 0, errors.slice(0, 3).join(' | ') || 'clean')
await browser.close()
const passed = results.filter(r => r.ok).length
console.log(`\nSUMMARY ${passed}/${results.length} PASS`)
process.exit(passed === results.length ? 0 : 1)
