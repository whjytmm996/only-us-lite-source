/**
 * 同步平滑度测量（抖动 / 追帧次数）
 *
 * 用法：node scripts/audit/sync-jitter.mjs --base https://xxx [--secs 30]
 *
 * 做法：种一个房间，两端进房、A 起播，然后每 250ms 采两端 currentTime，
 * 统计「画面被 seek 的次数」（视频时间轴相对墙钟的跳变）、两端进度差分布、
 * 以及进度差正负翻转次数（来回拉扯）。
 *
 * 退出码：0 跑完即成功（这是测量脚本，不是断言脚本）
 */
import { chromium } from 'playwright-core'

const argv = process.argv.slice(2)
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }
const BASE = (process.env.E2E_BASE ?? argOf('--base', 'https://only-us-lite.pages.dev')).replace(/\/$/, '')
const VIDEO = process.env.E2E_VIDEO ?? 'https://media.w3.org/2010/05/sintel/trailer.mp4'
const SECS = Number(argOf('--secs', '30'))
// 给 B 端加单向延迟+限速，模拟两台手机不同网络（默认关闭）
const LAG = Number(argOf('--lag', '0'))
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function post(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  return r.status
}
async function get(path) {
  const r = await fetch(BASE + path, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
  return JSON.parse(await r.text())
}
const randCode = () => {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i++) s += c[Math.floor(Math.random() * c.length)]
  return s
}

const code = randCode()
const seedId = `jit-seed-${Date.now().toString(36)}`
await post(`/api/room/${code}`, {
  clientId: seedId,
  create: true,
  presence: { ready: false, buffering: false },
  state: { url: VIDEO, filmId: 'jit', sourceId: 'jit', event: 'load', time: 0, paused: true, playbackRate: 1, by: seedId, clock: 500, seq: 1, ts: Date.now() },
})
await post(`/api/room/${code}`, { clientId: seedId, leave: true, final: false })
for (let i = 0; i < 8; i++) {
  const s = await get(`/api/room/${code}?since=0`)
  if (s?.state?.url === VIDEO) break
  await sleep(600)
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})
const mk = async () => {
  const c = await br.newContext({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' })
  return { c, p: await c.newPage() }
}
const A = await mk()
const B = await mk()
const vs = page => page.evaluate(() => {
  const v = document.querySelector('video')
  return v ? { t: v.currentTime, paused: v.paused, rs: v.readyState } : null
})

await A.p.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
await sleep(6000)
await A.p.locator('.solo-wait-dismiss').first().click({ timeout: 3000 }).catch(() => {})
await A.p.locator('.player-controls button[aria-label="播放"], .player-center-play').first().click({ force: true }).catch(() => {})
await sleep(3500)
await B.p.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
await sleep(6000)
if (LAG > 0) {
  const cdp = await B.c.newCDPSession(B.p)
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: LAG, downloadThroughput: 2_000_000, uploadThroughput: 800_000,
  })
  console.log(`B 端已注入 ${LAG}ms RTT / 2Mbps`)
}

console.log(`房间 ${code} · 采样 ${SECS}s · base ${BASE}`)
const samples = []
const t0 = Date.now()
let prev = null
while (Date.now() - t0 < SECS * 1000) {
  const wall = (Date.now() - t0) / 1000
  const [a, b] = await Promise.all([vs(A.p), vs(B.p)])
  if (a && b) {
    samples.push({ wall, at: a.t, bt: b.t, ap: a.paused, bp: b.paused, ars: a.rs, brs: b.rs })
    if (prev) {
      const dt = wall - prev.wall
      const da = a.t - prev.at
      const db = b.t - prev.bt
      const jumpA = da - dt
      const jumpB = db - dt
      if (Math.abs(jumpA) > 0.15) console.log(`  t=${wall.toFixed(2)} A seek ${jumpA > 0 ? '+' : ''}${jumpA.toFixed(2)}s → ${a.t.toFixed(2)}`)
      if (Math.abs(jumpB) > 0.15) console.log(`  t=${wall.toFixed(2)} B seek ${jumpB > 0 ? '+' : ''}${jumpB.toFixed(2)}s → ${b.t.toFixed(2)}`)
    }
    prev = { wall, at: a.t, bt: b.t }
  }
  await sleep(250)
}
await br.close()

const jumps = (key) => {
  let n = 0
  let back = 0
  for (let i = 1; i < samples.length; i++) {
    const dt = samples[i].wall - samples[i - 1].wall
    const d = samples[i][key] - samples[i - 1][key]
    if (d - dt > 0.15) { n++; }
    if (d - dt < -0.15) { back++; }
  }
  return { jumps: n, back }
}
const drifts = samples.map(s => s.at - s.bt)
const abs = drifts.map(Math.abs).sort((x, y) => x - y)
const p = q => abs.length ? abs[Math.min(abs.length - 1, Math.floor(abs.length * q))] : 0
let flips = 0
for (let i = 1; i < drifts.length; i++) if (drifts[i] * drifts[i - 1] < 0 && Math.abs(drifts[i]) > 0.05) flips++

const ja = jumps('at'), jb = jumps('bt')
const span = samples.length ? samples[samples.length - 1].wall : 0
console.log(`\n采样 ${samples.length} 帧 / ${span.toFixed(1)}s`)
console.log(`A 进度跳变 ${ja.jumps} 次（其中回跳 ${ja.back}） → ${(ja.jumps / span * 60).toFixed(1)} 次/分钟`)
console.log(`B 进度跳变 ${jb.jumps} 次（其中回跳 ${jb.back}） → ${(jb.jumps / span * 60).toFixed(1)} 次/分钟`)
console.log(`两端进度差 abs: p50 ${p(0.5).toFixed(2)}s · p95 ${p(0.95).toFixed(2)}s · max ${(abs.at(-1) ?? 0).toFixed(2)}s · 方向翻转 ${flips} 次`)
if (!samples.length) process.exitCode = 2
