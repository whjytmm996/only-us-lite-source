/**
 * 单人观看 B 方案回归（1.8.25）
 *
 * 断言默认双人不强问、详情页「自己先看」入口、单人房间隐藏双人协作 UI、
 * 单人播放在桌面与手机都能真实推帧、返回键回首页，以及 ?room= 深链不走单人态。
 *
 * 用法：
 *   BASE=https://only-us-lite.pages.dev node scripts/audit/solo-viewing-audit.mjs
 *   本地预览（房间 API 走生产）：
 *   BASE=http://127.0.0.1:4173 API_BASE=https://only-us-lite.pages.dev node scripts/audit/solo-viewing-audit.mjs
 */
import { chromium } from 'playwright-core'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { TEST_WEBM_B64 } from './lib/test-video.mjs'

const argv = process.argv.slice(2)
const argOf = (k, d) => {
  const i = argv.indexOf(k)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const BASE = (process.env.BASE || argOf('--base', 'https://only-us-lite.pages.dev')).replace(/\/$/, '')
const API_BASE = (process.env.API_BASE || BASE).replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const SHOTS = process.env.SHOTS || argOf('--shots', 'shots/solo-viewing')
const TAG = process.env.TAG || 'prod'
const OUT = process.env.OUT || argOf('--out', '')
const WEBM = Buffer.from(TEST_WEBM_B64, 'base64')
mkdirSync(SHOTS, { recursive: true })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}

const FILM = {
  id: 'tmdb-movie-990001',
  provider: 'tmdb',
  tmdbId: 990001,
  mediaType: 'movie',
  title: '单人测试片',
  originalTitle: 'Solo Test',
  year: 2025,
  overview: '用于验证单人观看流程的测试影片。',
  poster: '',
  backdrop: '',
  genres: ['剧情'],
  runtime: 100,
  voteAverage: 7.5,
  recommendations: [],
}
const TRENDING = { provider: 'tmdb', page: 1, totalPages: 1, results: [FILM] }

const CMS_FIXTURE = {
  query: '单人测试片',
  sources: [{ id: 'test-src', name: '测试线路', ok: true, count: 1 }],
  films: [{
    key: 'solotest', name: '单人测试片', year: '2025', type: 'movie', remarks: '正片', poster: '',
    lines: [{
      id: 'line-a', sourceId: 'test-src', sourceName: '测试线路', from: 'test',
      episodes: [{ name: '正片', url: `${BASE}/__solo-test.mp4`, direct: true }],
    }],
  }],
}

