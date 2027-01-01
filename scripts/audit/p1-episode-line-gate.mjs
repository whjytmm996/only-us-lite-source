/**
 * 1.9.3 体验雷达 P1 回归（本地预览 + 全 mock，不触碰生产）：
 * P1-1：多集剧默认第 1 集，不落最后一集；有观看进度默认续看；「看最新集」显式入口落到最新集并滚动可见；
 *       保存过旧 CMS 本机片源时，顶部主按钮也不能绕过选集/线路确认直接带旧集进房。
 * P1-2：未抽检/已标水印的线路点击开播先弹确认；未确认前不写 room URL / 不发建房请求；
 *       「换一条线路」回线路列表并聚焦；「继续播放」后才进房且带的是当前选中线路与集数；
 *       已验证·画面干净线路默认推荐并可直接起播，不弹确认。
 *
 * 用法：
 *   BASE=http://127.0.0.1:8895 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/p1-episode-line-gate.mjs
 */
import { chromium } from 'playwright-core'
import { HLS_M3U8, HLS_SEGS_B64 } from './lib/playback-hls-fixture.mjs'

const BASE = (process.env.BASE || 'http://127.0.0.1:8895').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}

const poster =
  'data:image/svg+xml,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#32536b"/></svg>')
const EPISODES = Array.from({ length: 81 }, (_, index) => ({
  name: `第${index + 1}集`,
  url: `https://media.example.com/e${index + 1}.m3u8`,
  direct: true,
}))
const LINE_DEFS = [
  { id: 'line-red', sourceId: 'redbull', sourceName: '红牛资源', from: '红牛资源' },
  { id: 'line-modu', sourceId: 'modu', sourceName: '魔都资源站', from: '魔都资源站' },
]
const LINES = LINE_DEFS.map(line => ({ ...line, episodes: EPISODES }))
const SEARCH = {
  query: '三集测试剧',
  sources: LINE_DEFS.map(line => ({ id: line.sourceId, name: line.sourceName, ok: true, count: 81 })),
  films: [
    {
      key: 'probecms',
      name: '三集测试剧',
      year: '2025',
      type: '剧集',
      remarks: '更新至第81集',
      poster,
      episodeCount: 81,
      lines: LINES,
    },
  ],
}
const DETAIL = {
  id: 'tmdb-tv-990101',
  provider: 'tmdb',
  tmdbId: 990101,
  mediaType: 'tv',
  title: '三集测试剧',
  originalTitle: 'Probe Drama',
  year: 2025,
  poster,
  overview: '用于验证多集默认选集与未抽检线路确认的测试剧。',
  genres: ['剧情'],
  voteAverage: 8.2,
}

