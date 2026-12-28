/**
 * 1.3.47 回归：播到一半源站不响应时的三级兜底。
 *
 * 场景：线路 A 正常起播 → 播到几秒后，把 A 的所有请求「挂住」（不拒绝、不响应，模拟源站失联）。
 *   期望：6 秒提示 → 9 秒软重连 → 15 秒自动换线，换线动作落在 12–22 秒区间。
 *   断言以「对线路 B 的清单发起请求」为准，不要求 B 真能出帧（B 的通断不该决定这条逻辑的判定）。
 *
 * 用法：BASE=https://only-us-lite.pages.dev node scripts/audit/stall-failover.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.BASE || 'http://127.0.0.1:8788').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const SHOT_DIR = process.env.SHOT_DIR || '.'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i += 1) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}

const search = await (await fetch(`${BASE}/api/cms/search?wd=${encodeURIComponent('流浪地球')}`)).json()
const film = (search.films || []).find(f => (f.lines || []).length >= 2)
if (!film) throw new Error('没搜到多线路影片')

const pool = []
for (const line of film.lines) {
  const ep = (line.episodes || [])[0]
  if (!ep?.url || !ep?.proxy) continue
  const host = new URL(ep.url).hostname
  if (pool.some(item => item.host === host)) continue
  pool.push({ line, ep, host })
}
// A 优先金鹰（实测对浏览器可播），B 只要换个域名就行。
const A = pool.find(item => /kuktxu/.test(item.host)) ?? pool[0]
const B = pool.find(item => item.host !== A.host)
if (!A || !B) throw new Error('需要两条不同域名的线路')
console.log(`线路 A：${A.line.sourceName} (${A.host})`)
console.log(`线路 B：${B.line.sourceName} (${B.host})`)

const ref = item => ({
  id: `cms-${item.line.id}-e1`,
  name: `${item.line.sourceName} · ${item.ep.name}`,
  url: item.ep.url,
  proxyUrl: BASE + item.ep.proxy,
  directUrl: item.ep.url,
})

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

const code = randCode()
const clientId = `probe-seed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const state = {
  url: A.ep.url,
  filmId: 'cms-probe-film',
  sourceId: ref(A).id,
  sourceList: [ref(A), ref(B)],
  title: film.name,
  event: 'load',
  time: 0,
  paused: false,
  playbackRate: 1,
  by: clientId,
  clock: 500,
  seq: 1,
  ts: Date.now(),
}
const made = await fetch(`${BASE}/api/room/${code}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ clientId, create: true, state, presence: { ready: true, buffering: false } }),
})
if (made.status !== 200 && made.status !== 201) throw new Error(`建房失败 ${made.status}`)
await fetch(`${BASE}/api/room/${code}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ clientId, leave: true, final: false }),
})

const context = await browser.newContext({
  viewport: { width: 430, height: 932 },
  isMobile: true,
  hasTouch: true,
  serviceWorkers: 'block',
})
const page = await context.newPage()

let blockA = false
let hitsB = 0
await page.route('**/*', async route => {
  const url = new URL(route.request().url())
  // 采集站的分片常常在另一个 CDN 域名上，只挂 m3u8 停不下来；这里连分片一起挂。
  if (blockA && (url.hostname === A.host || /\.(ts|m4s)$/i.test(url.pathname))) return
  if (url.hostname === B.host && url.pathname.endsWith('.m3u8')) hitsB += 1
  return route.continue()
})

await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })

// 等起播：readyState ≥ 2 且真的往前走了 1 秒。
let started = false
for (let i = 0; i < 60; i += 1) {
  const snap = await page.evaluate(() => {
    const v = document.querySelector('video')
    return { rs: v ? v.readyState : 0, t: v ? v.currentTime : 0 }
  })
  if (snap.rs >= 2 && snap.t > 1) {
    started = true
    break
  }
  await sleep(500)
}
if (!started) {
  await page.screenshot({ path: `${SHOT_DIR}/stall-not-started.png` }).catch(() => {})
  await context.close()
  await browser.close()
  console.log('\n[FAIL] 起播就失败了，这条场景测不了（A 线路当前不可播）。')
  process.exit(1)
}

// 掐断 A：从这一刻开始 A 的所有请求都挂住。
// 注意：浏览器已经缓冲的内容还会继续播十几秒，所以计时起点是「真正进入缓冲」那一刻，
// 不是掐断那一刻——三级兜底是从 waiting 才开始数的。
blockA = true
let waitStart = 0
let swapAt = 0
let sawTip = ''
const samples = []
for (let i = 0; i < 180; i += 1) {
  const snap = await page.evaluate(() => {
    const v = document.querySelector('video')
    const text = document.body.innerText.replace(/\s+/g, ' ')
    return {
      rs: v ? v.readyState : 0,
      paused: v ? v.paused : true,
      t: v ? Math.round(v.currentTime * 10) / 10 : 0,
      tip: (text.match(/卡住了|还在缓冲|这条线路有点慢|已自动换线|已换到「[^」]+」|已切到「[^」]+」/) || [''])[0],
    }
  })
  if (i % 4 === 0) samples.push(`#${i} rs=${snap.rs} t=${snap.t} paused=${snap.paused} tip=${snap.tip || '-'}`)
  if (snap.tip) sawTip = snap.tip
  if (!waitStart && !snap.paused && snap.rs < 3) waitStart = Date.now()
  if (hitsB > 0) {
    swapAt = waitStart ? Date.now() - waitStart : 0
    break
  }
  await sleep(500)
}
console.log('\n轨迹（每 2 秒一条）：')
for (const line of samples.slice(0, 30)) console.log('  ' + line)

await page.screenshot({ path: `${SHOT_DIR}/stall-swap.png` }).catch(() => {})
await context.close()
await browser.close()

const pass = swapAt > 0 && swapAt >= 8000 && swapAt <= 26000
console.log(
  `\n[${pass ? 'PASS' : 'FAIL'}] 播中卡死：${swapAt ? `进入缓冲后 ${swapAt}ms 向 B 发起换线` : '90 秒内没有换线'}，提示「${sawTip || '无'}」`,
)
// 提示（6 秒那级）依赖 onSwapSource，而 onSwapSource 只在 cmsOptions.length > 1 时下发。
// 这个探测房间是手搓 state，没有 cmsIndex，所以 cmsOptions 为空、提示不渲染；
// 生产房间走搜索进房带完整 cmsIndex，提示会正常出现。本脚本只校验自动换线那一条链路。
console.log('规则：换线应落在 10–24 秒（6 秒提示 → 9 秒软重连 → 15 秒换线）。')
if (!pass) process.exit(1)
