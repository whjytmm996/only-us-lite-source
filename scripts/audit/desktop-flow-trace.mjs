/**
 * 桌面端真实路径「首页 → 详情 → 一起看 → 点播放」的暂停溯源。
 * 拦截 HTMLMediaElement.play/pause，记录调用栈；同时记录房间 POST 的 event 字段。
 *
 * 用法：E2E_BASE=https://only-us-lite.pages.dev node scripts/audit/desktop-flow-trace.mjs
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
const ctx = await br.newContext({ viewport: { width: 1440, height: 900 } })
const page = await ctx.newPage()

await page.addInitScript(() => {
  window.__media = []
  const wrap = (name) => {
    const original = HTMLMediaElement.prototype[name]
    HTMLMediaElement.prototype[name] = function (...args) {
      window.__media.push({
        fn: name,
        t: Math.round((this.currentTime || 0) * 100) / 100,
        paused: this.paused,
        at: Date.now(),
        stack: (new Error().stack || '').split('\n').slice(2, 5).map(s => s.trim().replace(/^at /, '')).join(' | '),
      })
      return original.apply(this, args)
    }
  }
  wrap('play')
  wrap('pause')
})

const roomPosts = []
page.on('request', r => {
  const u = new URL(r.url())
  if (u.pathname.startsWith('/api/room/') && r.method() === 'POST') {
    try { roomPosts.push(JSON.parse(r.postData() || '{}')) } catch { /* ignore */ }
  }
})

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
await page.waitForSelector('.catalog-card', { timeout: 25000 }).catch(() => {})
const target = page.locator('.catalog-card.has-source').first()
if (await target.count() === 0) await page.locator('.catalog-card').first().click({ force: true })
else await target.locator('button').first().click({ force: true }).catch(async () => target.click({ force: true }))
await sleep(3000)
console.log('CTA:', await page.locator('.dt-play').first().innerText().catch(() => '(无)'))
await page.locator('.dt-play').first().click({ force: true, timeout: 8000 }).catch(e => console.log('CTA 失败', e.message.slice(0, 60)))
await sleep(5000)
await page.locator('.solo-wait-dismiss').first().click({ timeout: 2500 }).catch(() => {})

const before = await page.evaluate(() => {
  const v = document.querySelector('video')
  const c = document.querySelector('.player-center-play')
  const r = c?.getBoundingClientRect()
  return {
    video: v ? { paused: v.paused, t: v.currentTime, rs: v.readyState, dur: Math.round(v.duration || 0) } : null,
    center: c ? { label: c.getAttribute('aria-label'), box: { x: r.x, y: r.y, w: r.width, h: r.height } } : null,
  }
})
console.log('点击前:', JSON.stringify(before))

if (before.center) {
  await page.mouse.click(before.center.box.x + before.center.box.w / 2, before.center.box.y + before.center.box.h / 2)
} else {
  await page.locator('.player-controls button').first().click({ force: true }).catch(() => {})
}

const samples = []
for (let i = 0; i < 12; i++) {
  await sleep(500)
  samples.push(await page.evaluate(() => {
    const v = document.querySelector('video')
    return v ? `${v.paused ? 'P' : '>'}${Math.round(v.currentTime * 100) / 100}/rs${v.readyState}` : 'null'
  }))
}
console.log('采样:', samples.join(' '))
const media = await page.evaluate(() => window.__media)
console.log('media 调用:')
for (const m of media) console.log('  ', m.fn, '@', m.t, 'paused=', m.paused, '←', m.stack)
console.log('房间 POST:', roomPosts.filter(p => p.state).map(p => `${p.state.event}/${p.state.paused ? 'P' : '>'}@${p.state.time}`).slice(-8).join(' | ') || 'none')
await page.screenshot({ path: 'shots/probe/desktop-flow-trace.png' }).catch(() => {})
await br.close()
