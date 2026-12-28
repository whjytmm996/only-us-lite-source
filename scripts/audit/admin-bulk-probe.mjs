import { chromium } from 'playwright-core'
const BASE = 'http://127.0.0.1:8788'
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH })
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await ctx.newPage()
await page.addInitScript(() => sessionStorage.setItem('only-us-admin-token', 'test-token'))
await page.goto(BASE + '/admin', { waitUntil: 'networkidle' })
await page.waitForSelector('.admin-bulk textarea', { timeout: 15000 })
const rows = await page.locator('.admin-sources li').count()
const offl = await page.locator('.admin-offline-group summary').count()
const sumTxt = offl ? await page.locator('.admin-offline-group summary').innerText() : '(none)'
await page.fill('.admin-bulk textarea', JSON.stringify([{ name: 'UI导入源', api: 'https://ui-import.example.com/api.php/provide/vod/', total: 12, ms: 88 }]))
await page.click('.admin-bulk-foot button')
await page.waitForTimeout(2500)
const notice = await page.locator('.admin-notice').innerText().catch(() => '(none)')
const rows2 = await page.locator('.admin-sources li').count()
await page.screenshot({ path: 'shots/admin-1339/bulk.png', fullPage: false })
console.log(JSON.stringify({ rows, offl, sumTxt, notice, rows2 }))
await browser.close()
