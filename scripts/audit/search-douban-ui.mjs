/**
 * 豆瓣补充源 UI 回归（1.3.44）：
 * - 本地 wrangler 没有 TMDB key，主搜索必然失败 —— 正好模拟「TMDB 挂了/超时」
 * - 断言：豆瓣补充区仍然出现、点开有条目资料与热评、下方直接能找片源
 * 用法：BASE=http://127.0.0.1:8788 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/search-douban-ui.mjs
 */
import { chromium } from 'playwright-core'

const BASE = process.env.BASE || 'http://127.0.0.1:8788'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const QUERY = process.env.QUERY || '异人之下'

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 430, height: 932 } })
const errors = []
page.on('pageerror', error => errors.push(String(error?.message ?? error).slice(0, 160)))

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}

await page.goto(BASE, { waitUntil: 'domcontentloaded' })
const input = page.locator('.discover-form input')
await input.fill(QUERY)
await input.press('Enter')

try {
  await page.waitForSelector('.db-strip', { timeout: 25000 })
  check('豆瓣补充区出现', true)
} catch {
  check('豆瓣补充区出现', false, '25s 内没等到 .db-strip')
}

const chips = page.locator('.db-chip')
const chipCount = await chips.count()
check('豆瓣结果至少 3 条', chipCount >= 3, `count=${chipCount}`)
const chipTexts = (await chips.allInnerTexts()).join(' | ')
check('结果包含目标片名', chipTexts.includes(QUERY), chipTexts.slice(0, 120))

const target = chips.filter({ hasText: '2024' }).first()
if (await target.count()) {
  await target.click()
} else {
  await chips.first().click()
}

try {
  await page.waitForSelector('.db-title', { timeout: 20000 })
  const title = (await page.locator('.db-title').innerText()).trim()
  check('条目面板打开', Boolean(title), title)
  await page.waitForSelector('.db-score', { timeout: 15000 }).catch(() => {})
  const score = (await page.locator('.db-score').count()) ? (await page.locator('.db-score').innerText()).trim() : ''
  check('展示豆瓣评分', /豆瓣\s*\d+(\.\d+)?/.test(score), score)
  await page.waitForSelector('.db-review', { timeout: 20000 }).catch(() => {})
  const reviews = await page.locator('.db-review').count()
  check('展示豆瓣热评', reviews >= 1, `reviews=${reviews}`)
  check('面板内可找片源', (await page.locator('.cms-auto').count()) > 0)
  await page.screenshot({ path: '/home/user/shots/daily/search-douban.png', fullPage: false })
} catch (error) {
  check('条目面板打开', false, String(error?.message ?? error).slice(0, 120))
}

check('无页面 JS 报错', errors.length === 0, errors.slice(0, 2).join(' / '))

await browser.close()
const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
process.exit(failed.length ? 1 : 0)
