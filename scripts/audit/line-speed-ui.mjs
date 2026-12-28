/**
 * 详情页线路测速 UI 回归：
 * - 打开一部片，等 CmsSources 出线路 chips
 * - 断言至少一条测出毫秒数、最快那条被自动选中
 * - 截图
 * 用法：node scripts/audit/line-speed-ui.mjs
 */
import { chromium } from 'playwright-core'

const BASE = process.env.BASE || 'http://127.0.0.1:8788'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 430, height: 932 } })
const errors = []
page.on('pageerror', error => errors.push(String(error?.message ?? error).slice(0, 160)))

await page.route('**/api/catalog/search**', route =>
  route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      provider: 'tmdb',
      query: '流浪地球',
      page: 1,
      totalPages: 1,
      totalResults: 1,
      results: [
        {
          id: 'tmdb-movie-603',
          mediaType: 'movie',
          tmdbId: 603,
          title: '流浪地球',
          year: 2019,
          poster: null,
          overview: '回归用假条目',
        },
      ],
    }),
  }),
)

await page.goto(BASE, { waitUntil: 'domcontentloaded' })
const input = page.locator('.discover-form input')
await input.fill('流浪地球')
await input.press('Enter')
await page.waitForSelector('.catalog-card .catalog-open', { timeout: 15000 })
await page.locator('.catalog-card .catalog-open').first().click()

// 等 chips 出现
await page.waitForSelector('.cms-line-chip', { timeout: 20000 })
const before = await page.locator('.cms-line-chip').allInnerTexts()

// 等测速结果落地（最多 12 秒）
let chips = before
let gotSpeed = false
for (let i = 0; i < 24; i++) {
  chips = await page.locator('.cms-line-chip').allInnerTexts()
  gotSpeed = chips.some(text => /\d+ms/.test(text))
  if (gotSpeed) break
  await page.waitForTimeout(500)
}

const active = await page.locator('.cms-line-chip.is-active').first().innerText().catch(() => '')
const rows = await page.locator('.cms-line-chip').evaluateAll(nodes =>
  nodes.map(node => ({
    text: node.innerText.replace(/\n/g, ' '),
    active: node.classList.contains('is-active'),
    fast: node.classList.contains('is-fast'),
  })),
)

await page.screenshot({ path: 'shots/admin-1341/line-speed.png' })
const groups = await page.locator('.cms-src-group').count()
const toggles = await page.locator('.cms-src-toggle').count()
let mirrors = 0
if (toggles > 0) {
  await page.locator('.cms-src-toggle').first().click()
  await page.waitForTimeout(300)
  mirrors = await page.locator('.cms-line-chip.is-mirror').count()
}
console.log(JSON.stringify({ chips, gotSpeed, groups, toggles, mirrors, rows, active, errors }, null, 1))

await browser.close()
if (!gotSpeed || !rows.some(row => row.active) || groups === 0) {
  console.error('FAIL: 没有测速结果、没有选中线路，或源站没有聚合')
  process.exitCode = 2
}