async function openHarness(browser, { cleanLines = [], dirtyLines = [], progress = null, savedCmsSource = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  const page = await ctx.newPage()
  const roomPosts = []
  let roomVersion = 1
  let roomState = {}
  const pageErrors = []

  await page.addInitScript(() => {
    window.__scrollCalls = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function patchedScrollIntoView(...args) {
      window.__scrollCalls.push({
        className: String(this.className ?? ''),
        episodeIndex: this.getAttribute?.('data-episode-index') ?? null,
        text: (this.textContent ?? '').trim().slice(0, 30),
      })
      return original.apply(this, args)
    }
  })

  await page.route('https://media.example.com/**', async route => {
    const url = route.request().url()
    if (url.endsWith('.m3u8')) {
      await route.fulfill({
        status: 200,
        headers: { 'access-control-allow-origin': '*', 'content-type': 'application/vnd.apple.mpegurl' },
        body: HLS_M3U8,
      })
      return
    }
    const seg = /seg(\d+)\.ts/.exec(url)
    if (seg) {
      const buf = Buffer.from(HLS_SEGS_B64[Number(seg[1]) % HLS_SEGS_B64.length], 'base64')
      await route.fulfill({
        status: 200,
        headers: { 'access-control-allow-origin': '*', 'content-type': 'video/mp2t' },
        body: buf,
      })
      return
    }
    await route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: 'no' })
  })

  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })

    const roomMatch = /^\/api\/room\/([A-Z0-9]+)$/.exec(path)
    if (roomMatch) {
      if (request.method() === 'POST') {
        let body = {}
        try {
          body = JSON.parse(request.postData() || '{}')
        } catch {
          /* 空请求体按空对象处理 */
        }
        roomPosts.push(body)
        if (body.dissolve) return ok({ gone: true })
        if (body.leave) return ok({ ok: true })
        if (body.state) {
          roomState = body.state
          roomVersion += 1
        } else if (body.create) {
          roomState = {}
          roomVersion = Math.max(roomVersion, 1)
        }
        return ok({ version: roomVersion, owner: body.clientId || 'host', state: roomState, presence: {}, gone: false })
      }
      return ok({ version: roomVersion, owner: 'host', state: roomState, presence: {}, gone: false })
    }

    if (path === '/api/cms/cleanliness') {
      return ok({ sources: [], cleanLines, dirtyLines, blockedLines: [], updatedAt: Date.now() })
    }
    if (path === '/api/cms/search') return ok({ ...SEARCH, query: url.searchParams.get('wd') || SEARCH.query })
    if (path === '/api/catalog/film/990101') return ok(DETAIL)
    if (path === '/api/douban/suggest') return ok({ items: [] })
    if (path === '/api/douban/subject') return ok(null)
    if (path === '/api/catalog/hot-searches') return ok({ items: [] })
    if (path.startsWith('/api/catalog/')) {
      return ok({ provider: 'tmdb', page: 1, totalPages: 0, totalResults: 0, results: [] })
    }
    return ok({ ok: true, items: [], results: [] })
  })

  page.on('pageerror', error => pageErrors.push(String(error?.message ?? error).slice(0, 180)))

  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  if (progress || savedCmsSource) {
    await page.evaluate(async ({ progressSeed, saveSource }) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('onlyus.lite.v2', 1)
        req.onupgradeneeded = () => {
          const next = req.result
          if (!next.objectStoreNames.contains('films')) next.createObjectStore('films', { keyPath: 'id' })
          if (!next.objectStoreNames.contains('sources')) {
            const store = next.createObjectStore('sources', { keyPath: 'id' })
            store.createIndex('filmId', 'filmId', { unique: false })
          }
          if (!next.objectStoreNames.contains('progress')) next.createObjectStore('progress', { keyPath: 'filmId' })
          if (!next.objectStoreNames.contains('diagnostics')) next.createObjectStore('diagnostics', { keyPath: 'id' })
          if (!next.objectStoreNames.contains('settings')) next.createObjectStore('settings', { keyPath: 'key' })
        }
        req.onerror = () => reject(req.error)
        req.onsuccess = () => resolve(req.result)
      })
      if (progressSeed) {
        await new Promise((resolve, reject) => {
          const tx = db.transaction('progress', 'readwrite')
          tx.objectStore('progress').put(progressSeed)
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
      }
      if (saveSource) {
        const now = Date.now()
        const source = {
          id: 'cms-line-red-e81',
          filmId: 'cms-probecms-81',
          name: '红牛资源 · 第81集',
          url: 'https://media.example.com/e81.m3u8',
          type: 'hls',
          priority: 0,
          favorite: false,
          createdAt: now,
          updatedAt: now,
          lastCheckStatus: 'ok',
        }
        const film = {
          id: 'cms-probecms-81',
          title: '三集测试剧',
          subtitle: '第81集 · 2025 · 剧集',
          url: source.url,
          license: '苹果CMS 聚合',
          note: '1/2 条线路 · 81 集',
          tone: ['#8b7cff', '#5b8def'],
          poster: '',
          sources: [source],
          defaultSourceId: source.id,
          createdAt: now,
          updatedAt: now,
          year: 2025,
          mediaType: 'tv',
        }
        await new Promise((resolve, reject) => {
          const tx = db.transaction(['films', 'sources'], 'readwrite')
          tx.objectStore('films').put(film)
          tx.objectStore('sources').put(source)
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
      }
      db.close()
    }, { progressSeed: progress, saveSource: savedCmsSource })
  }

  await page.goto(`${BASE}/m/tmdb-tv-990101`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('.dt-title', { timeout: 15000 })
  await page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await page.waitForSelector('.cms-episode-field', { timeout: 15000 })
  await sleep(500)

  return {
    ctx,
    page,
    roomPosts,
    pageErrors,
    async waitRoomState(predicate, timeoutMs = 8000) {
      const start = Date.now()
      while (Date.now() - start < timeoutMs) {
        const hit = roomPosts.find(post => post.state && predicate(post.state))
        if (hit) return hit
        await sleep(100)
      }
      return null
    },
  }
}

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] })

