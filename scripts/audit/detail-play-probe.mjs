/**
 * 真实片源播放探针：从首页点进第一部有片源的电影，进房后点播放，看视频到底动没动。
 *
 * 记录：video currentTime/paused/readyState/error、/api/hls 与 /api/room 的状态码、页面异常、控制台。
 * 用法：E2E_BASE=https://only-us-lite.pages.dev node scripts/audit/detail-play-probe.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.E2E_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

const ctx = await br.newContext({
  viewport: { width: 430, height: 932 },
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  isMobile: true,
  hasTouch: true,
})
const page = await ctx.newPage()
const net = []
const errs = []
const logs = []
page.on('response', r => {
  const u = new URL(r.url())
  if (u.pathname.startsWith('/api/')) net.push(`${r.status()} ${u.pathname}`)
})
page.on('pageerror', e => errs.push(String(e?.message ?? e).slice(0, 160)))
page.on('console', m => { if (m.type() === 'error') logs.push(m.text().slice(0, 160)) })

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
await page.waitForSelector('.catalog-card', { timeout: 25000 }).catch(() => {})
const cards = await page.locator('.catalog-card').count()
console.log('首页卡片数：', cards)

// 首选带本地片源的卡（has-source），没有就第一张
let target = page.locator('.catalog-card.has-source').first()
if (await target.count() === 0) target = page.locator('.catalog-card').first()
const title = (await target.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 40)
console.log('点击：', title)
await target.locator('button').first().click({ force: true, timeout: 8000 }).catch(async () => {
  await target.click({ force: true, timeout: 8000 }).catch(() => {})
})
await sleep(3000)

const dt = await page.locator('.dt').count()
const playBtn = page.locator('.dt-play').first()
const playTxt = await playBtn.innerText().catch(() => '(无)')
console.log('详情页：', dt, '· CTA：', playTxt)

await playBtn.click({ force: true, timeout: 8000 }).catch(e => console.log('CTA 点击失败', e.message.slice(0, 60)))
await sleep(4000)

// 单人等待层挡着就关掉
await page.locator('.solo-wait-dismiss').first().click({ timeout: 2500 }).catch(() => {})

const vinfo = () => page.evaluate(() => {
  const v = document.querySelector('video')
  if (!v) return null
  return {
    src: (v.currentSrc || v.src || '').slice(0, 140),
    t: Math.round(v.currentTime * 100) / 100,
    paused: v.paused,
    rs: v.readyState,
    ns: v.networkState,
    dur: Number.isFinite(v.duration) ? Math.round(v.duration) : null,
    err: v.error ? `${v.error.code}:${v.error.message ?? ''}`.slice(0, 100) : null,
  }
})

const before = await vinfo()
console.log('进房后 video：', JSON.stringify(before))

// 点播放（中心键 / 控制条）
await page.locator('.player-center-play[aria-label="播放"]').first().click({ force: true, timeout: 4000 }).catch(() => {})
await page.locator('.player-controls button[aria-label="播放"]').first().click({ force: true, timeout: 2000 }).catch(() => {})

const samples = []
for (let i = 0; i < 16; i++) {
  await sleep(500)
  samples.push(await vinfo())
}
console.log('采样：', samples.map(s => (s ? `${s.paused ? 'P' : '>'}${s.t}/rs${s.rs}` : 'null')).join(' '))
console.log('效果：', JSON.stringify(await vinfo()))
console.log('网络 4xx/5xx：', net.filter(s => !/^2|^3/.test(s)).slice(0, 10).join(' | ') || 'none')
console.log('hls 请求：', net.filter(s => s.includes('/hls')).slice(0, 6).join(' | ') || 'none')
console.log('pageerrors：', errs.slice(0, 3).join(' | ') || 'none')
console.log('console errors：', logs.slice(0, 4).join(' | ') || 'none')

await page.screenshot({ path: 'shots/probe/detail-play.png', fullPage: false }).catch(() => {})
await br.close()
