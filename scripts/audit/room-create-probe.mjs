/**
 * 建房链路探针：从详情点「一起看」后，抓 POST /api/room/<code> 的请求体与响应，
 * 判断客户端到底有没有发 create:true，以及服务端为什么 404。
 *
 * 用法：node scripts/audit/room-create-probe.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.E2E_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const br = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--mute-audio'] })
const ctx = await br.newContext({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true })
const page = await ctx.newPage()

const calls = []
page.on('request', req => {
  const u = new URL(req.url())
  if (u.pathname.startsWith('/api/room/')) calls.push({ phase: 'req', method: req.method(), path: u.pathname, body: req.postData() ?? '' })
})
page.on('response', async res => {
  const u = new URL(res.url())
  if (u.pathname.startsWith('/api/room/')) {
    let text = ''
    try { text = (await res.text()).slice(0, 200) } catch {}
    calls.push({ phase: 'res', status: res.status(), path: u.pathname, text })
  }
})

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
await page.waitForSelector('.catalog-card', { timeout: 25000 }).catch(() => {})
await page.locator('.catalog-card').first().locator('button').first().click({ force: true, timeout: 8000 }).catch(() => {})
await sleep(2500)
console.log('地址：', page.url())
console.log('CTA：', (await page.locator('.dt-play').first().innerText().catch(() => '?')))

await page.locator('.dt-play').first().click({ force: true, timeout: 8000 }).catch(() => {})
await sleep(6000)

const room404 = calls.filter(c => c.phase === 'res' && c.status === 404).length
const creates = calls.filter(c => c.phase === 'req' && c.body.includes('"create":true')).length
const joinPosts = calls.filter(c => c.phase === 'req' && c.body.includes('clientId')).length
console.log('\nPOST 次数：', joinPosts, '· 带 create:true：', creates, '· 404 响应：', room404)
console.log('前 6 条：')
for (const c of calls.slice(0, 6)) console.log(' ', JSON.stringify(c).slice(0, 220))
console.log('\n页面错误提示：', (await page.locator('.room-error, .notice, [role="alert"]').first().innerText().catch(() => 'none')).slice(0, 100))
console.log('地址（之后）：', page.url())
await page.screenshot({ path: 'shots/probe/room-create.png' }).catch(() => {})
await br.close()
