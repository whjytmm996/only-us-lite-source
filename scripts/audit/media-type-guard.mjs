import { chromium } from 'playwright-core'
const BASE = 'http://127.0.0.1:8788'
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH })
const page = await browser.newPage({ viewport: { width: 430, height: 932 } })
const filmReqs = []
page.on('request', r => { if (r.url().includes('/api/catalog/film')) filmReqs.push(r.url()) })
await page.route('**/api/catalog/search**', async route => {
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    provider: 'tmdb', query: 'jk', page: 1, totalPages: 1, totalResults: 2,
    results: [
      { id: 'tmdb-tv-24731', provider: 'tmdb', tmdbId: 24731, mediaType: 'tv', title: 'JK', year: 2006 },
      { id: 'tmdb-3-18999', provider: 'tmdb', tmdbId: 18999, mediaType: 3, title: 'J·K·西蒙斯' },
    ],
  }) })
})
await page.route('**/api/catalog/trending**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"provider":"tmdb","page":1,"totalPages":1,"totalPages2":1,"results":[]}' }))
await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' })
await page.locator('.discover-form input').fill('jk')
await page.locator('.discover-form input').press('Enter')
await page.waitForTimeout(2500)
const cards = page.locator('.catalog-card .catalog-open')
const labels = []
for (let i = 0; i < await cards.count(); i++) labels.push(await cards.nth(i).getAttribute('aria-label'))
const idx = labels.findIndex(t => t.includes('西蒙斯'))
if (idx >= 0) await cards.nth(idx).click()
await page.waitForTimeout(2500)
const body = await page.locator('body').innerText()
const err = body.split('\n').filter(l => l.includes('详情资料加载失败') || l.includes('mediaType'))
const localHint = body.includes('没有 TMDB 资料')
const detailOpen = await page.locator('.detail-sheet, .dt-panel, .detail-panel').count().catch(() => 0)
await page.screenshot({ path: 'shots/admin-1339/media-type-guard.png' })
console.log(JSON.stringify({ labels, clicked: idx >= 0, filmReqs, err, localHint, detailOpen }))
await browser.close()
