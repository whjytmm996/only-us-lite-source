/**
 * 房间侧栏线路折叠回归（1.8.16 · P2）
 *
 * 覆盖两条渲染路径：
 * 1) 本机有完整 cms 索引（房主/已补全片源）：15 条线路，当前线路排第一、健康度前 2 补位，
 *    默认 3 条 +「更多线路（12）」，展开显示全部 15 条，收起恢复；切换可见线路后当前线仍固定可见。
 * 2) 加入者只有房间 sourceList（无本机 cms 索引）：12 条线路，默认 3 条 +「更多线路（9）」，可展开/收起。
 * 3) 390px 手机视口：折叠态无横向溢出，展开/收起可点。
 *
 * 用法：
 *   BASE=https://only-us-lite.pages.dev CHROME_PATH=/usr/local/bin/chromium node scripts/audit/room-line-collapse-audit.mjs
 *   BASE=http://127.0.0.1:4173 API_BASE=https://only-us-lite.pages.dev ... node scripts/audit/room-line-collapse-audit.mjs
 *   可加 --out /path/report.json 输出结构化结果；自动解散临时房。
 */
import { chromium } from 'playwright-core'
import { mkdirSync, writeFileSync } from 'node:fs'

const BASE = (process.env.BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const API_BASE = (process.env.API_BASE || BASE).replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const SHOTS = process.env.SHOTS || 'shots/room-line-collapse'
const TAG = process.env.TAG || 'prod'
const outFlag = process.argv.indexOf('--out')
const OUT = outFlag >= 0 ? process.argv[outFlag + 1] : ''

mkdirSync(SHOTS, { recursive: true })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const check = (id, name, ok, detail = '') => {
  results.push({ id, name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${id} · ${name}${detail ? ` · ${detail}` : ''}`)
}
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}
const now = Date.now()

const HEALTH = {
  'line-2': { fail: 0, slow: 0, at: now, ok: 2, ms: 200 },
  'line-11': { fail: 0, slow: 0, at: now, ok: 1, ms: 4000 },
  'line-5': { fail: 0, slow: 0, at: now, ok: 1, ms: 8000 },
  'line-1': { fail: 2, slow: 0, at: now, lastReason: '测试坏线' },
}

function linesFixture(count) {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1
    const id = `line-${n}`
    return {
      id,
      sourceId: `src-${n}`,
      sourceName: `站点${String(n).padStart(2, '0')}`,
      from: `from${n}`,
      episodes: [{ name: '第1集', url: `https://example.invalid/${id}.m3u8`, direct: true }],
    }
  })
}

function cmsFilmFixture() {
  const lines = linesFixture(15)
  const filmId = 'cms-probecms-1'
  const sources = lines.map((line, index) => ({
    id: `cms-${line.id}-e1`,
    filmId,
    name: `${line.sourceName} · 第1集`,
    url: `https://example.invalid/${line.id}.m3u8`,
    type: 'hls',
    priority: index,
    createdAt: now,
    updatedAt: now,
    lastCheckStatus: 'unknown',
  }))
  return {
    id: filmId,
    title: '线路折叠测试',
    subtitle: '第1集',
    url: sources[7].url,
    license: '苹果CMS 聚合',
    note: '15/15 条线路 · 1 集',
    tone: ['#8b7cff', '#5b8def'],
    defaultSourceId: sources[7].id,
    createdAt: now,
    updatedAt: now,
    sources,
    cms: {
      key: 'probecms',
      name: '线路折叠测试',
      year: '2026',
      type: '测试',
      remarks: '',
      poster: '',
      lines,
    },
    cmsEpisode: { lineId: 'line-8', index: 0, name: '第1集' },
  }
}

