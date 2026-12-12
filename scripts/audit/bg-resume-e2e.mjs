/**
 * 切后台回来不同步 · 端到端回归
 *
 * 用法：
 *   node scripts/audit/bg-resume-e2e.mjs --base https://xxx.only-us-lite.pages.dev
 *
 * 不依赖 TMDB 目录：先把房间状态种进 D1（片源用公开样片），再让两端进同一房间，
 * 后面全部走真实链路（真实房间服务、真实 tick、真实播放器）。
 *
 * 三个场景：
 *   1. 被动暂停：B 的 video 被浏览器停掉（不发 pause 事件），对端 tick 到达后应自动追上并续播
 *   2. 主动暂停：B 点暂停，8 秒内不许被 tick 拽起来（用户意图优先）
 *   3. 切回前台：B 隐藏 4 秒（期间不许自己响）→ 恢复可见，应 seek 到对端当前位置并续播
 *
 * 退出码：0 全过；1 有 FAIL；2 跑不起来（房间/页面/起播失败）
 */
import { chromium } from 'playwright-core'

const argv = process.argv.slice(2)
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }
const BASE = (process.env.E2E_BASE ?? argOf('--base', 'https://only-us-lite.pages.dev')).replace(/\/$/, '')
const VIDEO = process.env.E2E_VIDEO ?? 'https://media.w3.org/2010/05/sintel/trailer.mp4'
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const res = []
const check = (id, name, ok, detail = '') => {
  res.push({ id, name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ·  ' + detail : ''}`)
}

async function post(path, body) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(BASE + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      })
      return { status: r.status, text: await r.text() }
    } catch (e) {
      if (i === 2) return { status: 0, text: String(e?.message ?? e) }
      await sleep(1200)
    }
  }
}
async function get(path) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(BASE + path, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
      return { status: r.status, text: await r.text() }
    } catch (e) {
      if (i === 2) return { status: 0, text: String(e?.message ?? e) }
      await sleep(1200)
    }
  }
}

const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}

// 种一个「已经选好片、暂停在 0:00」的房间，然后把种子客户端撤掉，把座位让给两个真人端。
async function seedRoom() {
  const code = randCode()
  const seedId = `e2e-seed-${Date.now().toString(36)}`
  const state = {
    url: VIDEO,
    filmId: 'e2e',
    sourceId: 'e2e',
    event: 'load',
    time: 0,
    paused: true,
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
  let body = {}
  for (let i = 0; i < 8; i++) {
    const seen = await get(`/api/room/${code}?since=0`)
    body = {}
    try { body = JSON.parse(seen.text) } catch {}
    if (body?.state?.url === VIDEO) break
    await sleep(700)
  }
  return { code, made: made.status, stateOk: body?.state?.url === VIDEO, presence: Object.keys(body?.presence ?? {}).length }
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

const errors = []
const watch = page => page.on('pageerror', e => errors.push(String(e?.message ?? e).slice(0, 160)))

const vstate = page => page.evaluate(() => {
  const v = document.querySelector('video')
  if (!v) return null
  return {
    t: Math.round(v.currentTime * 100) / 100,
    paused: v.paused,
    rs: v.readyState,
    dur: Number.isFinite(v.duration) ? Math.round(v.duration) : null,
  }
})

async function waitFor(fn, timeout = 20000, step = 400) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    if (await fn().catch(() => false)) return true
    await sleep(step)
  }
  return false
}

async function playButton(page) {
  const solo = page.locator('.solo-wait-dismiss')
  if (await solo.count().catch(() => 0)) await solo.first().click({ timeout: 5000 }).catch(() => {})
  const ctrl = page.locator('.player-controls button[aria-label="播放"], .player-center-play[aria-label="播放"]').first()
  if (await ctrl.count().catch(() => 0)) await ctrl.click({ force: true, timeout: 5000 }).catch(() => {})
  else await page.locator('.player-center-play').first().click({ force: true, timeout: 5000 }).catch(() => {})
}

