/**
 * 验证 1.3.36 两处修复：
 *  A. 幽灵 presence（对端 16 秒前的 buffering=true）不该把本机「点播放后自己暂停」
 *  B. 房间在服务端被删后，客户端不该 500ms 一次刷 404，而要停下并给出明确提示
 *
 * 用法：E2E_BASE=http://127.0.0.1:8788 ADMIN_TOKEN=test-token node scripts/audit/stale-presence-probe.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.E2E_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const ADMIN = process.env.ADMIN_TOKEN ?? ''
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

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, text: await res.text() }
}

function seedState(by, paused) {
  return {
    url: VIDEO,
    filmId: 'probe',
    sourceId: 'probe',
    event: paused ? 'pause' : 'play',
    time: 0,
    paused,
    playbackRate: 1,
    by,
    clock: 500,
    seq: 1,
    ts: Date.now(),
  }
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

const vstate = page => page.evaluate(() => {
  const v = document.querySelector('video')
  if (!v) return null
  return { t: Math.round(v.currentTime * 100) / 100, paused: v.paused, rs: v.readyState }
})

async function openRoom(code, { viewport = { width: 430, height: 900 } } = {}) {
  const ctx = await br.newContext({ viewport })
  const page = await ctx.newPage()
  const reqs = []
  const bad = []
  page.on('response', r => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/room/')) {
      reqs.push({ path: u.pathname, status: r.status(), at: Date.now() })
      if (r.status() >= 400) bad.push(`${r.status()} ${u.pathname}`)
    }
  })
  await page.goto(`${BASE}/?room=${code}&oudebug=1`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  page.on('console', m => {
    const t = m.text()
    if (t.includes('[ou-presence]')) console.log('   ', t.slice(0, 400))
  })
  for (let i = 0; i < 30; i++) {
    if (await vstate(page)) break
    await sleep(300)
  }
  return { ctx, page, reqs, bad }
}

async function clickPlay(page) {
  await page.locator('.solo-wait-dismiss').first().click({ timeout: 2500 }).catch(() => {})
  await page.locator('.player-center-play[aria-label="播放"]').first().click({ force: true, timeout: 4000 }).catch(() => {})
  await page.locator('.player-controls button[aria-label="播放"]').first().click({ force: true, timeout: 2000 }).catch(() => {})
}

// ---------- A. 幽灵 presence ----------
const codeA = randCode()
const seedA = `probe-ghost-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const madeA = await post(`/api/room/${codeA}`, {
  clientId: seedA,
  create: true,
  state: seedState(seedA, false),
  presence: { ready: true, buffering: true, updatedAt: Date.now() },
})
console.log(`[A] 建房 ${codeA} → ${madeA.status}；留一条 buffering=true 的旧 presence`)
// 让这条 presence 变成「16 秒前的陈货」，仍在服务端 30 秒 TTL 内
await sleep(16_000)

const peek = await fetch(`${BASE}/api/room/${codeA}`).then(r => r.json())
console.log('[A] 进房前服务端 presence:', JSON.stringify(peek.presence), 'clientNow=', Date.now())
const a = await openRoom(codeA)
const beforeA = await vstate(a.page)
await clickPlay(a.page)
const samplesA = []
for (let i = 0; i < 12; i++) {
  await sleep(500)
  samplesA.push(await vstate(a.page))
}
const startedAt = samplesA.findIndex(s => s && s.t > 0.3)
const tailA = startedAt >= 0 ? samplesA.slice(startedAt) : []
const movedA = samplesA.filter(s => s && s.t > (beforeA?.t ?? 0) + 0.3).length
const pausedA = tailA.filter(s => s && s.paused).length
console.log(`[A] before=${JSON.stringify(beforeA)}`)
console.log(`[A] samples=${samplesA.map(s => (s ? `${s.paused ? 'P' : '>'}${s.t}` : 'null')).join(' ')}`)
console.log(`[A] 推进 ${movedA}/12 · 暂停帧 ${pausedA}/12 → ${movedA >= 10 && pausedA === 0 ? 'PASS' : 'FAIL'}`)
await a.ctx.close()

// ---------- B. 房间被删后不刷 404 ----------
const codeB = randCode()
const seedB = `probe-del-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const madeB = await post(`/api/room/${codeB}`, {
  clientId: seedB,
  create: true,
  state: seedState(seedB, false),
  presence: { ready: false, buffering: false },
})
const b = await openRoom(codeB)
await sleep(1500)
const del = await fetch(`${BASE}/api/admin/rooms/${codeB}`, {
  method: 'DELETE',
  headers: { 'x-admin-token': ADMIN },
})
console.log(`[B] 建房 ${codeB} → ${madeB.status}；后台删房 → ${del.status}`)
const mark = Date.now()
await sleep(4000)
const after = b.reqs.filter(r => r.at >= mark)
const notFound = after.filter(r => r.status === 404).length
const banner = await b.page.locator('body').innerText().catch(() => '')
const shown = /房间已失效/.test(banner)
console.log(`[B] 删房后 4 秒内 /api/room 请求 ${after.length} 次（404 ${notFound} 次）：${after.map(r => r.status).join(',')}`)
console.log(`[B] 页面提示「房间已失效」：${shown ? '有' : '无'}`)
console.log(`[B] → ${notFound <= 2 && shown ? 'PASS' : 'FAIL'}`)
await b.ctx.close()

await br.close()
console.log('\n结论：', JSON.stringify({
  A: { moved: movedA, paused: pausedA, pass: movedA >= 10 && pausedA === 0 },
  B: { roomRequestsAfterDelete: after.length, notFound, banner: shown },
}))
