/**
 * 搜索联想回归（1.6.8）：
 * - 本地热门立即出、远程 150ms 防抖后补充、加载态、id 去重、键盘/点击选择
 * - Esc 分层、缓存叫回、拉丁单字母不请求、清空后恢复、失败静默、竞态不串台、手机整行面板
 * 用法：BASE=http://127.0.0.1:4173 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/search-suggest-ui.mjs
 */
import { chromium } from 'playwright-core'
import { mkdirSync } from 'node:fs'

const BASE = process.env.BASE || 'http://127.0.0.1:4173'
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const SHOTS = process.env.SHOTS || '/home/user/shots/daily'
mkdirSync(SHOTS, { recursive: true })

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const film = (id, mediaType, tmdbId, title, year, voteAverage) => ({
  id,
  provider: 'tmdb',
  mediaType,
  tmdbId,
  title,
  year,
  voteAverage,
  overview: `${title} 简介`,
  genres: ['剧情'],
})

const localFilms = [
  film('tmdb-movie-101', 'movie', 101, '热播·复仇者', 2024, 8.5),
  film('tmdb-tv-102', 'tv', 102, '热播·动画', 2023, 7.9),
]
const localFailureFilms = [
  film('tmdb-movie-301', 'movie', 301, '故障测试片', 2022, 7.1),
  film('tmdb-movie-302', 'movie', 302, '普通热播片', 2021, 6.8),
]
const remoteSuggestionFilms = {
  '复仇者联盟：终局之战': [film('tmdb-movie-201', 'movie', 201, '复仇者联盟：终局之战', 2019, 8.4)],
  '复仇者：动画剧集': [film('tmdb-tv-202', 'tv', 202, '复仇者：动画剧集', 2021, 8.1)],
}

function payload(query, items) {
  return {
    provider: 'tmdb',
    query,
    page: 1,
    totalPages: 1,
    totalResults: items.length,
    results: items,
  }
}

async function openPage(browser, { viewport = { width: 1440, height: 900 }, trending = localFilms, onSearch }) {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', error => pageErrors.push(String(error?.message ?? error).slice(0, 200)))
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 200))
  })

  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    try {
      if (path === '/api/catalog/trending') {
        return await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload('', trending)) })
      }
      if (path === '/api/catalog/top-rated') {
        return await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload('', trending)) })
      }
      if (path === '/api/catalog/discover') {
        return await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ provider: 'tmdb', page: 1, totalPages: 0, results: [] }) })
      }
      if (path === '/api/catalog/search') {
        const query = url.searchParams.get('q') || ''
        const result = await onSearch(query)
        if (result.delay) await sleep(result.delay)
        if (result.status && result.status !== 200) {
          return await route.fulfill({
            status: result.status,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'mock failure', code: 'upstream_error' }),
          })
        }
        return await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(payload(query, result.results || [])),
        })
      }
      if (path === '/api/douban/suggest') {
        return await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }) })
      }
      if (path === '/api/cms/search') {
        return await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ query: '', sources: [], films: [] }) })
      }
      return await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) })
    } catch {
      // 请求已被前端取消时 route 可能失效，测试里忽略即可。
    }
  })

  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.discover-form input', { timeout: 10000 })
  if (trending.length > 0) {
    await page.waitForFunction(() => document.querySelectorAll('.hero, .catalog-card').length > 0, null, { timeout: 10000 })
  } else {
    await sleep(200)
  }
  return { context, page, pageErrors, consoleErrors }
}

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })

/* ---------- A. 本地先出、远程后补、加载态、去重、键盘选择、搜索联动 ---------- */
{
  const searchHits = []
  let firstRequestAt = 0
  const { context, page, pageErrors, consoleErrors } = await openPage(browser, {
    onSearch: async query => {
      searchHits.push(query)
      if (query === '复仇') {
        if (!firstRequestAt) firstRequestAt = Date.now()
        return {
          delay: 220,
          results: [
            localFilms[0],
            ...remoteSuggestionFilms['复仇者联盟：终局之战'],
            ...remoteSuggestionFilms['复仇者：动画剧集'],
          ],
        }
      }
      return { delay: 20, results: remoteSuggestionFilms[query] || [] }
    },
  })

  // `/` 快捷键聚焦
  const kbdGeom = await page.evaluate(() => {
    const kbd = document.querySelector('.search-kbd')
    const field = document.querySelector('.search-field')
    if (!kbd || !field) return null
    const k = kbd.getBoundingClientRect()
    const f = field.getBoundingClientRect()
    return { display: getComputedStyle(kbd).display, inside: k.left >= f.left && k.right <= f.right, gap: f.right - k.right }
  })
  check('空搜索框 / 键帽仍在输入框内', Boolean(kbdGeom && kbdGeom.display !== 'none' && kbdGeom.inside), JSON.stringify(kbdGeom))

  await page.keyboard.press('/')
  const focused = await page.evaluate(() => document.activeElement === document.querySelector('.discover-form input'))
  check('按 / 聚焦搜索框', focused)

  const input = page.locator('.discover-form input')
  const fillAt = Date.now()
  await input.fill('复仇')
  await page.waitForSelector('.search-suggest button', { timeout: 1000 })
  const localVisibleAt = Date.now()
  check('本地建议立即可见（先于远程）', localVisibleAt - fillAt < 150 && searchHits.length === 0, `${localVisibleAt - fillAt}ms, hits=${searchHits.length}`)
  const localText = await page.locator('.search-suggest').innerText()
  check('本地条目标明类型/年份/评分', localText.includes('热播·复仇者') && localText.includes('电影 · 2024 · ★ 8.5'), localText.replace(/\n/g, ' | ').slice(0, 100))

  await page.waitForSelector('.search-suggest-status', { timeout: 1200 })
  const statusText = (await page.locator('.search-suggest-status').innerText()).trim()
  const busy = await page.locator('.search-suggest').getAttribute('aria-busy')
  check('远程请求显示轻量加载态', statusText.includes('正在找更多') && busy === 'true', `${statusText} / aria-busy=${busy}`)

  await page.waitForFunction(() => document.querySelector('.search-suggest')?.innerText.includes('终局之战'), null, { timeout: 2500 })
  check('远程请求经过 150ms 防抖', firstRequestAt - fillAt >= 130, `${firstRequestAt - fillAt}ms`)
  check('远程只打一次搜索接口', searchHits.filter(q => q === '复仇').length === 1, `hits=${searchHits.join(',')}`)

  const buttons = page.locator('.search-suggest button')
  const count = await buttons.count()
  const ids = await buttons.evaluateAll(nodes => nodes.map(node => node.id))
  check('本地优先且远程补充', count === 3 && (await buttons.nth(0).innerText()).includes('热播·复仇者') && (await buttons.nth(2).innerText()).includes('动画剧集'), `count=${count}`)
  check('同一部片按 id 去重', new Set(ids).size === ids.length && ids[0] === 'search-option-tmdb-movie-101', ids.join(' | '))
  const remoteMeta = await buttons.nth(2).innerText()
  check('远程条目标明剧集/年份/评分', remoteMeta.includes('剧集 · 2021 · ★ 8.1'), remoteMeta.replace(/\n/g, ' | '))

  await page.waitForFunction(() => !document.querySelector('.search-suggest-status'), null, { timeout: 1500 })
  const expanded = await input.getAttribute('aria-expanded')
  check('加载结束 aria-expanded 保持正确', expanded === 'true')

  await input.press('ArrowDown')
  await input.press('ArrowDown')
  const activeId = await input.getAttribute('aria-activedescendant')
  const activeSelected = await page.locator('.search-suggest button.is-active').getAttribute('aria-selected')
  check('方向键可选中远程建议', activeId === 'search-option-tmdb-movie-201' && activeSelected === 'true', `${activeId} / ${activeSelected}`)
  await page.screenshot({ path: `${SHOTS}/search-suggest-desktop.png` })

  await input.press('Enter')
  await page.waitForFunction(() => document.querySelector('.catalog-card')?.innerText.includes('终局之战'), null, { timeout: 3000 })
  check('选中远程建议后进入正式搜索', searchHits.includes('复仇者联盟：终局之战'), searchHits.join(' | '))
  check('选中后建议列表收起', (await page.locator('.search-suggest').count()) === 0)
  check('场景 A 无页面 JS 报错', pageErrors.length === 0, pageErrors.join(' / '))
  check('场景 A 无 console error', consoleErrors.length === 0, consoleErrors.join(' / '))
  await context.close()
}

