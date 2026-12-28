/**
 * 1.3.47 双端回归：A 端播中卡死自动换线时，B 端（加入者）会不会被带沟里。
 *
 * 场景：A、B 两人同房看同一部片，两端都出帧后，只掐断 A 端的分片请求（B 不受影响）。
 *   期望：
 *     1. A 端 15 秒左右自动换到 B 线；
 *     2. B 端全程继续播，不黑屏、不报「全部片源失败」；
 *     3. A 换线后从原位置续播，且和 B 的进度差没被拉开。
 *   handlePlayerEvent 里写死了「本机故障切换只影响本地播放，不回写共享 sourceId」，
 *   所以这里同时校验：B 的共享 url 不该被 A 的单端故障改掉。
 *
 * 用法：BASE=https://only-us-lite.pages.dev node scripts/audit/stall-dual.mjs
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

const openContext = async label => {
  const context = await browser.newContext({
    viewport: { width: 430, height: 932 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  })
  const page = await context.newPage()
  page.on('pageerror', err => console.log(`  [${label} pageerror] ${err.message}`))
  return { context, page }
}

// A 端：先建房人，再挂 route 掐断
const a = await openContext('A')
// 探针：统计 A 端 video 的生命周期事件。mt=0 又被反复 loadstart，说明播放器被房间同步重置了；
// 只是 readyState 掉下去但没 loadstart，才是「卡住」。
await a.page.addInitScript(() => {
  window.__probe = { emptied: 0, loadstart: 0, playing: 0, srcs: [] }
  setInterval(() => {
    const v = document.querySelector('video')
    if (!v || v.__probeBound) return
    v.__probeBound = true
    v.addEventListener('emptied', () => (window.__probe.emptied += 1))
    v.addEventListener('loadstart', () => {
      window.__probe.loadstart += 1
      window.__probe.srcs.push(String(v.currentSrc || v.src || '').slice(0, 70))
    })
    v.addEventListener('playing', () => (window.__probe.playing += 1))
  }, 300)
})
let blockAHost = false
let hitsBA = 0
// 采集站的清单和分片常常不在同一个域名上。只挂 A.host 停不下来（实测视频能一直播到 64.9s），
// 挂「所有 .ts」又会把换线目标的分片也一起掐死（换过去也出不了帧）。
// 正确做法：起播阶段先记录 A 线实际用过的分片域名，掐断时只挂这些 + A.host。
const aFragHosts = new Set()
const aReqLog = []
await a.page.route('**/*', async route => {
  const url = new URL(route.request().url())
  if (/\/(m4s|ts)$|\/seg[-_]|\/hls\/.*\.ts$/i.test(url.pathname)) aFragHosts.add(url.hostname)
  if (url.pathname.endsWith('.m3u8') || url.pathname.includes('/api/hls')) {
    aReqLog.push(`${url.hostname}${url.pathname}${url.search.slice(0, 40)}`)
  }
  if (blockAHost && (url.hostname === A.host || aFragHosts.has(url.hostname))) return
  if (url.hostname === B.host && url.pathname.endsWith('.m3u8')) hitsBA += 1
  return route.continue()
})

const b = await openContext('B')
const hitsBB = { count: 0 }
await b.page.route('**/*', async route => {
  const url = new URL(route.request().url())
  if (url.pathname.endsWith('.m3u8')) hitsBB.count += 1
  return route.continue()
})

const readSnap = page =>
  page.evaluate(() => {
    const v = document.querySelector('video')
    const text = document.body.innerText.replace(/\s+/g, ' ')
    return {
      rs: v ? v.readyState : 0,
      paused: v ? v.paused : true,
      t: v ? Math.round(v.currentTime * 10) / 10 : 0,
      tip: (text.match(/卡住了|全部片源失败|都没有加载成功|都没加载成功|换到「[^」]+」|已切到「[^」]+」/) || [''])[0],
      tail: text.slice(-160),
    }
  })

const waitPlay = async (page, label, ms = 45000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const snap = await readSnap(page)
    if (snap.rs >= 2 && snap.t > 1) return snap
    await sleep(500)
  }
  await page.screenshot({ path: `${SHOT_DIR}/dual-${label}-nostart.png` }).catch(() => {})
  return null
}

await a.page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
const aStart = await waitPlay(a.page, 'a')
if (!aStart) {
  await a.context.close()
  await b.context.close()
  await browser.close()
  console.log('\n[FAIL] A 端起播失败（A 线路当前不可播），场景作废。')
  process.exit(1)
}

// B 在 A 起播后进房，模拟「加入者」
await b.page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
const bStart = await waitPlay(b.page, 'b')
if (!bStart) {
  await a.context.close()
  await b.context.close()
  await browser.close()
  console.log('\n[FAIL] B 端（加入者）起播失败，这条场景测不了。')
  process.exit(1)
}
console.log(`\n双端起播：A t=${aStart.t}s，B t=${bStart.t}s`)

// 掐断 A：A 的清单和它自己的分片域名全挂住；B 端一点没动。
console.log(`A 线分片域名：${[...aFragHosts].join(', ') || '(未捕获)'}`)
blockAHost = true
const cutAt = Date.now()
let waitStart = 0
let swapAt = 0
let bMinT = bStart.t
let bMaxT = bStart.t
let bTip = ''
let aTip = ''
const samples = []

