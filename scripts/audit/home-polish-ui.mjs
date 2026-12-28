/**
 * 首页观感回归（1.6.9）：
 * - 搜索框不再框套框：外层表单无边框/底色/内边距，聚焦只有输入框一圈光环
 * - 海报副标题去掉「本机有源」，改为年份 · 媒介 · 类型（最多两个），过长省略
 * - 手机端搜索建议面板与输入框左对齐、右边贴齐工具栏
 * 用法：BASE=http://127.0.0.1:4173 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/home-polish-ui.mjs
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

const genrePool = [
  ['科幻', '动作', '冒险'],
  ['动画', '奇幻', '家庭'],
  ['剧情', '悬疑'],
  ['喜剧', '家庭'],
  ['动作', '犯罪'],
  ['爱情', '剧情'],
]
const titles = ['复仇者联盟5', '沙丘3', '超级倒霉日', '纸老虎', '以他人之名', '荒野丛林', '如何干一票大的', '流浪地球2', '熊出没', '哪吒', '长安三万里', '封神第二部']
const films = titles.map((title, index) => ({
  id: `tmdb-${index % 4 === 3 ? 'tv' : 'movie'}-${100 + index}`,
  provider: 'tmdb',
  mediaType: index % 4 === 3 ? 'tv' : 'movie',
  tmdbId: 100 + index,
  title,
  year: 2020 + (index % 7),
  voteAverage: 6.5 + (index % 5) * 0.4,
  overview: `${title} 简介`,
  genres: genrePool[index % genrePool.length],
}))
const payload = { provider: 'tmdb', page: 1, totalPages: 10, results: films }

async function openPage(browser, viewport) {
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
    if (path === '/api/catalog/trending') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) })
    }
    if (path === '/api/catalog/discover') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ provider: 'tmdb', page: 1, totalPages: 0, results: [] }) })
    }
    if (path === '/api/catalog/search') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ provider: 'tmdb', page: 1, totalPages: 1, totalResults: 1, results: [films[0]] }) })
    }
    if (path === '/api/cms/search') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ query: '', sources: [], films: [] }) })
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], provider: 'tmdb', page: 1, totalPages: 0, results: [] }) })
  })
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.catalog-card', { timeout: 15000 })
  await page.waitForTimeout(1300)
  return { context, page, pageErrors, consoleErrors }
}

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })

/* ---------- 桌面：搜索框单层结构 + 副标题类型 ---------- */
{
  const { context, page, pageErrors, consoleErrors } = await openPage(browser, { width: 1440, height: 900 })

  const chrome = await page.evaluate(() => {
    const pick = selector => {
      const el = document.querySelector(selector)
      const style = getComputedStyle(el)
      return { border: style.borderTopWidth, bg: style.backgroundColor, shadow: style.boxShadow, padding: style.padding, radius: style.borderRadius }
    }
    return { form: pick('.discover-form'), field: pick('.search-field'), input: pick('.discover-form input'), submit: pick('.discover-form button.primary') }
  })
  check('搜索表单外层不再套框', chrome.form.border === '0px' && chrome.form.bg === 'rgba(0, 0, 0, 0)' && chrome.form.shadow === 'none' && chrome.form.padding === '0px', JSON.stringify(chrome.form))
  check('输入框自身保留单层描边与 13px 圆角', chrome.input.border === '1px' && chrome.input.radius === '13px' && chrome.input.bg !== 'rgba(0, 0, 0, 0)', JSON.stringify(chrome.input))
  check('搜索按钮与输入框同高圆角', chrome.submit.radius === '13px' && chrome.submit.border === '0px')

  await page.locator('.discover-form input').focus()
  await page.waitForTimeout(120)
  const focused = await page.evaluate(() => {
    const style = getComputedStyle(document.querySelector('.discover-form'))
    const field = getComputedStyle(document.querySelector('.search-field'))
    return { formShadow: style.boxShadow, formBorder: style.borderTopWidth, formBg: style.backgroundColor, fieldShadow: field.boxShadow }
  })
  check('聚焦时只有输入框一圈光环，外层不再发光', focused.formShadow === 'none' && focused.formBorder === '0px' && focused.formBg === 'rgba(0, 0, 0, 0)' && focused.fieldShadow !== 'none', JSON.stringify(focused))
  await page.screenshot({ path: `${SHOTS}/home-polish-desktop-focus.png` })
  await page.locator('.discover-form input').blur()

  const subs = await page.locator('.rail-track .catalog-card').evaluateAll(cards => {
    return cards.slice(0, 8).map(card => {
      const sub = card.querySelector('.catalog-sub')
      const style = getComputedStyle(sub)
      return {
        text: sub?.innerText || '',
        hasSourceSpan: Boolean(sub?.querySelector('.catalog-source')),
        overflow: sub ? sub.scrollWidth > sub.clientWidth + 1 : false,
        nowrap: style.whiteSpace === 'nowrap' && style.overflow === 'hidden' && style.textOverflow === 'ellipsis',
      }
    })
  })
  check('海报副标题不再出现本机有源', subs.every(item => !item.text.includes('本机有源') && !item.hasSourceSpan), JSON.stringify(subs[0]))
  check('海报副标题带出影片类型', subs.every((item, index) => item.text.includes(genrePool[index % genrePool.length][0])), subs.slice(0, 3).map(item => item.text).join(' | '))
  check('海报副标题单行省略规则生效', subs.every(item => item.nowrap) && subs.every(item => !item.overflow), subs.map(item => item.text).join(' | '))
  check('桌面无页面 JS 报错', pageErrors.length === 0, pageErrors.join(' / '))
  check('桌面无 console error', consoleErrors.length === 0, consoleErrors.join(' / '))
  await context.close()
}