/* ---------- B1. Esc 分层、缓存叫回、单字母不触发远程 ---------- */
{
  const searchHits = []
  const { context, page, pageErrors } = await openPage(browser, {
    onSearch: async query => {
      searchHits.push(query)
      return {
        delay: 20,
        results: query === '复仇' ? remoteSuggestionFilms['复仇者联盟：终局之战'] : query === 'ab' ? [film('tmdb-movie-901', 'movie', 901, 'AB测试片', 2020, 7.5)] : [],
      }
    },
  })
  const input = page.locator('.discover-form input')
  await input.fill('复仇')
  await page.waitForSelector('.search-suggest button:has-text("终局之战")', { timeout: 2000 })
  check('B1 首次远程联想成功', searchHits.filter(q => q === '复仇').length === 1)

  await input.press('Escape')
  check('Esc 第一层只收建议保留输入', (await page.locator('.search-suggest').count()) === 0 && (await input.inputValue()) === '复仇')
  await input.press('ArrowDown')
  await page.waitForSelector('.search-suggest button:has-text("终局之战")', { timeout: 1000 })
  const activeAfterReopen = await input.getAttribute('aria-activedescendant')
  const hitsAfterReopen = searchHits.filter(q => q === '复仇').length
  check('Esc 后 ↓ 叫回建议且命中缓存', activeAfterReopen === 'search-option-tmdb-movie-101' && hitsAfterReopen === 1, `${activeAfterReopen}, hits=${hitsAfterReopen}`)

  await input.press('Escape')
  await input.press('Escape')
  check('Esc 第二层清空输入保留焦点', (await input.inputValue()) === '' && (await page.locator('.search-suggest').count()) === 0)

  await input.fill('a')
  await sleep(380)
  check('拉丁单字母不触发远程联想', !searchHits.includes('a'), searchHits.join(','))
  await input.fill('ab')
  await page.waitForSelector('.search-suggest button:has-text("AB测试片")', { timeout: 2000 })
  check('拉丁两字符触发远程联想', searchHits.includes('ab'))

  await input.fill('复仇')
  await page.waitForSelector('.search-suggest button:has-text("终局之战")', { timeout: 2000 })
  const clearGeom = await page.evaluate(() => {
    const clear = document.querySelector('.search-clear-inline')
    const field = document.querySelector('.search-field')
    if (!clear || !field) return null
    const c = clear.getBoundingClientRect()
    const f = field.getBoundingClientRect()
    return { inside: c.left >= f.left && c.right <= f.right, gap: f.right - c.right }
  })
  check('清空按钮仍在输入框内', Boolean(clearGeom && clearGeom.inside && clearGeom.gap <= 16), JSON.stringify(clearGeom))
  const hitsBeforeClear = searchHits.length
  await page.locator('.search-clear-inline').click()
  const clearedState = await page.evaluate(() => ({
    value: document.querySelector('.discover-form input')?.value,
    focused: document.activeElement === document.querySelector('.discover-form input'),
    menu: document.querySelectorAll('.search-suggest').length,
  }))
  check('清空按钮清词并保留输入焦点', clearedState.value === '' && clearedState.focused && clearedState.menu === 0, JSON.stringify(clearedState))
  await input.fill('复仇')
  await page.waitForSelector('.search-suggest button:has-text("终局之战")', { timeout: 2000 })
  check('清空后继续输入建议正常恢复且命中缓存', searchHits.length === hitsBeforeClear, `hits=${searchHits.length} before=${hitsBeforeClear}`)
  check('B1 无页面 JS 报错', pageErrors.length === 0, pageErrors.join(' / '))
  await context.close()
}

/* ---------- B2. 远程失败静默回退，不出现错误提示 ---------- */
{
  const searchHits = []
  const { context, page, pageErrors } = await openPage(browser, {
    trending: localFailureFilms,
    onSearch: async query => {
      searchHits.push(query)
      return { status: 500, delay: 250 }
    },
  })
  const input = page.locator('.discover-form input')
  await input.fill('故障')
  await page.waitForSelector('.search-suggest button:has-text("故障测试片")', { timeout: 1000 })
  await page.waitForSelector('.search-suggest-status', { timeout: 1000 })
  await page.waitForFunction(() => !document.querySelector('.search-suggest-status'), null, { timeout: 1500 })
  const stillHasLocal = (await page.locator('.search-suggest button:has-text("故障测试片")').count()) === 1
  const errorShown = await page.locator('.discover-error').count()
  check('远程失败时本地建议保留', stillHasLocal && errorShown === 0, `local=${stillHasLocal}, error=${errorShown}`)

  await input.fill('完全不存在')
  await page.waitForSelector('.search-suggest-status', { timeout: 1000 })
  await page.waitForFunction(() => !document.querySelector('.search-suggest-status'), null, { timeout: 1500 })
  await sleep(50)
  check('远程失败且无本地匹配时静默收起', (await page.locator('.search-suggest').count()) === 0 && (await page.locator('.discover-error').count()) === 0)
  check('B2 失败重试次数为 0（每次输入只请求一次）', searchHits.filter(q => q === '完全不存在').length === 1, searchHits.join(','))
  check('B2 无页面 JS 报错', pageErrors.length === 0, pageErrors.join(' / '))
  await context.close()
}