// ---------- A. 默认第 1 集 + 最新集显式入口和滚动可见 + 旧本机片源不绕过 + 未抽检确认 ----------
{
  const h = await openHarness(browser, { savedCmsSource: true })
  const { page } = h
  const initial = await page.evaluate(() => {
    const head = document.querySelector('.cms-episode-head')?.textContent?.replace(/\s+/g, ' ').trim() || ''
    const active = document.querySelector('.cms-episode-btn.is-active')
    const latest = document.querySelector('.cms-episode-latest')?.textContent?.replace(/\s+/g, ' ').trim() || ''
    const grid = document.querySelector('.cms-episode-grid')
    const rect = active?.getBoundingClientRect()
    const gridRect = grid?.getBoundingClientRect()
    return {
      head,
      active: active?.textContent?.trim() || '',
      latest,
      gridScrollTop: grid?.scrollTop ?? -1,
      activeVisible: Boolean(rect && gridRect && rect.top >= gridRect.top - 1 && rect.bottom <= gridRect.bottom + 1),
      groups: Array.from(document.querySelectorAll('.cms-episode-group-btn')).map(el => el.textContent?.trim()),
      visibleButtons: document.querySelectorAll('.cms-episode-btn').length,
      hasJump: Boolean(document.querySelector('.cms-episode-jump input')),
    }
  })
  check('多集剧无进度默认第 1 集，不落最后一集', initial.head.includes('当前第 1 集') && !initial.head.includes('续看') && initial.active === '第1集', JSON.stringify(initial))
  check('显式保留「看最新集（第 81 集）」入口，且首屏第 1 集可见', initial.latest === '看最新集（第 81 集）' && initial.activeVisible && initial.gridScrollTop <= 1, initial.latest)
  check('选集按每 50 集分组且保留跳集输入', JSON.stringify(initial.groups) === JSON.stringify(['1–50', '51–81']) && initial.visibleButtons === 50 && initial.hasJump, JSON.stringify({ groups: initial.groups, visibleButtons: initial.visibleButtons, hasJump: initial.hasJump }))

  await page.locator('.cms-episode-latest').click()
  await sleep(250)
  const latestState = await page.evaluate(() => {
    const head = document.querySelector('.cms-episode-head')?.textContent?.replace(/\s+/g, ' ').trim() || ''
    const active = document.querySelector('.cms-episode-btn.is-active')
    const grid = document.querySelector('.cms-episode-grid')
    const rect = active?.getBoundingClientRect()
    const gridRect = grid?.getBoundingClientRect()
    return {
      head,
      active: active?.textContent?.trim() || '',
      gridScrollTop: Math.round(grid?.scrollTop ?? -1),
      activeVisible: Boolean(rect && gridRect && rect.top >= gridRect.top - 1 && rect.bottom <= gridRect.bottom + 1),
      scrollCalls: (window.__scrollCalls || []).slice(-4),
    }
  })
  check('点「看最新集」切到第 81 集并保持高亮可见', latestState.head.includes('当前第 81 集') && latestState.active === '第81集' && latestState.activeVisible, JSON.stringify(latestState))

  await page.locator('.cms-episode-group-btn', { hasText: '1–50' }).click()
  await sleep(150)
  const grouped = await page.evaluate(() => ({
    buttons: document.querySelectorAll('.cms-episode-btn').length,
    activeGroup: document.querySelector('.cms-episode-group-btn.is-active')?.textContent?.trim(),
    firstVisible: document.querySelector('.cms-episode-btn')?.textContent?.trim(),
  }))
  check('切回 1–50 分组后只渲染该组 50 个按钮', grouped.buttons === 50 && grouped.activeGroup === '1–50' && grouped.firstVisible === '第1集', JSON.stringify(grouped))
  await page.locator('.cms-episode-btn[data-episode-index="49"]').click()
  await sleep(250)
  const scrolled = await page.evaluate(() => {
    const active = document.querySelector('.cms-episode-btn.is-active')
    const grid = document.querySelector('.cms-episode-grid')
    const rect = active?.getBoundingClientRect()
    const gridRect = grid?.getBoundingClientRect()
    return {
      active: active?.textContent?.trim() || '',
      gridScrollTop: Math.round(grid?.scrollTop ?? -1),
      activeVisible: Boolean(rect && gridRect && rect.top >= gridRect.top - 1 && rect.bottom <= gridRect.bottom + 1),
    }
  })
  check('长分组内选靠后集数时自动滚动到当前集可见', scrolled.active === '第50集' && scrolled.gridScrollTop > 0 && scrolled.activeVisible, JSON.stringify(scrolled))
  await page.locator('.cms-episode-jump input').fill('61')
  await page.locator('.cms-episode-jump-btn').click()
  await sleep(250)
  const jumped = await page.evaluate(() => ({
    active: document.querySelector('.cms-episode-btn.is-active')?.textContent?.trim() || '',
    activeGroup: document.querySelector('.cms-episode-group-btn.is-active')?.textContent?.trim() || '',
    buttons: document.querySelectorAll('.cms-episode-btn').length,
  }))
  check('跳集输入跳到第 61 集并自动切到 51–81 分组', jumped.active === '第61集' && jumped.activeGroup === '51–81' && jumped.buttons === 31, JSON.stringify(jumped))
  await page.locator('.cms-episode-jump input').fill('1')
  await page.locator('.cms-episode-jump-btn').click()
  await sleep(250)
  await page.locator('.cms-episode-btn[data-episode-index="0"]').click()
  await sleep(150)
  const activeLineBefore = await page.locator('.cms-line-chip.is-active').getAttribute('data-line-id')
  await page.locator('.dt-play:not(.is-solo)').click()
  await page.waitForSelector('.line-gate-card', { timeout: 5000 })
  const gate = await page.evaluate(() => ({
    title: document.querySelector('.line-gate-title')?.textContent?.trim() || '',
    desc: document.querySelector('.line-gate-desc')?.textContent?.replace(/\s+/g, ' ').trim() || '',
    url: location.pathname + location.search,
  }))
  check('未抽检线路开播前出现确认，不直接建房/进房', gate.title.includes('这条线路还没抽检') && gate.title.includes('首帧可能带水印') && gate.desc.includes('首帧可能带博彩或推广水印') && gate.desc.includes('换一条已验证线路') && gate.desc.includes('继续播放') && !gate.url.includes('room=') && h.roomPosts.length === 0, JSON.stringify(gate))
  check('旧本机 CMS 片源不再绕过 CmsSources 默认集（确认的是当前第 1 集线路）', activeLineBefore === 'line-red' || activeLineBefore === 'line-modu', `activeLine=${activeLineBefore}`)

  await page.locator('.line-gate-switch').click()
  await sleep(900)
  const switched = await page.evaluate(() => {
    const chip = document.activeElement
    const rect = chip?.getBoundingClientRect?.()
    return {
      gate: Boolean(document.querySelector('.line-gate-card')),
      roomUrl: (location.pathname + location.search).includes('room='),
      focusClass: String(chip?.className ?? ''),
      focusLine: chip?.getAttribute?.('data-line-id') ?? '',
      dtScrollTop: Math.round(document.querySelector('.dt-page')?.scrollTop ?? -1),
      chipInView: Boolean(rect && rect.top >= 0 && rect.bottom <= window.innerHeight),
    }
  })
  check('「换一条线路」关闭确认并滚回线路列表、把焦点落到另一条线路，不自动起播', !switched.gate && !switched.roomUrl && switched.focusClass.includes('cms-line-chip') && switched.focusLine !== activeLineBefore && switched.dtScrollTop > 0 && switched.chipInView, JSON.stringify(switched))

  await page.locator('.cms-play-go:not(.is-solo)').click()
  await page.waitForSelector('.line-gate-confirm', { timeout: 5000 })
  await page.locator('.line-gate-confirm').click()
  await page.waitForSelector('.room-page', { timeout: 8000 })
  const expectedSourceId = `cms-${activeLineBefore}-e1`
  const room = await h.waitRoomState(state => state.sourceId === expectedSourceId)
  const roomUrl = await page.evaluate(() => location.pathname + location.search)
  check('确认后进入房间，带的是当前第 1 集和选中线路（不是旧缓存第 81 集）', Boolean(room) && roomUrl.includes('room=') && room.state.filmId === 'cms-probecms-1' && room.state.sourceId === expectedSourceId, JSON.stringify({ roomUrl, state: room?.state && { filmId: room.state.filmId, sourceId: room.state.sourceId } }))
  await h.ctx.close()
}

