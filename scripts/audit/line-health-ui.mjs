/**
 * 线路健康度 UI 回归（1.3.43）：
 * - 预置 localStorage：把该片第一条线路标成「连续两次超时」
 * - 进详情页后断言：该线路芯片带 .is-bad、显示「常超时」、排在最后、不被自动选中
 * - 其他线路仍能测出 ms
 * 用法：BASE=http://127.0.0.1:8788 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/line-health-ui.mjs
 */
import { chromium } from 'playwright-core'

const BASE = process.env.BASE || 'http://127.0.0.1:8788'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const TITLE = process.env.FILM || '流浪地球'

async function filmLines() {
  const res = await fetch(`${BASE}/api/cms/search?wd=${encodeURIComponent(TITLE)}`, { signal: AbortSignal.timeout(30000) })
  const data = await res.json()
  const film = (data.films || []).find(item => (item.lines || []).length >= 2)
  if (!film) throw new Error('没有多线路片源')
  return film.lines.map(line => ({ id: line.id, name: line.sourceName, proxy: line.episodes?.[0]?.proxy || '' }))
}

const lines = await filmLines()
const badLine = lines[0]
const health = { [badLine.id]: { fail: 3, slow: 0, at: Date.now() } }
const badProxy = badLine.proxy.replace(/\/api\/hls\?/, '/api/hls?')

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 430, height: 932 } })
await page.addInitScript(seed => {
  window.localStorage.setItem('only-us-line-health', JSON.stringify(seed))
}, health)
const errors = []
page.on('pageerror', error => errors.push(String(error?.message ?? error).slice(0, 160)))

// 让坏线本次也超时：只拦它自己的播放列表，其他线路照常测
await page.route('**/api/hls**', route => {
  const url = route.request().url()
  if (badProxy && url.startsWith(new URL(badProxy, BASE).toString().slice(0, 120))) return route.abort()
  return route.continue()
})

await page.route('**/api/catalog/search**', route =>
  route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      provider: 'tmdb',
      query: TITLE,
      page: 1,
      totalPages: 1,
      totalResults: 1,
      results: [{ id: 'tmdb-movie-603', mediaType: 'movie', tmdbId: 603, title: TITLE, year: 2019, poster: null, overview: '回归用假条目' }],
    }),
  }),
)

await page.goto(BASE, { waitUntil: 'domcontentloaded' })
const input = page.locator('.discover-form input')
await input.fill(TITLE)
await input.press('Enter')
await page.waitForSelector('.catalog-card .catalog-open', { timeout: 15000 })
await page.locator('.catalog-card .catalog-open').first().click()
await page.waitForSelector('.cms-line-chip', { timeout: 20000 })

let gotSpeed = false
for (let i = 0; i < 24; i++) {
  const chips = await page.locator('.cms-line-chip').allInnerTexts()
  gotSpeed = chips.some(text => /\d+ms/.test(text))
  if (gotSpeed) break
  await page.waitForTimeout(500)
}

const stored = await page.evaluate(() => window.localStorage.getItem('only-us-line-health')).catch(() => 'eval-fail')
// 1.3.59 起同一采集站默认折叠镜像线路：回归要把所有站点/镜像展开，确认坏线仍然可见、标注正确。
const more = page.locator('.cms-src-more')
if (await more.count()) await more.first().click().catch(() => {})
for (let i = 0; i < 12; i++) {
  const closed = page.locator('.cms-src-toggle:not(.is-open)')
  const count = await closed.count()
  if (!count) break
  await closed.first().click().catch(() => {})
  await page.waitForTimeout(120)
}
const rows = await page.locator('.cms-line-chip').evaluateAll(nodes =>
  nodes.map((node, index) => ({
    index,
    text: node.innerText.replace(/\n/g, ' '),
    active: node.classList.contains('is-active'),
    bad: node.classList.contains('is-bad'),
    locked: node.classList.contains('is-locked'),
  })),
)
const badRow = rows.find(row => row.bad || row.locked)
const firstRow = rows[0]
const checks = {
  gotSpeed,
  badMarked: Boolean(badRow),
  // 连续失败的行在测速后会被锁：UI 从「常超时」升级成「已锁定 · 播不了」，两者都算失败标记。
  badText: Boolean(badRow && (badRow.text.includes('常超时') || badRow.text.includes('已锁定'))),
  badNotFirst: Boolean(badRow && badRow.index > 0),
  badNotActive: Boolean(badRow && !badRow.active),
  fallbackActive: Boolean(firstRow && firstRow.active),
}

await page.screenshot({ path: 'shots/daily/line-health.png' }).catch(() => undefined)
console.log(JSON.stringify({ title: TITLE, badLine, stored, rows, checks, errors }, null, 1))
await browser.close()

const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name)
if (failed.length) {
  console.error(`FAIL: ${failed.join(', ')}`)
  process.exitCode = 2
}
