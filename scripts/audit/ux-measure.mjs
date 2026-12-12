/**
 * UX 实测探针：把评审文档里的结论逐条量一遍，别信文档信浏览器。
 *
 * 用法：node scripts/audit/ux-measure.mjs --base https://only-us-lite.pages.dev --out shots/ux
 */
import { chromium } from 'playwright-core'
import { mkdirSync } from 'node:fs'

const argv = process.argv.slice(2)
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }
const BASE = (process.env.E2E_BASE ?? argOf('--base', 'https://only-us-lite.pages.dev')).replace(/\/$/, '')
const OUT = argOf('--out', 'shots/ux')
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/local/bin/chromium')
const sleep = ms => new Promise(r => setTimeout(r, ms))
mkdirSync(OUT, { recursive: true })

const br = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] })
const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' })
const p = await ctx.newPage()
const errs = []
p.on('pageerror', e => errs.push(String(e)))
const evalSafe = async (fn) => {
  for (let i = 0; i < 3; i++) {
    try { return await p.evaluate(fn) } catch (e) { if (i === 2) throw e; await sleep(1200) }
  }
}

await p.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {})
await p.waitForSelector('.catalog-card, .hero, .home-hero', { timeout: 30000 }).catch(() => {})
await sleep(2500)

// —— 首页：引导条、轮播点、触控尺寸、首屏海报露出
const home = await evalSafe(() => {
  const r = el => { const b = el.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height), x: Math.round(b.x), y: Math.round(b.y) } }
  const cs = el => getComputedStyle(el)
  const guide = document.querySelector('.first-hint')
  const dots = [...document.querySelectorAll('button')].filter(b => r(b).w <= 12 && r(b).h <= 12)
  const small = [...document.querySelectorAll('button,a[role=button],input,[role=button]')]
    .filter(el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && Math.min(b.width, b.height) < 44 })
    .map(el => ({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 40), label: el.getAttribute('aria-label') || (el.textContent || '').trim().slice(0, 12), ...r(el) }))
  const posters = [...document.querySelectorAll('img')].filter(i => /image\.tmdb|poster|media\./.test(i.currentSrc || i.src))
  const imgsOk = posters.filter(i => i.complete && i.naturalWidth > 0).length
  return {
    guide: guide ? { ...r(guide), pe: cs(guide).pointerEvents, z: cs(guide).zIndex } : null,
    dots: dots.map(r),
    smallCount: small.length, small: small.slice(0, 25),
    posterCount: posters.length, imgsOk,
    docH: document.documentElement.scrollHeight,
  }
})
await p.screenshot({ path: `${OUT}/01-home-390.png` })

// 进详情：点第一张海报
const card = p.locator('a[href*="tmdb-movie"], button:has(img)').first()
let detail = null
if (await card.count()) {
  await card.click({ timeout: 5000 }).catch(() => {})
  await sleep(3000)
  detail = await p.evaluate(() => {
    const bar = document.querySelector('.dt-topbar')
    const cs = bar ? getComputedStyle(bar) : null
    const body = document.querySelector('.dt-page')
    return {
      bar: cs ? { bg: cs.backgroundColor, blur: cs.backdropFilter || cs.webkitBackdropFilter, h: Math.round(bar.getBoundingClientRect().height) } : null,
      pageBg: body ? getComputedStyle(body).backgroundColor : null,
    }
  })
  await p.screenshot({ path: `${OUT}/02-detail-top.png` })
  await p.evaluate(() => { const el = document.querySelector('.dt-page'); if (el) el.scrollTop = 600 })
  await sleep(700)
  await p.screenshot({ path: `${OUT}/03-detail-scrolled.png` })
  detail.scrolled = true
}

console.log(JSON.stringify({ base: BASE, home, detail, errs }, null, 2))
await br.close()