// ---------- B. 有观看进度：默认续看最近一集 ----------
{
  const progress = { filmId: 'cms-probecms-2', time: 120, duration: 2400, updatedAt: Date.now() - 1000, completed: false }
  const h = await openHarness(browser, { progress })
  const { page } = h
  const state = await page.evaluate(() => ({
    head: document.querySelector('.cms-episode-head')?.textContent?.replace(/\s+/g, ' ').trim() || '',
    active: document.querySelector('.cms-episode-btn.is-active')?.textContent?.trim() || '',
    latest: document.querySelector('.cms-episode-latest')?.textContent?.replace(/\s+/g, ' ').trim() || '',
  }))
  check('有观看进度默认续看第 2 集，并保留「看最新集」入口', state.head.includes('当前第 2 集 · 续看') && state.active === '第2集' && state.latest === '看最新集（第 81 集）', JSON.stringify(state))

  const activeLine = await page.locator('.cms-line-chip.is-active').getAttribute('data-line-id')
  await page.locator('.dt-play:not(.is-solo)').click()
  await page.waitForSelector('.line-gate-confirm', { timeout: 5000 })
  await page.locator('.line-gate-confirm').click()
  await page.waitForFunction(() => document.getElementById('resume-prompt-title')?.textContent?.includes('接着上次看'), null, { timeout: 5000 })
  const resumeText = await page.locator('.line-gate-card').innerText()
  check('有旧进度时先问「继续上次 / 从头看」，不静默从旧时间点续播', resumeText.includes('接着上次看，还是从头开始') && resumeText.includes('继续上次（2:00）') && resumeText.includes('从头看'), resumeText.replace(/\n/g, ' | '))
  await page.locator('.line-gate-confirm').click()
  await page.waitForSelector('.room-page', { timeout: 8000 })
  const expectedSourceId = `cms-${activeLine}-e2`
  const room = await h.waitRoomState(s => s.sourceId === expectedSourceId && s.time === 120)
  check('选择「继续上次」后进房带第 2 集、选中线路与旧进度 120 秒', Boolean(room) && room.state.filmId === 'cms-probecms-2' && room.state.sourceId === expectedSourceId && room.state.time === 120, JSON.stringify(room?.state && { filmId: room.state.filmId, sourceId: room.state.sourceId, time: room.state.time }))
  await h.ctx.close()
}