async function postRoom(code, body) {
  const res = await fetch(`${API_BASE}/api/room/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, text: await res.text() }
}

async function seedRoom(code, clientId, state) {
  const now = Date.now()
  const payload = {
    url: state.url,
    filmId: state.filmId,
    sourceId: state.sourceId,
    sourceProvider: state.sourceProvider,
    title: state.title,
    sourceList: state.sourceList,
    event: 'load',
    time: 0,
    paused: true,
    playbackRate: 1,
    by: clientId,
    clock: now,
    seq: 1,
    ts: now,
  }
  const res = await postRoom(code, {
    clientId,
    create: true,
    state: payload,
    presence: { ready: false, buffering: false },
  })
  if (res.status !== 200) throw new Error(`seed room failed ${res.status}: ${res.text.slice(0, 160)}`)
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
      tx.onabort = () => reject(tx.error ?? new Error('seed tx aborted'))
    })
    db.close()
  }, { film })
}

async function chipSnapshot(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.room-page .room-side')
    const chips = [...(root?.querySelectorAll('.line-chip') ?? [])]
    const more = root?.querySelector('.line-more') ?? null
    const moreRect = more?.getBoundingClientRect()
    return {
      chips: chips.map(el => {
        const own = [...el.childNodes]
          .filter(node => node.nodeType === Node.TEXT_NODE)
          .map(node => node.textContent ?? '')
          .join('')
          .trim()
        return {
          name: own,
          current: el.classList.contains('is-current'),
          pressed: el.getAttribute('aria-pressed'),
        }
      }),
      more: more
        ? {
            text: (more.textContent ?? '').replace(/\s+/g, ' ').trim(),
            expanded: more.getAttribute('aria-expanded'),
            height: moreRect ? Math.round(moreRect.height) : 0,
            visible: moreRect ? moreRect.width > 0 && moreRect.height > 0 : false,
          }
        : null,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      sideOverflow: root ? root.scrollWidth > root.clientWidth + 1 : false,
    }
  })
}

const names = snap => snap.chips.map(chip => chip.name)
const described = snap => ({
  count: snap.chips.length,
  names: names(snap),
  current: snap.chips.find(chip => chip.current)?.name ?? '',
  more: snap.more,
  overflow: snap.overflow,
  sideOverflow: snap.sideOverflow,
})

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

async function setupPage(code, clientId, ctxOptions) {
  const ctx = await br.newContext({ ...ctxOptions, serviceWorkers: 'block' })
  const page = await ctx.newPage()
  const pageErrors = []
  const badApi = []
  const pendingMedia = []
  page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 160)))
  page.on('response', r => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/') && r.status() >= 400) badApi.push(`${r.status()} ${u.pathname}`)
  })
  await page.addInitScript(({ code, clientId, health }) => {
    try {
      sessionStorage.setItem('onlyus.lite.clientId', clientId)
      sessionStorage.setItem(`only-us-host-${code}`, '1')
      localStorage.setItem('only-us-line-health', JSON.stringify(health))
      localStorage.removeItem('only-us-line-lock')
    } catch {
      // 初始化脚本在空白页可能没有 storage，首屏会再设一次
    }
  }, { code, clientId, health: HEALTH })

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
    if (API_BASE === BASE) {
      await route.continue().catch(() => {})
      return
    }
    try {
      const response = await route.fetch({ url: `${API_BASE}${incoming.pathname}${incoming.search}` })
      await route.fulfill({ response })
    } catch {
      await route.abort().catch(() => {})
    }
  })
  // 假片源保持挂起：不触发播放器 8 秒慢线换线，也不产生真实外网请求。
  await page.route('https://example.invalid/**', route => {
    pendingMedia.push(route)
  })
  return { ctx, page, pageErrors, badApi, pendingMedia }
}

async function cleanupPage(session, code, clientId) {
  const { ctx, page, pendingMedia } = session
  for (const route of pendingMedia) await route.abort().catch(() => {})
  await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
  await ctx.close()
  await postRoom(code, { clientId, dissolve: true }).catch(() => {})
}

try {
  // ---------- A. 本机 cms 索引路径（15 条） ----------
  const codeA = randCode()
  const clientA = `probe-line-cms-${Date.now().toString(36)}`
  const film = cmsFilmFixture()
  await seedRoom(codeA, clientA, {
    url: film.url,
    filmId: film.id,
    sourceId: film.defaultSourceId,
    title: film.title,
  })
  const desktop = await setupPage(codeA, clientA, { viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false })
  const page = desktop.page

  await page.goto(`${BASE}/?room=${codeA}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await sleep(250)
  await seedCmsFilm(page, film)
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.room-page .room-side .line-chip', { timeout: 15000 }).catch(() => {})
  await page.waitForSelector('.room-page .room-side .side-head-right', { timeout: 10000 }).catch(() => {})
  await sleep(200)
  await page.screenshot({ path: `${SHOTS}/${TAG}-cms-collapsed.png` })

  const collapsed = await chipSnapshot(page)
  check('cms-collapsed-count', '15 条线路默认只显示 3 条', collapsed.chips.length === 3, JSON.stringify(described(collapsed)))
  check(
    'cms-collapsed-current-first',
    '折叠态当前线路（本机实际播放站点02）排第一且高亮',
    collapsed.chips[0]?.name === '站点02' && collapsed.chips[0]?.current && collapsed.chips[0]?.pressed === 'true',
    JSON.stringify(collapsed.chips),
  )
  check(
    'cms-collapsed-health-picks',
    '其余两条按本机健康度取前 2（站点11、站点05）',
    names(collapsed)[1] === '站点11' && names(collapsed)[2] === '站点05',
    JSON.stringify(names(collapsed)),
  )
  check(
    'cms-more-label',
    '折叠按钮文案为「更多线路（12）」且 aria-expanded=false',
    collapsed.more?.text === '更多线路（12）' && collapsed.more?.expanded === 'false' && collapsed.more?.visible,
    JSON.stringify(collapsed.more),
  )
  check('cms-desktop-no-overflow', '桌面折叠态侧栏与页面无横向溢出', !collapsed.overflow && !collapsed.sideOverflow, JSON.stringify({ overflow: collapsed.overflow, sideOverflow: collapsed.sideOverflow }))

  const moreBtn = page.locator('.room-page .room-side .line-more')
  if (await moreBtn.count()) await moreBtn.click()
  await sleep(150)
  const expanded = await chipSnapshot(page)
  await page.screenshot({ path: `${SHOTS}/${TAG}-cms-expanded.png` })
  check('cms-expand-all', '点击「更多线路」展开全部 15 条且保持原顺序', expanded.chips.length === 15 && names(expanded)[0] === '站点01' && names(expanded)[14] === '站点15', JSON.stringify({ count: expanded.chips.length, first: names(expanded)[0], last: names(expanded)[14] }))
  check(
    'cms-expand-button-state',
    '展开后按钮变「收起线路」且 aria-expanded=true',
    expanded.more?.text === '收起线路' && expanded.more?.expanded === 'true',
    JSON.stringify(expanded.more),
  )

  if (await moreBtn.count()) await moreBtn.click()
  await sleep(150)
  const recollapsed = await chipSnapshot(page)
  check(
    'cms-collapse-again',
    '再点「收起线路」回到 3 条 +「更多线路（12）」',
    recollapsed.chips.length === 3 && recollapsed.more?.text === '更多线路（12）' && recollapsed.more?.expanded === 'false',
    JSON.stringify(described(recollapsed)),
  )

  const target = page.locator('.room-page .room-side .line-chip').filter({ hasText: '站点11' }).first()
  if (await target.count()) await target.click()
  await page.waitForFunction(
    () => {
      const chip = document.querySelector('.room-page .room-side .line-chip.is-current')
      return chip && (chip.childNodes[0]?.textContent ?? '').trim() === '站点11'
    },
    null,
    { timeout: 8000 },
  ).catch(() => {})
  await sleep(200)
  const switched = await chipSnapshot(page)
  check('cms-switch-visible-line', '点击可见线路「站点11」后当前线路切到站点11', switched.chips.find(chip => chip.current)?.name === '站点11', JSON.stringify(switched.chips))
  check(
    'cms-switch-keeps-current',
    '换线后仍只显示 3 条，当前线排第一，其余按健康度补站点02、站点05',
    switched.chips.length === 3 && names(switched).join(',') === '站点11,站点02,站点05' && switched.more?.text === '更多线路（12）',
    JSON.stringify(described(switched)),
  )
  check('cms-switch-hides-old', '换线后房间原选线路「站点08」不在默认 3 条内', !names(switched).includes('站点08'), JSON.stringify(names(switched)))
  check('cms-no-js-errors', 'cms 路径无页面 JS 报错/接口错误', desktop.pageErrors.length === 0 && desktop.badApi.length === 0, [...desktop.pageErrors, ...desktop.badApi].slice(0, 3).join(' | ') || 'clean')

  // 390px 手机视口复用同一房间
  await page.setViewportSize({ width: 390, height: 844 })
  await sleep(200)
  const mobileCollapsed = await chipSnapshot(page)
  await page.screenshot({ path: `${SHOTS}/${TAG}-cms-mobile-collapsed.png`, fullPage: true })
  check(
    'mobile-collapsed-count',
    '手机 390px 折叠态仍只显示 3 条且按钮可点',
    mobileCollapsed.chips.length === 3 && mobileCollapsed.more?.visible && (mobileCollapsed.more?.height ?? 0) >= 30,
    JSON.stringify({ ...described(mobileCollapsed), mobileOverflow: mobileCollapsed.overflow }),
  )
  check('mobile-no-overflow', '手机折叠态页面与侧栏无横向溢出', !mobileCollapsed.overflow && !mobileCollapsed.sideOverflow, JSON.stringify({ overflow: mobileCollapsed.overflow, sideOverflow: mobileCollapsed.sideOverflow }))
  if (await moreBtn.count()) await moreBtn.click()
  await sleep(150)
  const mobileExpanded = await chipSnapshot(page)
  await page.screenshot({ path: `${SHOTS}/${TAG}-cms-mobile-expanded.png`, fullPage: true })
  check(
    'mobile-expand-collapse',
    '手机点开显示全部 15 条、再点收回 3 条',
    mobileExpanded.chips.length === 15 && mobileExpanded.more?.text === '收起线路',
    JSON.stringify(described(mobileExpanded)),
  )
  if (await moreBtn.count()) await moreBtn.click()
  await sleep(150)
  const mobileBack = await chipSnapshot(page)
  check('mobile-collapse-back', '手机再点收起回到 3 条', mobileBack.chips.length === 3 && mobileBack.more?.text === '更多线路（12）', JSON.stringify(described(mobileBack)))
  check('mobile-no-js-errors', '手机折叠/展开流程无页面 JS 报错', desktop.pageErrors.length === 0 && desktop.badApi.length === 0, [...desktop.pageErrors, ...desktop.badApi].slice(0, 3).join(' | ') || 'clean')
  await cleanupPage(desktop, codeA, clientA)

  // ---------- B. 加入者 sourceList 回退路径（12 条） ----------
  const codeB = randCode()
  const clientB = `probe-line-fallback-${Date.now().toString(36)}`
  const fallbackLines = linesFixture(12)
  const sourceList = fallbackLines.map(line => ({
    id: `cms-${line.id}-e1`,
    name: `${line.sourceName} · 第1集`,
    url: `https://example.invalid/${line.id}.m3u8`,
  }))
  await seedRoom(codeB, clientB, {
    url: sourceList[5].url,
    filmId: 'cms-fallbck-1',
    sourceId: sourceList[5].id,
    title: '加入者线路折叠测试',
    sourceList,
  })
  const joiner = await setupPage(codeB, clientB, { viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false })
  const pageB = joiner.page
  await pageB.goto(`${BASE}/?room=${codeB}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await pageB.waitForSelector('.room-page .room-side .line-chip', { timeout: 12000 }).catch(() => {})
  await sleep(200)
  await pageB.screenshot({ path: `${SHOTS}/${TAG}-fallback-collapsed.png` })
  const fb = await chipSnapshot(pageB)
  check('fallback-collapsed-count', '加入者 12 条线路默认只显示 3 条', fb.chips.length === 3, JSON.stringify(described(fb)))
  check(
    'fallback-current-first',
    '加入者当前线路（本机实际播放站点02）排第一且高亮',
    fb.chips[0]?.name === '站点02' && fb.chips[0]?.current && fb.chips[0]?.pressed === 'true',
    JSON.stringify(fb.chips),
  )
  check(
    'fallback-health-picks',
    '加入者其余两条按健康度取前 2（站点11、站点05）',
    names(fb)[1] === '站点11' && names(fb)[2] === '站点05',
    JSON.stringify(names(fb)),
  )
  check(
    'fallback-more-label',
    '加入者折叠按钮文案为「更多线路（9）」',
    fb.more?.text === '更多线路（9）' && fb.more?.expanded === 'false',
    JSON.stringify(fb.more),
  )
  const moreB = pageB.locator('.room-page .room-side .line-more')
  if (await moreB.count()) await moreB.click()
  await sleep(150)
  const fbExpanded = await chipSnapshot(pageB)
  check(
    'fallback-expand-all',
    '加入者点开显示全部 12 条且保持原顺序',
    fbExpanded.chips.length === 12 && names(fbExpanded)[0] === '站点01' && names(fbExpanded)[11] === '站点12',
    JSON.stringify({ count: fbExpanded.chips.length, first: names(fbExpanded)[0], last: names(fbExpanded)[11] }),
  )
  if (await moreB.count()) await moreB.click()
  await sleep(150)
  const fbBack = await chipSnapshot(pageB)
  check('fallback-collapse-again', '加入者收起回到 3 条 +「更多线路（9）」', fbBack.chips.length === 3 && fbBack.more?.text === '更多线路（9）', JSON.stringify(described(fbBack)))
  check('fallback-no-js-errors', '加入者路径无页面 JS 报错/接口错误', joiner.pageErrors.length === 0 && joiner.badApi.length === 0, [...joiner.pageErrors, ...joiner.badApi].slice(0, 3).join(' | ') || 'clean')
  await cleanupPage(joiner, codeB, clientB)
} finally {
  await br.close()
}

const failed = results.filter(result => !result.ok)
const summary = `SUMMARY ${results.length - failed.length}/${results.length} PASS`
console.log(`\n${summary}`)
if (failed.length) {
  console.log('FAILED:')
  for (const item of failed) console.log(`- ${item.id} :: ${item.name} :: ${item.detail}`)
  process.exitCode = 1
}
if (OUT) {
  writeFileSync(OUT, `${JSON.stringify({ base: BASE, apiBase: API_BASE, tag: TAG, at: new Date().toISOString(), exitCode: failed.length ? 1 : 0, summary, results }, null, 2)}\n`)
}