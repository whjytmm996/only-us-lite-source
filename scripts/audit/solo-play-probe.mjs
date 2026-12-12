/**
 * 单人进房播放探针：复现「点进去不会动 / 点播放自己暂停」。
 *
 * 场景 A：房间遗留状态 paused=true（旧的暂停态）
 * 场景 B：房间遗留状态 paused=false（旧的播放态）
 * 各跑一次：进房 → 等 video ready → 点播放 → 连采 8 秒 paused/currentTime + 记录 4xx/5xx 请求。
 *
 * 用法：E2E_BASE=https://only-us-lite.pages.dev node scripts/audit/solo-play-probe.mjs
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

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, text: await res.text() }
}

async function seedRoom(paused) {
  const code = randCode()
  const seedId = `probe-seed-${Date.now().toString(36)}`
  const state = {
    url: VIDEO,
    filmId: 'probe',
    sourceId: 'probe',
    event: paused ? 'pause' : 'play',
    time: paused ? 12 : 0,
    paused,
    playbackRate: 1,
    by: seedId,
    clock: 500,
    seq: 1,
    ts: Date.now(),
  }
  const made = await post(`/api/room/${code}`, {
    clientId: seedId,
    create: true,
    state,
    presence: { ready: false, buffering: false },
  })
  await post(`/api/room/${code}`, { clientId: seedId, leave: true, final: false })
  return { code, made: made.status, seedId }
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

async function run(label, paused) {
  const seeded = await seedRoom(paused)
  const ctx = await br.newContext({ viewport: { width: 430, height: 900 } })
  const page = await ctx.newPage()
  const bad = []
  const errs = []
  page.on('response', r => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/') && r.status() >= 400) bad.push(`${r.status()} ${u.pathname}${u.search ? '?' + u.search.slice(1, 40) : ''}`)
  })
  page.on('pageerror', e => errs.push(String(e?.message ?? e).slice(0, 120)))

  await page.goto(`${BASE}/?room=${seeded.code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })

  const vstate = () => page.evaluate(() => {
    const v = document.querySelector('video')
    if (!v) return null
    return {
      t: Math.round(v.currentTime * 100) / 100,
      paused: v.paused,
      rs: v.readyState,
      dur: Number.isFinite(v.duration) ? Math.round(v.duration) : null,
      err: v.error ? v.error.code : null,
    }
  })

  // 等 video 出现
  for (let i = 0; i < 30; i++) {
    if (await vstate()) break
    await sleep(300)
  }
  const before = await vstate()

  // 单人等待层先关掉（挡住播放器就用不了）
  await page.locator('.solo-wait-dismiss').first().click({ timeout: 2500 }).catch(() => {})

  // 点播放：中心播放键优先，其次控制条
  await page.locator('.player-center-play[aria-label="播放"]').first().click({ force: true, timeout: 4000 }).catch(() => {})
  await page.locator('.player-controls button[aria-label="播放"]').first().click({ force: true, timeout: 2000 }).catch(() => {})

  const samples = []
  for (let i = 0; i < 16; i++) {
    await sleep(500)
    samples.push(await vstate())
  }

  const moved = samples.filter(s => s && s.t > (before?.t ?? 0) + 0.3).length
  const pausedCount = samples.filter(s => s && s.paused).length
  const applied = await page.evaluate(() => {
    const raw = window.__bgDbg
    return raw ? JSON.stringify(raw).slice(0, 200) : null
  })

  console.log(`\n=== ${label} · 房间 ${seeded.code} · seed paused=${paused} ===`)
  console.log('before:', JSON.stringify(before))
  console.log('samples:', samples.map(s => (s ? `${s.paused ? 'P' : '>' }${s.t}` : 'null')).join(' '))
  console.log(`推进帧数 ${moved}/16 · 暂停帧数 ${pausedCount}/16`)
  console.log('4xx/5xx:', bad.length ? bad.slice(0, 8).join(' | ') : 'none')
  console.log('pageerrors:', errs.length ? errs.slice(0, 3).join(' | ') : 'none')
  if (applied) console.log('bgDbg:', applied)

  await ctx.close()
  return { moved, pausedCount, bad, samples }
}

const a = await run('A 遗留暂停态', true)
const b = await run('B 遗留播放态', false)
await br.close()

console.log('\n结论：', JSON.stringify({
  A: { 推进: a.moved, 暂停: a.pausedCount },
  B: { 推进: b.moved, 暂停: b.pausedCount },
}))