/* ---------- 手机：搜索面板对齐与宽度 ---------- */
{
  const { context, page, pageErrors, consoleErrors } = await openPage(browser, { width: 390, height: 844 })
  const idle = await page.evaluate(() => {
    const form = getComputedStyle(document.querySelector('.discover-form'))
    return {
      scrollWidth: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
      formBorder: form.borderTopWidth,
      formBg: form.backgroundColor,
    }
  })
  check('手机搜索框外层无边框无套壳', idle.formBorder === '0px' && idle.formBg === 'rgba(0, 0, 0, 0)', JSON.stringify(idle))
  check('手机页面无横向溢出', idle.scrollWidth <= idle.viewport + 1, `${idle.scrollWidth}/${idle.viewport}`)

  const input = page.locator('.discover-form input')
  await input.focus()
  await input.fill('复仇')
  await page.waitForSelector('.search-suggest button', { timeout: 3000 })
  await page.waitForTimeout(150)
  const layout = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect()
    const inputRect = rect('.discover-form input')
    const toolbarRect = rect('.discover-toolbar')
    const menuRect = rect('.search-suggest')
    return {
      inputLeft: inputRect.left,
      inputRight: inputRect.right,
      menuLeft: menuRect.left,
      menuRight: menuRect.right,
      toolbarRight: toolbarRect.right,
      viewport: window.innerWidth,
    }
  })
  check('手机建议面板与输入框左对齐', Math.abs(layout.menuLeft - layout.inputLeft) <= 1, JSON.stringify(layout))
  check('手机建议面板右边贴齐工具栏且不溢出', Math.abs(layout.menuRight - layout.toolbarRight) <= 1 && layout.menuRight <= layout.viewport, JSON.stringify(layout))
  await page.screenshot({ path: `${SHOTS}/home-polish-mobile-focus.png` })
  check('手机无页面 JS 报错', pageErrors.length === 0, pageErrors.join(' / '))
  check('手机无 console error', consoleErrors.length === 0, consoleErrors.join(' / '))
  await context.close()
}

await browser.close()
const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
process.exit(failed.length ? 1 : 0)