import { chromium } from 'playwright-core'
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH })
const page = await browser.newPage({ viewport: { width: 430, height: 932 } })
const net = []
page.on('response', async res => { const u = res.url(); if (u.includes('/api/catalog/')) net.push(res.status() + ' ' + u.replace('https://only-us-lite.pages.dev','')) })
page.on('request', req => { const u = req.url(); if (u.includes('/api/catalog/film')) net.push('REQ ' + u.replace('https://only-us-lite.pages.dev','')) })
await page.goto('https://only-us-lite.pages.dev/', { waitUntil: 'domcontentloaded' })
const input = page.locator('.discover-form input')
await input.fill('jk'); await input.press('Enter')
await page.waitForTimeout(4500)
const cards = page.locator('.catalog-card .catalog-open')
const n = await cards.count()
const titles = []
for (let i = 0; i < Math.min(n, 6); i++) titles.push((await cards.nth(i).getAttribute('aria-label')) || '')
const idx = titles.findIndex(t => t.includes('JK与六法全书'))
let clicked = null
if (idx >= 0) { clicked = titles[idx]; await cards.nth(idx).click() }
await page.waitForTimeout(5000)
const body = await page.locator('body').innerText()
const hit = body.split('\n').filter(l => l.includes('详情资料加载失败') || l.includes('mediaType')).slice(0, 3)
await page.screenshot({ path: 'shots/admin-1339/jk-detail2.png' })
console.log(JSON.stringify({ n, titles, clicked, net: net.slice(-6), hit }))
await browser.close()