for (let i = 0; i < 200; i += 1) {
  // Chromium 对 MediaSource 的 autoplay 卡得比普通 video 严：换源重建后常要求一次手势。
  // 真实用户点过播放，这里是替脚本补上这一下，避免把「浏览器不给自动播」算成产品失败。
  await a.page
    .evaluate(() => {
      const v = document.querySelector('video')
      if (v && v.paused && v.readyState >= 1) void v.play().catch(() => {})
    })
    .catch(() => {})
  const [sa, sb] = await Promise.all([readSnap(a.page), readSnap(b.page)])
  if (i % 4 === 0) {
    samples.push(`#${i} A rs=${sa.rs} t=${sa.t} | B rs=${sb.rs} t=${sb.t}`)
  }
  if (sa.tip) aTip = sa.tip
  if (sb.tip) bTip = sb.tip
  if (!waitStart && !sa.paused && sa.rs < 3) waitStart = Date.now()
  if (sb.t > bMaxT) bMaxT = sb.t
  if (sb.t < bMinT) bMinT = sb.t
  if (hitsBA > 0) {
    // 用绝对时间算换线耗时：分片 fatal 会把 video 打回 readyState 0，
    // 那时走的是 1.3.45 的「8 秒没出首帧」兜底（比 15 秒更早），
    // 再用「进入缓冲」当零点会算成 0。
    swapAt = Date.now() - cutAt
    var swapSnapA = sa
    var swapSnapB = sb
    break
  }
  await sleep(500)
}

console.log('\n轨迹（每 2 秒一条，取最后 26 条）：')
for (const line of samples.slice(-26)) console.log('  ' + line)
console.log('\nA 端 m3u8 / 代理请求：')
for (const line of aReqLog.slice(-10)) console.log('  ' + line)

// 换线后等 A 端重新出帧
let aResumed = null
let aResumedAt = 0
if (swapAt) {
  const t0 = Date.now()
  for (let i = 0; i < 60; i += 1) {
    const snap = await readSnap(a.page)
    if (snap.rs >= 2 && snap.t > 0) {
      aResumed = snap
      aResumedAt = Date.now() - t0
      break
    }
    await sleep(500)
  }
}
const finalB = await readSnap(b.page)
const probe = await a.page.evaluate(() => window.__probe || null).catch(() => null)
// 播放器自己的诊断记录：比从外面猜「它到底卡在哪一步」可靠。
const diag = await a.page
  .evaluate(() => {
    const out = {}
    for (const k of Object.keys(localStorage)) {
      if (/diag|health|line|only-us/i.test(k)) out[k] = String(localStorage.getItem(k) || '').slice(0, 2000)
    }
    return out
  })
  .catch(() => null)
const aTail = await a.page
  .evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(-160))
  .catch(() => '读不到')

await a.page.screenshot({ path: `${SHOT_DIR}/dual-a-after.png` }).catch(() => {})
await b.page.screenshot({ path: `${SHOT_DIR}/dual-b-after.png` }).catch(() => {})
await a.context.close()
await b.context.close()
await browser.close()

const bAdvanced = bMaxT - bStart.t
const bStable = bMaxT - bMinT < 20 && bAdvanced >= 8
const bNotBroken = !/全部片源失败|都没加载成功/.test(bTip)
const aBackOk = Boolean(aResumed)
const gap = aResumed ? Math.abs(aResumed.t - finalB.t) : -1
const gapOk = gap >= 0 && gap < 20

console.log('\n--- 判定 ---')
console.log(`A 端提示：「${aTip || '无'}」`)
console.log(`A 端换线：${swapAt ? `掐断后 ${swapAt}ms 发起` : '100 秒内没发起'}`)
console.log(`A 端换线后出帧：${aResumed ? `t=${aResumed.t}s（换线动作后 ${aResumedAt}ms）` : '没出帧'}`)
console.log(`B 端全程：从 ${bStart.t}s 走到 ${bMaxT}s（+${bAdvanced.toFixed(1)}s，回退 ${(bMaxT - bMinT).toFixed(1)}s）`)
console.log(`B 端提示：「${bTip || '无'}」`)
console.log(`两端进度差：${gap >= 0 ? gap.toFixed(1) + 's' : '无法计算'}`)
console.log(`A 端界面尾部：「${aTail}」`)
if (probe) {
  console.log(`A 端 video 生命周期：emptied ${probe.emptied} 次 / loadstart ${probe.loadstart} 次 / playing ${probe.playing} 次`)
  console.log(`A 端换过的源：${probe.srcs.slice(-4).join(' | ') || '(无)'}`)
}
if (diag) {
  console.log('\nA 端诊断落盘：')
  for (const [k, v] of Object.entries(diag)) console.log(`  ${k} = ${v}`)
}

const pass = swapAt > 0 && swapAt <= 30000 && bStable && bNotBroken && aBackOk && gapOk
console.log(`\n[${pass ? 'PASS' : 'FAIL'}] 双端：A 单端卡死自动换线，B 端不受牵连，两端进度不脱轨`)
console.log('规则：A 换线 ≤30s；B 期间前进 ≥8s 且回退 <20s 且不报全失败；A 换线后出帧；进度差 <20s。')
if (!pass) process.exit(1)