/* ---------- C. 竞态：先发后到的旧结果不能覆盖新输入 ---------- */
{
  const searchHits = []
  const { context, page, pageErrors } = await openPage(browser, {
    trending: [],
    onSearch: async query => {
      searchHits.push(query)
      if (query === '星') {
        return { delay: 420, results: [film('tmdb-movie-811', 'movie', 811, '旧结果·星', 2001, 6.1)] }
      }
      if (query === '星际') {
        return { delay: 40, results: [film('tmdb-movie-812', 'movie', 812, '新结果·星际', 2014, 8.7)] }
      }
      if (query === '新结果·星际') {
        return { delay: 10, results: [film('tmdb-movie-812', 'movie', 812, '新结果·星际', 2014, 8.7)] }
      }
      return { delay: 10, results: [] }
    },
  })
  const input = page.locator('.discover-form input')
  await input.fill('星')
  await page.waitForFunction(() => document.querySelector('.search-suggest-status'), null, { timeout: 1000 })
  await input.fill('星际')
  await page.waitForSelector('.search-suggest button:has-text("新结果·星际")', { timeout: 2000 })
  await sleep(600)
  const menuText = (await page.locator('.search-suggest').innerText()).trim()
  check('旧请求结果不会覆盖新输入', !menuText.includes('旧结果') && menuText.includes('新结果·星际'), menuText.replace(/\n/g, ' | '))
  check('清空旧建议后只剩新结果', (await page.locator('.search-suggest button').count()) === 1)

  await page.locator('.search-suggest button').first().click()
  await page.waitForFunction(() => document.querySelector('.catalog-card')?.innerText.includes('新结果·星际'), null, { timeout: 3000 })
  check('点击远程建议触发正式搜索', searchHits.includes('新结果·星际'), searchHits.join(' | '))
  check('C 无页面 JS 报错', pageErrors.length === 0, pageErrors.join(' / '))
  await context.close()
}

/* ---------- D. 手机端布局、省略号、触控选择 ---------- */
{
  const longTitle = '一个名字特别特别长的复仇者联盟外传电影特别收藏版'
  const searchHits = []
  const { context, page, pageErrors, consoleErrors } = await openPage(browser, {
    viewport: { width: 390, height: 844 },
    trending: localFilms,
    onSearch: async query => {
      searchHits.push(query)
      if (query === '长片') {
        return {
          delay: 80,
          results: [film('tmdb-movie-701', 'movie', 701, longTitle, 2026, 8.8), film('tmdb-tv-702', 'tv', 702, '长片剧集版', 2025, 7.6)],
        }
      }
      if (query === longTitle) {
        return { delay: 10, results: [film('tmdb-movie-701', 'movie', 701, longTitle, 2026, 8.8)] }
      }
      return { delay: 10, results: [] }
    },
  })
  const secretBefore = await page.locator('.search-kbd').evaluate(el => getComputedStyle(el).display).catch(() => 'missing')
  check('手机隐藏 / 键帽', secretBefore === 'none', secretBefore)

  const input = page.locator('.discover-form input')
  await input.fill('长片')
  await page.waitForSelector('.search-suggest button:has-text("长片剧集版")', { timeout: 2000 })
  await page.waitForFunction(() => !document.querySelector('.search-suggest-status'), null, { timeout: 1500 })

  const layout = await page.evaluate(() => {
    const menu = document.querySelector('.search-suggest')
    const rect = menu.getBoundingClientRect()
    const firstSpan = menu.querySelector('button > span')
    const style = getComputedStyle(firstSpan)
    return {
      viewport: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      left: rect.left,
      right: rect.right,
      width: rect.width,
      ellipsis: style.textOverflow,
      overflow: style.overflow,
      truncated: firstSpan.scrollWidth > firstSpan.clientWidth + 1,
      text: firstSpan.innerText,
    }
  })
  check('手机无横向溢出且建议面板在视口内', layout.scrollWidth <= layout.viewport + 1 && layout.left >= 0 && layout.right <= layout.viewport + 0.5 && layout.width >= 250, JSON.stringify({ ...layout, text: undefined }))
  check('长片名省略号不顶掉元信息', layout.ellipsis === 'ellipsis' && layout.overflow === 'hidden' && (layout.truncated || layout.text.length < 16), JSON.stringify({ truncated: layout.truncated, len: layout.text.length }))

  await page.screenshot({ path: `${SHOTS}/search-suggest-mobile.png` })
  await page.locator('.search-suggest button').first().click()
  await page.waitForFunction(() => document.querySelector('.catalog-card')?.innerText.includes('特别收藏版'), null, { timeout: 3000 })
  check('手机点选远程建议触发正式搜索', searchHits.includes(longTitle), searchHits.join(' | '))
  check('D 无页面 JS 报错', pageErrors.length === 0, pageErrors.join(' / '))
  check('D 无 console error', consoleErrors.length === 0, consoleErrors.join(' / '))
  await context.close()
}

await browser.close()
const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
process.exit(failed.length ? 1 : 0)