let ok = true
try {
  const seeded = await seedRoom()
  check('seed', '种房间并释放种子座位', seeded.made === 200 && seeded.stateOk && seeded.presence === 0,
    `POST ${seeded.code} → ${seeded.made} · state=${seeded.stateOk ? 'ok' : 'missing'} · presence=${seeded.presence}`)
  if (!seeded.stateOk) { process.exitCode = 2; throw new Error('seed') }

  const cA = await br.newContext({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' })
  const A = await cA.newPage()
  watch(A)
  await A.goto(`${BASE}/?room=${seeded.code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  const aReady = await waitFor(async () => { const s = await vstate(A); return s && s.rs >= 2 }, 40000)
  check('a-ready', 'A 端进房并加载片源', aReady, JSON.stringify(await vstate(A)))
  if (!aReady) { process.exitCode = 2; throw new Error('a-ready') }

  await playButton(A)
  const playingA = await waitFor(async () => { const s = await vstate(A); return s && !s.paused && s.t > 0.8 }, 30000)
  check('a-play', 'A 端起播', playingA, JSON.stringify(await vstate(A)))
  if (!playingA) { process.exitCode = 2; throw new Error('a-play') }

  const cB = await br.newContext({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' })
  const B = await cB.newPage()
  watch(B)
  await B.goto(`${BASE}/?room=${seeded.code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  const bReady = await waitFor(async () => { const s = await vstate(B); return s && s.rs >= 2 }, 40000)
  check('b-join', 'B 端进房并加载同一片源', bReady, JSON.stringify(await vstate(B)))
  if (!bReady) { process.exitCode = 2; throw new Error('b-join') }

  let bPlaying = await waitFor(async () => { const s = await vstate(B); return s && !s.paused && s.t > 0.5 }, 8000)
  if (!bPlaying) { await playButton(B); bPlaying = await waitFor(async () => { const s = await vstate(B); return s && !s.paused && s.t > 0.5 }, 12000) }
  check('b-play', 'B 端起播并跟随', bPlaying, JSON.stringify(await vstate(B)))
  await sleep(3000)
  let a = await vstate(A), b = await vstate(B)
  check('sync-base', '两端初始进度差 < 3s', Math.abs(a.t - b.t) < 3, `A ${a.t}s / B ${b.t}s`)

  // ---------- 场景 1：被动暂停（浏览器在后台把 video 停了，不发 pause 事件）----------
  const before = b.t
  await B.evaluate(() => document.querySelector('video')?.pause())
  await sleep(9500)
  a = await vstate(A); b = await vstate(B)
  const caught = !b.paused && b.t > before + 2 && Math.abs(a.t - b.t) < 3
  check('passive-resume', '被动暂停后 tick 自动追上并续播', caught, `A ${a.t}s / B ${b.t}s · paused=${b.paused} · 追前 ${before}s`)

  // ---------- 场景 2：主动暂停不许被拽起来 ----------
  const pctrl = B.locator('.player-controls button[aria-label="暂停"]').first()
  let viaBtn = false
  if (await pctrl.count().catch(() => 0)) { await pctrl.click({ force: true }).catch(() => {}); viaBtn = true }
  else { await B.evaluate(() => document.querySelector('video')?.pause()) }
  await sleep(8000)
  a = await vstate(A); b = await vstate(B)
  check('user-pause-hold', '主动暂停后 8 秒不被自动拉起', b.paused === true, `B paused=${b.paused} · 入口=${viaBtn ? '控制条' : '直接 pause'} · A ${a.t}s / B ${b.t}s`)

  // ---------- 恢复：A 点播放，B 应跟随 ----------
  await A.locator('.player-controls button[aria-label="播放"], .player-center-play[aria-label="播放"]').first().click({ force: true }).catch(() => {})
  const bothPlay = await waitFor(async () => {
    const sa = await vstate(A); const sb = await vstate(B)
    return sa && sb && !sa.paused && !sb.paused
  }, 20000)
  check('resume-both', 'A 起播后 B 跟随恢复', bothPlay, JSON.stringify({ A: await vstate(A), B: await vstate(B) }))
  await sleep(2500)

  // ---------- 场景 3：切后台（隐藏 4 秒，期间不许自己响）→ 回前台追上 ----------
  await B.evaluate(() => {
    const proto = Document.prototype
    const desc = Object.getOwnPropertyDescriptor(proto, 'visibilityState')
    let vis = 'hidden'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => vis === 'hidden' })
    window.__setVis = v => { vis = v; document.dispatchEvent(new Event('visibilitychange')) }
    window.__restoreVis = () => {
      delete document.visibilityState
      delete document.hidden
      if (desc) Object.defineProperty(proto, 'visibilityState', desc)
    }
    window.__setVis('hidden')
    document.querySelector('video')?.pause()
  })
  await sleep(4200)
  b = await vstate(B)
  check('hidden-silent', '隐藏期间不被 tick 自动起播', b.paused === true, `paused=${b.paused}`)

  await B.evaluate(() => window.__setVis('visible'))
  const back = await waitFor(async () => { const s = await vstate(B); return s && !s.paused && s.t > 0.5 }, 6000, 300)
  await sleep(1200)
  a = await vstate(A); b = await vstate(B)
  check('visible-resume', '切回前台自动续播且位置对齐', back && Math.abs(a.t - b.t) < 3.5, `A ${a.t}s / B ${b.t}s · paused=${b.paused}`)

  check('no-page-error', '全程 0 个页面异常', errors.length === 0, errors.slice(0, 3).join(' | '))

  // 收尾：两端真退出，房间回收
  await B.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
  await A.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
  await cB.close()
  await cA.close()
} catch (e) {
  ok = false
  console.error('FATAL', String(e?.stack ?? e).slice(0, 600))
  if (!process.exitCode) process.exitCode = 2
} finally {
  await br.close()
}

const passed = res.filter(r => r.ok).length
console.log(`\n${passed}/${res.length} PASS · base ${BASE}`)
if (ok && res.some(r => !r.ok)) process.exitCode = 1
if (!ok && !process.exitCode) process.exitCode = 1