async function attachRoutes(page, { cms = { query: '单人测试片', sources: [], films: [] } } = {}) {
  if (API_BASE !== BASE) {
    await page.route(/\/api\/room\//, async route => {
      try {
        const incoming = new URL(route.request().url())
        const response = await route.fetch({ url: `${API_BASE}${incoming.pathname}${incoming.search}` })
        await route.fulfill({ response })
      } catch {
        await route.abort().catch(() => {})
      }
    })
  }
  // 房间接口在本地预览时走 API_BASE，其余目录接口用固定夹具保证可重复。
  await page.route(/\/api\/(?!room\/)/, async route => {
    const incoming = new URL(route.request().url())
    const p = incoming.pathname
    const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (p === '/api/catalog/trending') return ok(TRENDING)
    if (p === '/api/catalog/top-rated') return ok({ provider: 'tmdb', page: 1, totalPages: 1, results: [] })
    if (p === '/api/catalog/discover') return ok({ provider: 'tmdb', page: 1, totalPages: 0, results: [] })
    if (p === '/api/catalog/search') return ok({ provider: 'tmdb', query: '', page: 1, totalPages: 0, totalResults: 0, results: [] })
    if (p === '/api/catalog/film/990001') return ok(FILM)
    if (p === '/api/cms/search') return ok(cms)
    // 1.9.12 起首页三轨只消费已核对 CMS 片单，不再回退旧 TMDB 分区；夹具给一条已识别测试片。
    if (p === '/api/cms/home') {
      return ok({
        updatedAt: Date.now(), sources: [], verifiedFilms: [], fallbackFilms: [],
        films: [
          { key: 'solotest', name: '单人测试片', year: '2025', type: '电影', remarks: '正片', poster: '/icon-512.png', lineCount: 1, siteCount: 1, episodeCount: 1 },
          // 1.9.18：Hero 与三轨全去重后，高分片进 Hero、不再重复占「今晚可看」；测试片放 6.5 分留在今晚轨（带本机源），另配一部 7.5 分片给 Hero。
          { key: 'solotest-high', name: '单人测试片·高分', year: '2025', type: '电影', remarks: '正片', poster: '/icon-512.png', lineCount: 1, siteCount: 1, episodeCount: 1 },
        ],
      })
    }
    if (p === '/api/cms/recognize') {
      return ok({ matches: {
        solotest: { source: 'tmdb', tmdbId: 990001, tmdbMediaType: 'movie', title: '单人测试片', year: 2025, voteAverage: 6.5, genres: ['剧情'], poster: '/icon-512.png' },
        'solotest-high': { source: 'tmdb', tmdbId: 990002, tmdbMediaType: 'movie', title: '单人测试片·高分', year: 2025, voteAverage: 7.5, genres: ['剧情'], poster: '/icon-512.png' },
      }, pending: [] })
    }
    if (p === '/api/douban/suggest') return ok({ items: [] })
    if (p === '/api/douban/subject') return ok(null)
    if (p === '/api/catalog/hot-searches') return ok({ items: [] })
    return ok({ provider: 'tmdb', page: 1, totalPages: 0, results: [], items: [] })
  })
  await page.route(/\/__solo-test\.mp4/, async route => {
    const range = route.request().headers()['range'] || ''
    const match = /^bytes=(\d*)-(\d*)/.exec(range)
    if (match) {
      const start = match[1] ? Number(match[1]) : 0
      const end = match[2] ? Math.min(Number(match[2]), WEBM.length - 1) : WEBM.length - 1
      if (!Number.isFinite(start) || start > end || start >= WEBM.length) {
        await route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${WEBM.length}` }, body: '' })
        return
      }
      const chunk = WEBM.subarray(start, end + 1)
      await route.fulfill({
        status: 206,
        headers: {
          'Content-Type': 'video/webm',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${WEBM.length}`,
          'Content-Length': String(chunk.length),
        },
        body: chunk,
      })
      return
    }
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': String(WEBM.length) },
      body: WEBM,
    })
  })
}

async function seedLocalFilm(page) {
  await page.evaluate(async ({ base }) => {
    const filmId = 'tmdb-movie-990001'
    const sourceId = 'local-test-source'
    const now = Date.now()
    const film = {
      id: filmId, title: '单人测试片', subtitle: '电影 · 本机测试源', url: `${base}/__solo-test.mp4`,
      license: '我的片源', note: '本机测试', tone: ['#8b7cff', '#5b8def'], tmdbId: 990001, mediaType: 'movie',
      year: 2025, overview: '测试', genres: ['剧情'], voteAverage: 7.5, defaultSourceId: sourceId,
      createdAt: now, updatedAt: now,
    }
    const source = {
      id: sourceId, filmId, name: '本机测试源', url: `${base}/__solo-test.mp4`, type: 'mp4', route: 'direct',
      priority: 0, createdAt: now, updatedAt: now, lastCheckStatus: 'ok',
    }
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('onlyus.lite.v2', 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('films')) db.createObjectStore('films', { keyPath: 'id' })
        if (!db.objectStoreNames.contains('sources')) {
          const st = db.createObjectStore('sources', { keyPath: 'id' })
          st.createIndex('filmId', 'filmId', { unique: false })
        }
        if (!db.objectStoreNames.contains('progress')) db.createObjectStore('progress', { keyPath: 'filmId' })
        if (!db.objectStoreNames.contains('diagnostics')) db.createObjectStore('diagnostics', { keyPath: 'id' })
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' })
      }
      req.onerror = () => reject(req.error)
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['films', 'sources'], 'readwrite')
        tx.objectStore('films').put(film)
        tx.objectStore('sources').put(source)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      }
    })
  }, { base: BASE })
}

