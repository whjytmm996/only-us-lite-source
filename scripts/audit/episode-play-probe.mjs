/**
 * 真实选集播放探针：首页 → 有片源的电影 → 详情 → 点「选集」里的线路 → 采样视频是否真的在走。
 * 同时记录 /api/hls、/api/room 的状态码与页面异常。
 *
 * 用法：E2E_BASE=https://only-us-lite.pages.dev node scripts/audit/episode-play-probe.mjs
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
const ctx = await br.newContext({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true })
const page = await ctx.newPage()

const net = []
const errs = []
page.on('response', r => {
  const u = new URL(r.url())
  if (u.pathname.startsWith('/api/')) net.push(`${r.status()} ${u.pathname}`)
})
page.on('pageerror', e => errs.push(String(e?.message ?? e).slice(0, 160)))

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
await page.waitForSelector('.catalog-card', { timeout: 25000 }).catch(() => {})

const card = page.locator('.catalog-card.has-source').first()
const has = await card.count()
const target = has ? card : page.locator('.catalog-card').first()
console.log('用卡：', (await target.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 40), '· has-source:', !!has)
await target.locator('button').first().click({ force: true, timeout: 8000 }).catch(() => {})
await sleep(2500)

// 详情里找「选集」线路
const chips = page.locator('.catalog-source-row, .catalog-source-list > *, .catalog-source-chip')
const chipCount = await chips.count()
console.log('选集行数：', chipCount)
for (let i = 0; i < Math.min(chipCount, 3); i++) {
  console.log(`  行${i}:`, (await chips.nth(i).innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 60))
}

// 点第一条线路的播放按钮（.catalog-play），没有再点整行
const firstPlay = page.locator('.catalog-play').first()
let clicked = 'none'
if (await firstPlay.count()) {
  await firstPlay.click({ force: true, timeout: 6000 }).then(() => { clicked = '.catalog-play' }).catch(() => {})
}
if (clicked === 'none' && chipCount) {
  await chips.first().click({ force: true, timeout: 6000 }).then(() => { clicked = 'row' }).catch(() => {})
}
console.log('点击：', clicked)

await sleep(4000)
await page.locator('.solo-wait-dismiss').first().click({ timeout: 2000 }).catch(() => {})

const vinfo = () => page.evaluate(() => {
  const v = document.querySelector('video')
  if (!v) return null
  return {
    t: Math.round(v.currentTime * 100) / 100,
    paused: v.paused,
    rs: v.readyState,
    dur: Number.isFinite(v.duration) ? Math.round(v.duration) : null,
    err: v.error ? `${v.error.code}` : null,
    src: (v.currentSrc || '').slice(0, 60),
  }
})
console.log('点击前：', JSON.stringify(await vinfo()))

await page.locator('.player-center-play[aria-label="播放"]').first().click({ force: true, timeout: 4000 }).catch(() => {})
await page.locator('.player-controls button[aria-label="播放"]').first().click({ force: true, timeout: 2000 }).catch(() => {})

const samples = []
for (let i = 0; i < 20; i++) {
  await sleep(500)
  samples.push(await vinfo())
}
console.log('采样：', samples.map(s => (s ? `${s.paused ? 'P' : '>'}${s.t}/rs${s.rs}${s.err ? '/e' + s.err : ''}` : 'null')).join(' '))
console.log('网络状态汇总：', Object.entries(net.reduce((a, s) => { a[s] = (a[s] ?? 0) + 1; return a }, {})).map(([k, v]) => `${k}×${v}`).join(' | '))
console.log('hls：', net.filter(s => s.includes('/hls')).slice(0, 8).join(' ') || 'none')
console.log('pageerrors：', errs.slice(0, 3).join(' | ') || 'none')
await page.screenshot({ path: 'shots/probe/episode-play.png' }).catch(() => {})
await br.close()