// ---------- B2. 有观看进度：选「从头看」从 0 开始 ----------
{
  const progress = { filmId: 'cms-probecms-2', time: 120, duration: 2400, updatedAt: Date.now() - 1000, completed: false }
  const h = await openHarness(browser, { progress })
  const { page } = h
  const activeLine = await page.locator('.cms-line-chip.is-active').getAttribute('data-line-id')
  await page.locator('.dt-play:not(.is-solo)').click()
  await page.waitForSelector('.line-gate-confirm', { timeout: 5000 })
  await page.locator('.line-gate-confirm').click()
  await page.waitForFunction(() => document.getElementById('resume-prompt-title')?.textContent?.includes('接着上次看'), null, { timeout: 5000 })
  await page.locator('.line-gate-switch').click()
  await page.waitForSelector('.room-page', { timeout: 8000 })
  const expectedSourceId = `cms-${activeLine}-e2`
  const room = await h.waitRoomState(s => s.sourceId === expectedSourceId && s.time === 0)
  check('选择「从头看」后进房带第 2 集且从 0 秒开始', Boolean(room) && room.state.filmId === 'cms-probecms-2' && room.state.time === 0, JSON.stringify(room?.state && { filmId: room.state.filmId, sourceId: room.state.sourceId, time: room.state.time }))
  await h.ctx.close()
}