async function leaveRoom(code, clientId) {
  if (!code) return
  try {
    await fetch(`${API_BASE}/api/room/${code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId, leave: true, final: true }),
    })
  } catch {
    /* 清理失败不阻断结果 */
  }
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

async function run(label, viewport) {
  const clientId = `solo-audit-${label}-${Date.now().toString(36)}`
  const ctx = await br.newContext({ viewport, serviceWorkers: 'block' })
  const page = await ctx.newPage()
  const errs = []
  const badApi = []
  const roomCodes = []
  let leftRoom = false
  page.on('pageerror', e => errs.push(String(e?.message ?? e).slice(0, 160)))
  page.on('request', req => {
    if (req.method() !== 'POST') return
    try {
      const u = new URL(req.url())
      const m = /^\/api\/room\/([A-Z0-9]+)$/.exec(u.pathname)
      if (m) roomCodes.push(m[1])
    } catch { /* 忽略非标准 URL */ }
  })
  page.on('response', r => {
    try {
      const u = new URL(r.url())
      if (r.status() < 400 || !u.pathname.startsWith('/api/')) return
      // 返回首页后房间已 final 释放，退出瞬间的 in-flight 房间轮询可能收到 404，属预期回收。
      if (leftRoom && r.status() === 404 && u.pathname.startsWith('/api/room/')) return
      badApi.push(`${r.request().method()} ${r.status()} ${u.pathname}${u.search}`)
    } catch { /* 忽略非标准 URL */ }
  })
  await page.addInitScript(id => sessionStorage.setItem('onlyus.lite.clientId', id), clientId)
  await attachRoutes(page)
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('.home-rails:not(.home-rails-skeleton) .catalog-card', { timeout: 45000 })
  const landing = await page.evaluate(() => ({
    forcedAsk: document.querySelectorAll('[role=dialog], .mode-ask, .entry-ask, .ask-modal').length,
    text: document.body.innerText.includes('选片源，一起看'),
  }))
  check(`${label}:landing-default-duo`, landing.forcedAsk === 0 && landing.text, JSON.stringify(landing))

  await seedLocalFilm(page)
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('.home-rails:not(.home-rails-skeleton) .catalog-card', { timeout: 45000 })
  await page.waitForTimeout(800)
  await page.locator('.catalog-cover').first().click({ timeout: 8000 })
  await page.waitForSelector('.dt-play.is-solo', { timeout: 10000 })
  const heroTexts = await page.locator('.dt-actions button').allInnerTexts()
  check(`${label}:detail-entry`, heroTexts.some(t => t.includes('一起看')) && heroTexts.some(t => t.includes('自己先看')), heroTexts.join(' | '))
  const overflowDetail = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  check(`${label}:detail-no-overflow`, overflowDetail <= 1, `overflow=${overflowDetail}`)
  await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-detail.png` })

  await page.locator('.dt-play.is-solo').first().click({ force: true, timeout: 5000 })
  await page.waitForSelector('.room-page', { timeout: 10000 })
  await page.waitForSelector('.player-shell:not(.is-empty)', { timeout: 15000 })
  await sleep(1200)
  const room = await page.evaluate(() => ({
    url: location.pathname + location.search,
    soloPill: document.querySelector('.status-pill.is-solo')?.textContent?.trim() || '',
    roomCode: document.querySelectorAll('.room-code').length,
    dissolve: document.querySelectorAll('.room-dissolve').length,
    waiting: document.querySelectorAll('.waiting').length,
    soloWait: document.querySelectorAll('.solo-wait').length,
    reaction: document.querySelectorAll('.reaction-launcher').length,
    presenceToast: document.querySelectorAll('.presence-toast').length,
    shareBtn: [...document.querySelectorAll('.pill-action')].some(el => (el.textContent || '').includes('分享')),
    homeText: document.querySelector('.room-home-text')?.textContent?.trim() || '',
    title: document.querySelector('.stage-title')?.textContent?.trim() || '',
    kicker: document.querySelector('.stage-kicker')?.textContent?.trim() || '',
    copyInviteText: (document.querySelector('.room-page')?.textContent || '').includes('复制邀请'),
    taText: (document.querySelector('.room-page')?.textContent || '').includes('TA'),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
  }))
  console.log(`[${label}] room state`, JSON.stringify(room))
  check(`${label}:url-no-room`, !room.url.includes('room='), room.url)
  check(`${label}:solo-pill`, room.soloPill.includes('单人观看'), room.soloPill)
  check(`${label}:no-invite-ui`, room.roomCode === 0 && room.dissolve === 0 && !room.shareBtn && !room.copyInviteText, JSON.stringify({ code: room.roomCode, dissolve: room.dissolve, share: room.shareBtn, copy: room.copyInviteText }))
  check(`${label}:no-wait-overlays`, room.waiting === 0 && room.soloWait === 0, `waiting=${room.waiting} soloWait=${room.soloWait}`)
  check(`${label}:no-reactions-or-TA`, room.reaction === 0 && room.presenceToast === 0 && !room.taText, `reaction=${room.reaction} toast=${room.presenceToast} ta=${room.taText}`)
  check(`${label}:title-home`, room.title === '单人测试片' && room.homeText === 'Only Us', `${room.title} / ${room.homeText}`)
  check(`${label}:kicker-no-couple`, !room.kicker.includes('TA') && !room.kicker.includes('一起看'), room.kicker)
  check(`${label}:room-no-overflow`, room.overflow <= 1, `overflow=${room.overflow}`)

  // 单人入口应直接起播，不再需要进房后补点中心播放键；浏览器拦截时播放器会给「点击继续播放」。
  await page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && v.readyState >= 2 && ((!v.paused && v.currentTime > 0.2) || document.querySelector('.gesture-btn')))
  }, { timeout: 10000 }).catch(() => {})
  await sleep(600)
  const video = await page.evaluate(() => {
    const v = document.querySelector('video')
    return v ? { t: Math.round(v.currentTime * 100) / 100, paused: v.paused, rs: v.readyState, dur: Number.isFinite(v.duration) ? Math.round(v.duration) : null } : null
  })
  console.log(`[${label}] video`, JSON.stringify(video))
  check(`${label}:autoplay`, Boolean(video && video.t > 0.2 && !video.paused), JSON.stringify(video))
  const backMark = await page.evaluate(() => Boolean(document.querySelector('.room-home-back')))
  check(`${label}:solo-back-affordance`, backMark, `room-home-back=${backMark}`)
  await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-solo-room.png` })

  await page.goBack().catch(() => {})
  leftRoom = true
  await sleep(800)
  const back = await page.evaluate(() => ({
    url: location.pathname + location.search,
    landing: Boolean(document.querySelector('.landing')),
    room: Boolean(document.querySelector('.room-page')),
  }))
  console.log(`[${label}] back`, JSON.stringify(back))
  check(`${label}:back-to-landing`, back.landing && !back.room && !back.url.includes('room='), JSON.stringify(back))

  // 深链仍强制双人：新开一个随机房号，只要不是单人房间即可（不提交加入表单，避免产生真实房间）。
  const deep = await ctx.newPage()
  await attachRoutes(deep)
  await deep.addInitScript(id => sessionStorage.setItem('onlyus.lite.clientId', id), `${clientId}-deep`)
  await deep.goto(`${BASE}/?room=ZZZZZZ`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
  await sleep(1200)
  const deepState = await deep.evaluate(() => ({
    solo: document.querySelectorAll('.status-pill.is-solo, .room-stage.is-solo').length,
    text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 180),
  })).catch(() => ({ solo: -1, text: 'eval-failed' }))
  check(`${label}:deeplink-not-solo`, deepState.solo === 0, JSON.stringify(deepState))
  await deep.close().catch(() => {})

  check(`${label}:no-js-errors`, errs.length === 0, errs.slice(0, 2).join(' | '))
  check(`${label}:no-bad-api`, badApi.length === 0, badApi.slice(0, 4).join(' | '))
  await ctx.close()
  for (const code of [...new Set(roomCodes)]) await leaveRoom(code, clientId)
}

async function runMobileDetail(label) {
  const clientId = `solo-audit-mobile-${Date.now().toString(36)}`
  const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
  const page = await ctx.newPage()
  const errs = []
  const roomCodes = []
  page.on('pageerror', e => errs.push(String(e?.message ?? e).slice(0, 160)))
  page.on('request', req => {
    if (req.method() !== 'POST') return
    try {
      const m = /^\/api\/room\/([A-Z0-9]+)$/.exec(new URL(req.url()).pathname)
      if (m) roomCodes.push(m[1])
    } catch { /* 忽略 */ }
  })
  await page.addInitScript(id => sessionStorage.setItem('onlyus.lite.clientId', id), clientId)
  await attachRoutes(page)
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('.home-rails:not(.home-rails-skeleton) .catalog-card', { timeout: 45000 })
  await seedLocalFilm(page)
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('.home-rails:not(.home-rails-skeleton) .catalog-card', { timeout: 45000 })
  await page.waitForTimeout(700)
  await page.locator('.catalog-cover').first().click({ timeout: 8000 })
  await page.waitForSelector('.dt-play.is-solo', { timeout: 10000 })
  await page.waitForSelector('.dt-mobile-cta', { state: 'attached', timeout: 10000 })
  await page.evaluate(() => {
    const scroller = document.querySelector('.dt-page')
    const main = document.querySelector('.dt-main')
    // 本地夹具详情很短：补一段页面高度让「主按钮滚出视野」的条件真实成立，再滚下去。
    if (main && !main.querySelector('[data-audit-spacer]')) {
      const spacer = document.createElement('div')
      spacer.dataset.auditSpacer = '1'
      spacer.style.height = '1200px'
      main.appendChild(spacer)
    }
    if (scroller) scroller.scrollTop = 760
  })
  await sleep(700)
  const sticky = await page.evaluate(() => {
    const rect = sel => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.x), w: Math.round(r.width), right: Math.round(r.right), h: Math.round(r.height) }
    }
    const row = document.querySelector('.dt-mobile-cta')
    const bar = document.querySelector('.dt-topbar')
    const bg = bar ? getComputedStyle(bar).backgroundColor : ''
    return {
      visible: Boolean(row?.classList.contains('is-visible')),
      playText: document.querySelector('.dt-mobile-cta-play')?.textContent?.trim() || '',
      soloText: document.querySelector('.dt-mobile-cta-solo')?.textContent?.trim() || '',
      cta: rect('.dt-mobile-cta'),
      play: rect('.dt-mobile-cta-play'),
      solo: rect('.dt-mobile-cta-solo'),
      topbarBg: bg,
      topbarOpaque: Boolean(bg && !/^rgba\(/.test(bg) && !bg.includes('transparent')),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }
  })
  check(`${label}:sticky-cta-actions`, sticky.visible && sticky.playText.length > 0 && sticky.soloText === '自己先看', JSON.stringify({ visible: sticky.visible, play: sticky.playText, solo: sticky.soloText }))
  check(
    `${label}:sticky-cta-geometry`,
    Boolean(sticky.cta && sticky.play && sticky.solo && sticky.play.x >= sticky.cta.x && sticky.play.right <= sticky.solo.x - 4 && sticky.solo.right <= sticky.cta.right - 8 && sticky.overflow <= 1),
    JSON.stringify({ cta: sticky.cta, play: sticky.play, solo: sticky.solo, overflow: sticky.overflow }),
  )
  check(`${label}:topbar-opaque`, sticky.topbarOpaque, sticky.topbarBg)
  await page.locator('.dt-mobile-cta-solo').click({ timeout: 5000 })
  await page.waitForSelector('.room-page', { timeout: 10000 })
  await page.waitForSelector('.player-shell:not(.is-empty)', { timeout: 15000 })
  await page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && v.readyState >= 2 && ((!v.paused && v.currentTime > 0.2) || document.querySelector('.gesture-btn')))
  }, { timeout: 10000 }).catch(() => {})
  await sleep(500)
  const soloVideo = await page.evaluate(() => {
    const v = document.querySelector('video')
    return v ? { t: Math.round(v.currentTime * 100) / 100, paused: v.paused, rs: v.readyState } : null
  })
  const soloPill = await page.locator('.status-pill.is-solo').count().catch(() => 0)
  check(`${label}:sticky-solo-autoplay`, Boolean(soloVideo && soloVideo.t > 0.2 && !soloVideo.paused && soloPill > 0), JSON.stringify({ video: soloVideo, soloPill }))
  check(`${label}:no-js-errors`, errs.length === 0, errs.slice(0, 2).join(' | '))
  await ctx.close()
  for (const code of [...new Set(roomCodes)]) await leaveRoom(code, clientId)
}

async function runCmsEntry(label) {
  const clientId = `solo-audit-cms-${Date.now().toString(36)}`
  const ctx = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  const page = await ctx.newPage()
  const errs = []
  const roomCodes = []
  page.on('pageerror', e => errs.push(String(e?.message ?? e).slice(0, 160)))
  page.on('request', req => {
    if (req.method() !== 'POST') return
    try {
      const m = /^\/api\/room\/([A-Z0-9]+)$/.exec(new URL(req.url()).pathname)
      if (m) roomCodes.push(m[1])
    } catch { /* 忽略 */ }
  })
  await page.addInitScript(id => sessionStorage.setItem('onlyus.lite.clientId', id), clientId)
  await attachRoutes(page, { cms: CMS_FIXTURE })
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('.catalog-cover', { timeout: 20000 })
  await page.waitForTimeout(700)
  await page.locator('.catalog-cover').first().click({ timeout: 8000 })
  await page.waitForSelector('.dt-play.is-solo', { timeout: 10000 })
  await page.waitForSelector('.cms-play-go.is-solo', { timeout: 15000 })
  const heroTexts = await page.locator('.dt-actions button').allInnerTexts()
  const cmsTexts = await page.locator('.cms-play-actions button').allInnerTexts()
  check(`${label}:cms-buttons`, heroTexts.some(t => t.includes('自己先看')) && cmsTexts.some(t => t.includes('一起看')) && cmsTexts.some(t => /自己(先)?看/.test(t)), `${heroTexts.join(' | ')} / ${cmsTexts.join(' | ')}`)
  const cmsLayout = await page.evaluate(() => {
    const rect = sel => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom) }
    }
    const play = rect('.cms-play')
    const line = rect('.cms-line-field')
    const chip = rect('.cms-line-chip')
    const more = rect('.cms-src-more')
    const actions = rect('.cms-play-actions')
    const actionBtn = rect('.cms-play-actions .cms-play-go')
    return { play, line, chip, more, actions, actionBtn }
  })
  check(
    `${label}:cms-layout`,
    cmsLayout.play && cmsLayout.line && cmsLayout.chip && cmsLayout.actions && cmsLayout.actionBtn &&
      cmsLayout.line.w >= cmsLayout.play.w - 2 && cmsLayout.chip.w >= 160 && (!cmsLayout.more || cmsLayout.more.w >= 120) &&
      cmsLayout.actions.bottom >= cmsLayout.line.bottom && cmsLayout.actionBtn.w >= 80,
    JSON.stringify(cmsLayout),
  )
  await page.locator('.cms-play-go.is-solo').first().click({ force: true, timeout: 5000 })
  // 1.9.3：采集站未抽检线路开播前会弹确认；单人入口同样要显式点「继续播放」。
  for (let i = 0; i < 30; i++) {
    const confirm = page.locator('.line-gate-confirm').first()
    if (await confirm.isVisible().catch(() => false)) {
      await confirm.click().catch(() => {})
      break
    }
    if (await page.locator('.room-page').isVisible().catch(() => false)) break
    await sleep(100)
  }
  await page.waitForSelector('.room-page', { timeout: 10000 })
  await page.waitForSelector('.player-shell:not(.is-empty)', { timeout: 15000 })
  await sleep(1200)
  const state = await page.evaluate(() => ({
    url: location.pathname + location.search,
    soloPill: document.querySelector('.status-pill.is-solo')?.textContent?.trim() || '',
    waiting: document.querySelectorAll('.waiting, .solo-wait').length,
    title: document.querySelector('.stage-title')?.textContent?.trim() || '',
  }))
  check(`${label}:cms-solo-room`, state.url === '/' && state.soloPill.includes('单人观看') && state.waiting === 0 && state.title === '单人测试片', JSON.stringify(state))
  check(`${label}:cms-no-js-errors`, errs.length === 0, errs.slice(0, 2).join(' | '))
  await ctx.close()
  for (const code of [...new Set(roomCodes)]) await leaveRoom(code, clientId)
}

await run('desktop', { width: 1440, height: 900 })
await run('mobile', { width: 390, height: 844 })
await runCmsEntry('desktop')
await runMobileDetail('mobile')
await br.close()

const failed = results.filter(r => !r.ok)
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} passed`)
if (OUT) {
  const payload = { at: new Date().toISOString(), base: BASE, passed: results.length - failed.length, total: results.length, results }
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`)
}
if (failed.length) {
  for (const f of failed) console.log('FAILED:', f.name, f.detail)
  process.exitCode = 1
}