/**
 * 桌面端点播放没反应的定位探针：
 * 1) 看播放器控件在 1440x900 下到底存不存在、可不可见、标签是什么
 * 2) 直接 video.play() 看能不能起播（区分「UI 点不到」和「起播后被暂停」）
 * 3) 监听 pause 事件抓调用栈，看是谁停的
 *
 * 用法：E2E_BASE=https://only-us-lite.pages.dev node scripts/audit/desktop-pause-trace.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.E2E_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const VIDEO = process.env.E2E_VIDEO ?? 'https://media.w3.org/2010/05/sintel/trailer.mp4'
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}

const code = randCode()
const seedId = `trace-seed-${Date.now().toString(36)}`
const state = {
  url: VIDEO, filmId: 'probe', sourceId: 'probe', event: 'load', time: 0,
  paused: true, playbackRate: 1, by: seedId, clock: 500, seq: 1, ts: Date.now(),
}
const post = (body) => fetch(`${BASE}/api/room/${code}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})
await post({ clientId: seedId, create: true, state, presence: { ready: false, buffering: false } })
await post({ clientId: seedId, leave: true, final: false })

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})
const ctx = await br.newContext({ viewport: { width: 1440, height: 900 } })
const page = await ctx.newPage()
const errs = []
page.on('pageerror', e => errs.push(String(e?.message ?? e).slice(0, 160)))

await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
await sleep(5000)

const dom = await page.evaluate(() => {
  const vis = el => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y), display: cs.display, opacity: cs.opacity, visibility: cs.visibility }
  }
  const center = document.querySelector('.player-center-play')
  const controls = document.querySelector('.player-controls')
  const buttons = [...document.querySelectorAll('.player-controls button, .player button')].slice(0, 12).map(b => ({
    label: b.getAttribute('aria-label'), text: (b.textContent ?? '').trim().slice(0, 8), box: vis(b),
  }))
  const v = document.querySelector('video')
  return {
    centerButton: center ? { label: center.getAttribute('aria-label'), box: vis(center) } : null,
    controls: controls ? vis(controls) : null,
    buttons,
    video: v ? { box: vis(v), paused: v.paused, rs: v.readyState, dur: Math.round(v.duration || 0) } : null,
  }
})
console.log('DOM:', JSON.stringify(dom, null, 1))

// 装上 pause 监听（抓调用栈）
await page.evaluate(() => {
  const v = document.querySelector('video')
  window.__pauses = []
  if (v) {
    v.addEventListener('pause', () => {
      window.__pauses.push({ t: Math.round(v.currentTime * 100) / 100, stack: (new Error().stack || '').split('\n').slice(1, 5).join(' <- ') })
    })
  }
  window.__plays = []
  if (v) v.addEventListener('play', () => window.__plays.push(Math.round(v.currentTime * 100) / 100))
})

// 1) 直接 play()，看能不能起播
const direct = await page.evaluate(async () => {
  const v = document.querySelector('video')
  if (!v) return 'no-video'
  try { await v.play(); return 'play-ok' } catch (e) { return 'play-reject: ' + String(e?.name ?? e) }
})
await sleep(1500)
const afterDirect = await page.evaluate(() => {
  const v = document.querySelector('video')
  return { paused: v.paused, t: Math.round(v.currentTime * 100) / 100, pauses: window.__pauses, plays: window.__plays }
})
console.log('直接 play():', direct, '→', JSON.stringify(afterDirect))

// 2) 真实点击中心键
await page.locator('.solo-wait-dismiss').first().click({ timeout: 2000 }).catch(() => {})
const centerCount = await page.locator('.player-center-play').count()
console.log('center 按钮数：', centerCount)
if (centerCount) {
  const box = await page.locator('.player-center-play').first().boundingBox()
  console.log('center box:', JSON.stringify(box))
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
}
await sleep(2000)
const afterClick = await page.evaluate(() => {
  const v = document.querySelector('video')
  return { paused: v.paused, t: Math.round(v.currentTime * 100) / 100, pauses: window.__pauses, plays: window.__plays }
})
console.log('点中心键后：', JSON.stringify(afterClick))
await page.screenshot({ path: 'shots/probe/desktop-pause-trace.png' }).catch(() => {})
console.log('pageerrors:', errs.slice(0, 3).join(' | ') || 'none')
await br.close()