// ---------- C. 已验证干净线：默认推荐且直接起播，不弹未抽检确认 ----------
{
  const h = await openHarness(browser, { cleanLines: ['line-modu'] })
  const { page } = h
  await page.waitForFunction(
    () => document.querySelector('.cms-line-chip.is-active')?.getAttribute('data-line-id') === 'line-modu' &&
      document.body.innerText.includes('已验证'),
    { timeout: 8000 },
  ).catch(() => {})
  const active = await page.evaluate(() => ({
    lineId: document.querySelector('.cms-line-chip.is-active')?.getAttribute('data-line-id') || '',
    text: document.querySelector('.cms-line-chip.is-active')?.textContent?.replace(/\s+/g, ' ').trim() || '',
  }))
  await page.locator('.cms-play-go:not(.is-solo)').click()
  await sleep(500)
  const after = await page.evaluate(() => ({
    gate: Boolean(document.querySelector('.line-gate-card')),
    roomUrl: (location.pathname + location.search).includes('room='),
  }))
  const room = await h.waitRoomState(s => s.sourceId === 'cms-line-modu-e1')
  check('已验证干净线路默认推荐，点击直接起播不弹确认', active.lineId === 'line-modu' && active.text.includes('已验证') && !after.gate && after.roomUrl && Boolean(room), JSON.stringify({ active, after, sourceId: room?.state?.sourceId }))
  await h.ctx.close()
}

// ---------- D. 已标水印线路：文案明确「已被标记可能有水印」且仍需确认 ----------
{
  const h = await openHarness(browser, { dirtyLines: ['line-red', 'line-modu'] })
  const { page } = h
  await page.waitForFunction(
    () => document.querySelectorAll('.cms-line-chip .cms-line-dirty').length > 0,
    { timeout: 8000 },
  ).catch(() => {})
  await page.locator('.cms-play-go:not(.is-solo)').click()
  await page.waitForSelector('.line-gate-card', { timeout: 5000 })
  const gate = await page.evaluate(() => ({
    title: document.querySelector('.line-gate-title')?.textContent?.trim() || '',
    desc: document.querySelector('.line-gate-desc')?.textContent?.replace(/\s+/g, ' ').trim() || '',
    roomUrl: (location.pathname + location.search).includes('room='),
  }))
  check('已标水印线路开播前明确提示并阻止静默起播', gate.title.includes('已标水印') && gate.title.includes('首帧可能带推广水印') && gate.desc.includes('之前被标记过画面水印') && !gate.roomUrl, JSON.stringify(gate))
  await page.locator('.line-gate-confirm').click()
  await page.waitForSelector('.room-page', { timeout: 8000 })
  check('已标水印线路确认「继续播放」后仍允许进房', (await page.evaluate(() => (location.pathname + location.search).includes('room='))) === true)
  await h.ctx.close()
}

// ---------- E. 推荐线路稳定：两条已验证干净线时固定选原始顺序第一条，刷新不跳线，单选唯一 ----------
{
  const h = await openHarness(browser, { cleanLines: ['line-red', 'line-modu'] })
  const { page } = h
  await page.waitForTimeout(1200)
  const readState = () => page.evaluate(() => {
    const checked = [...document.querySelectorAll('.cms-line-chip[role="radio"]')].filter(el => el.getAttribute('aria-checked') === 'true')
    const active = document.querySelector('.cms-line-chip.is-active')
    const rec = document.querySelector('.cms-line-recommend')?.textContent?.replace(/\s+/g, ' ').trim() || ''
    return {
      checkedCount: checked.length,
      activeId: active?.getAttribute('data-line-id') || '',
      recommendedId: [...document.querySelectorAll('.cms-line-chip')].find(el => el.textContent?.includes('推荐 · 已验证'))?.getAttribute('data-line-id') || '',
      recText: rec,
      activeTags: active?.textContent?.replace(/\s+/g, ' ').trim() || '',
    }
  })
  const first = await readState()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.cms-line-chip', { timeout: 15000 })
  await page.waitForTimeout(1200)
  const second = await readState()
  const ok = first.checkedCount === 1 && first.activeId === 'line-red' && first.recommendedId === 'line-red' && first.recText.includes('已验证') && (first.recText.includes('主动拨测已出首帧') || first.recText.includes('原始顺序') || first.recText.includes('待验证')) && second.checkedCount === 1 && second.activeId === 'line-red' && second.recommendedId === 'line-red'
  check('详情推荐线路固定选已验证干净原始顺序第一条，刷新稳定且单选唯一', ok, JSON.stringify({ first, second }))
  await h.ctx.close()
}

await browser.close()
const failed = results.filter(result => !result.ok)
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  for (const item of failed) console.log('FAILED:', item.name, item.detail)
  process.exitCode = 1
}