/**
 * 双端「播放中后加入」同步回归（1.8.14 P0）
 *
 * 场景：A 已经在房间里播放；B 此时才打开邀请链接进房。
 * 断言：
 * 1) B 加入并起播时，A 的进度不被 B 的本机旧时间回拽；
 * 2) B 起播后 2.5 秒内追到 A，之后两端稳态差 ≤ 1.5s；
 * 3) B 不会在加入时广播一条明显落后于 A 的 play 事件覆盖房间进度；
 * 4) 房间共享快照（time/ts/paused）与两端实际进度一致；
 * 5) 全程无页面报错 / 4xx/5xx 接口错误。
 *
 * 用法：
 *   BASE=https://only-us-lite.pages.dev CHROME_PATH=/usr/local/bin/chromium node scripts/audit/room-join-sync-audit.mjs
 *   本地预览（API 走生产）：
 *   BASE=http://127.0.0.1:4173 API_BASE=https://only-us-lite.pages.dev CHROME_PATH=/usr/local/bin/chromium node scripts/audit/room-join-sync-audit.mjs
 */
import { chromium } from 'playwright-core'
import { mkdirSync, writeFileSync } from 'node:fs'
import { TEST_WEBM_B64 } from './lib/test-video.mjs'

const argv = process.argv.slice(2)
const argOf = (k, d) => {
  const i = argv.indexOf(k)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const BASE = (process.env.BASE || argOf('--base', 'https://only-us-lite.pages.dev')).replace(/\/$/, '')
const API_BASE = (process.env.API_BASE || BASE).replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const SHOTS = process.env.SHOTS || 'shots/room-join-sync'
const TAG = process.env.TAG || 'prod'
const OUT = process.env.OUT || argOf('--out', '')
const WEBM = Buffer.from(TEST_WEBM_B64, 'base64')
mkdirSync(SHOTS, { recursive: true })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}

async function postRoom(code, body) {
  const res = await fetch(`${API_BASE}/api/room/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, text: await res.text() }
}

async function getRoom(code) {
  const res = await fetch(`${API_BASE}/api/room/${code}?since=0`, { cache: 'no-store' })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

async function seedRoom(code, clientId, videoUrl) {
  const now = Date.now()
  const state = {
    url: videoUrl,
    filmId: 'join-sync-probe',
    sourceId: 'join-sync-probe',
    event: 'pause',
    time: 0,
    paused: true,
    playbackRate: 1,
    by: clientId,
    clock: now,
    seq: 1,
    ts: now,
  }
  const res = await postRoom(code, {
    clientId,
    create: true,
    state,
    presence: { ready: false, buffering: false },
  })
  if (res.status !== 200) throw new Error(`seed room failed ${res.status}: ${res.text.slice(0, 160)}`)
}

async function openRoomPage(browser, code, { clientId, host = false }) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 820 },
    serviceWorkers: 'block',
  })
  const page = await ctx.newPage()
  const pageErrors = []
  const badApi = []
  const roomPosts = []
  page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 180)))
  page.on('response', r => {
    try {
      const u = new URL(r.url())
      if (u.pathname.startsWith('/api/') && r.status() >= 400) badApi.push(`${r.status()} ${u.pathname}`)
    } catch {
      /* 忽略非标准 URL */
    }
  })
  page.on('request', req => {
    if (req.method() !== 'POST') return
    try {
      const u = new URL(req.url())
      if (!u.pathname.startsWith('/api/room/')) return
      const body = JSON.parse(req.postData() || '{}')
      if (body?.state && typeof body.state === 'object') {
        roomPosts.push({
          at: Date.now(),
          event: body.state.event,
          time: Number(body.state.time) || 0,
          paused: Boolean(body.state.paused),
        })
      }
    } catch {
      /* 非 JSON 请求忽略 */
    }
  })
  await page.addInitScript(({ code, clientId, host }) => {
    sessionStorage.setItem('onlyus.lite.clientId', clientId)
    if (host) sessionStorage.setItem(`only-us-host-${code}`, '1')
  }, { code, clientId, host })

  if (API_BASE !== BASE) {
    await page.route(/\/api\//, async route => {
      try {
        const incoming = new URL(route.request().url())
        const response = await route.fetch({ url: `${API_BASE}${incoming.pathname}${incoming.search}` })
        await route.fulfill({ response })
      } catch {
        await route.abort().catch(() => {})
      }
    })
  }
  // 媒体 seek 依赖字节范围响应（206）。整包 200 会让 Chromium 每次 seek 都退回 0 秒。
  await page.route(/\/__join-sync-test\.webm/, async route => {
    const range = route.request().headers()['range'] || ''
    const match = /^bytes=(\d*)-(\d*)/.exec(range)
    if (match) {
      const start = match[1] ? Number(match[1]) : 0
      const end = match[2] ? Math.min(Number(match[2]), WEBM.length - 1) : WEBM.length - 1
      if (!Number.isFinite(start) || start > end || start >= WEBM.length) {
        await route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${WEBM.length}` }, body: '' })
        return
      }
      const chunk = WEBM.subarray(start, end + 1)
      await route.fulfill({
        status: 206,
        headers: {
          'Content-Type': 'video/webm',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${WEBM.length}`,
          'Content-Length': String(chunk.length),
        },
        body: chunk,
      })
      return
    }
    await route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'video/webm',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(WEBM.length),
      },
      body: WEBM,
    })
  })

  const openedAt = Date.now()
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.player-shell', { timeout: 15000 })
  await page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && v.readyState >= 1)
  }, null, { timeout: 15000 }).catch(() => {})
  return { ctx, page, pageErrors, badApi, roomPosts, openedAt }
}

const videoState = page => page.evaluate(() => {
  const v = document.querySelector('video')
  return v ? { paused: v.paused, time: v.currentTime, readyState: v.readyState, duration: v.duration } : null
})

async function startPlaying(page) {
  await page.keyboard.press('k')
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const v = await videoState(page)
    if (v && !v.paused && v.time > 0.25) return v
    await sleep(120)
  }
  return videoState(page)
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

let code = ''
let a = null
let b = null
const samples = []
let bOpenAt = 0
let bStartedAt = 0
let aBeforeBOpen = null
let bStartedState = null
let sharedSnapshot = null
let bPlayPosts = []

try {
  console.log(`\n=== join-sync（A 播放中，B 后加入）· BASE=${BASE} ===`)
  code = randCode()
  const clientA = `sync-probe-a-${Date.now().toString(36)}`
  const clientB = `sync-probe-b-${Date.now().toString(36)}`
  const videoUrl = `${BASE}/__join-sync-test.webm?case=${code}`
  await seedRoom(code, clientA, videoUrl)

  a = await openRoomPage(br, code, { clientId: clientA, host: true })
  // 1.9.19：单人等待卡的「我先试一下」点击即起播；点过就不再用 k 切换（否则会把刚起播的视频又暂停）。
  const dismissed = await a.page.locator('.solo-wait-dismiss').first().click({ timeout: 1500 }).then(() => true).catch(() => false)
  if (dismissed) {
    await sleep(300)
    const afterDismiss = await videoState(a.page)
    if (!afterDismiss || afterDismiss.paused) await startPlaying(a.page)
  } else {
    await startPlaying(a.page)
  }
  await a.page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && !v.paused && v.currentTime >= 3.8)
  }, null, { timeout: 12000 })
  aBeforeBOpen = await videoState(a.page)
  console.log(`A 已播到 ${aBeforeBOpen?.time?.toFixed(2)}s，现在让 B 加入`)

  let stopSampling = false
  const sampler = (async () => {
    while (!stopSampling) {
      const [sa, sb] = await Promise.all([
        videoState(a.page).catch(() => null),
        b ? videoState(b.page).catch(() => null) : Promise.resolve(null),
      ])
      samples.push({ at: Date.now(), a: sa, b: sb })
      await sleep(150)
    }
  })()

  bOpenAt = Date.now()
  b = await openRoomPage(br, code, { clientId: clientB })
  await b.page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && !v.paused && v.currentTime > 0.5)
  }, null, { timeout: 18000 }).catch(() => {})
  bStartedState = await videoState(b.page)
  bStartedAt = Date.now()
  await sleep(10000)
  stopSampling = true
  await sampler

  await a.page.screenshot({ path: `${SHOTS}/${TAG}-join-sync-a.png` }).catch(() => {})
  await b.page.screenshot({ path: `${SHOTS}/${TAG}-join-sync-b.png` }).catch(() => {})

  const afterB = samples.filter(s => s.b && s.a && s.at >= bStartedAt)
  const backJumpsA = []
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1]
    const cur = samples[i]
    if (!prev.a || !cur.a) continue
    const dt = (cur.at - prev.at) / 1000
    if (dt <= 0 || dt > 1.2) continue
    const delta = cur.a.time - prev.a.time
    if (dt - delta > 0.75) backJumpsA.push({ at: cur.at - bOpenAt, drop: Number((dt - delta).toFixed(2)), from: Number(prev.a.time.toFixed(2)), to: Number(cur.a.time.toFixed(2)) })
  }
  const maxBackA = backJumpsA.reduce((m, x) => Math.max(m, x.drop), 0)

  const diffAfter2_5s = afterB
    .filter(s => s.at >= bStartedAt + 2500)
    .map(s => Math.abs(s.a.time - s.b.time))
  const sortedDiff = [...diffAfter2_5s].sort((x, y) => x - y)
  const p95Diff = sortedDiff.length ? sortedDiff[Math.min(sortedDiff.length - 1, Math.floor(sortedDiff.length * 0.95))] : 99
  const maxDiff = sortedDiff.length ? sortedDiff[sortedDiff.length - 1] : 99
  const finalPair = afterB.at(-1)
  const finalDiff = finalPair ? Math.abs(finalPair.a.time - finalPair.b.time) : 99

  // B 如果在加入窗口里广播了 play，且当时广播时间明显落后 A，则判定为覆盖竞态。
  const bAtPost = time => {
    let best = null
    let bestDt = Infinity
    for (const s of samples) {
      if (!s.a) continue
      const dt = Math.abs(s.at - time)
      if (dt < bestDt) { bestDt = dt; best = s.a.time }
    }
    return bestDt <= 1000 ? best : null
  }
  bPlayPosts = b.roomPosts
    .filter(p => p.event === 'play' && p.at >= bOpenAt - 500)
    .map(p => {
      const aTime = bAtPost(p.at)
      return { atMs: p.at - bOpenAt, time: Number(p.time.toFixed(2)), aTime: aTime === null ? null : Number(aTime.toFixed(2)), behind: aTime === null ? null : Number((aTime - p.time).toFixed(2)) }
    })
  const staleBPlays = bPlayPosts.filter(p => p.behind !== null && p.behind > 1.5)

  const roomGet = await getRoom(code)
  const st = roomGet.body?.state
  if (st && Number(st.ts) > 0) {
    const now = Date.now()
    const expected = Number(st.time) + (!st.paused ? Math.max(0, now - Number(st.ts)) / 1000 * (Number(st.playbackRate) || 1) : 0)
    const aNow = (await videoState(a.page))?.time ?? NaN
    const bNow = (await videoState(b.page))?.time ?? NaN
    sharedSnapshot = {
      paused: st.paused,
      event: st.event,
      time: Number(st.time.toFixed(2)),
      expectedNow: Number(expected.toFixed(2)),
      aNow: Number(aNow.toFixed(2)),
      bNow: Number(bNow.toFixed(2)),
      driftA: Number(Math.abs(expected - aNow).toFixed(2)),
      driftB: Number(Math.abs(expected - bNow).toFixed(2)),
    }
  }

  console.log(`采样 ${samples.length} 帧 · B 起播 ${bStartedState?.time?.toFixed(2) ?? '未起播'}s · A 回跳 ${backJumpsA.length} 次 max=${maxBackA.toFixed(2)}s`)
  console.log(`B 起播后 2.5s+ 进度差 p95=${p95Diff.toFixed(2)}s max=${maxDiff.toFixed(2)}s final=${finalDiff.toFixed(2)}s`)
  console.log(`B 加入窗口 play 广播=${JSON.stringify(bPlayPosts)} · 落后 play=${staleBPlays.length}`)
  console.log(`房间快照=${JSON.stringify(sharedSnapshot)}`)

  // 反向验证：暂停→恢复这条正常路径不能被“加入静默”误伤，恢复播放仍须广播并带动另一端。
  let pauseResume = null
  try {
    await b.page.keyboard.press('Space')
    await a.page.waitForFunction(() => Boolean(document.querySelector('video')?.paused), null, { timeout: 6000 })
    const aPaused = await videoState(a.page)
    await a.page.keyboard.press('Space')
    await b.page.waitForFunction(() => {
      const v = document.querySelector('video')
      return Boolean(v && !v.paused && v.readyState >= 2)
    }, null, { timeout: 8000 })
    await sleep(2000)
    const [aAfter, bAfter] = await Promise.all([videoState(a.page), videoState(b.page)])
    pauseResume = {
      aPaused: aPaused?.paused,
      aAfter: Number((aAfter?.time ?? -1).toFixed(2)),
      bAfter: Number((bAfter?.time ?? -1).toFixed(2)),
      aPlaying: aAfter ? !aAfter.paused : false,
      bPlaying: bAfter ? !bAfter.paused : false,
      diff: Number(Math.abs((aAfter?.time ?? 0) - (bAfter?.time ?? 0)).toFixed(2)),
    }
  } catch (err) {
    pauseResume = { error: String(err?.message ?? err).slice(0, 160) }
  }
  console.log(`暂停→A 恢复=${JSON.stringify(pauseResume)}`)

  check(
    'A 播放中 B 加入：A 进度不被回拽（回跳 ≤ 0.75s）',
    backJumpsA.length === 0,
    backJumpsA.length ? JSON.stringify(backJumpsA.slice(0, 3)) : `maxBack=${maxBackA.toFixed(2)}s`,
  )
  check(
    'B 加入后能自动起播并在 2.5s 内对齐 A',
    Boolean(bStartedState && !bStartedState.paused) && Number.isFinite(p95Diff) && p95Diff <= 1.2,
    `bStart=${bStartedState?.time?.toFixed(2) ?? 'null'} · p95=${p95Diff.toFixed(2)}s · final=${finalDiff.toFixed(2)}s`,
  )
  check(
    '双端稳态进度差 ≤ 1.5s 且不越拉越远',
    Number.isFinite(maxDiff) && maxDiff <= 1.5 && finalDiff <= 1.2,
    `p95=${p95Diff.toFixed(2)}s · max=${maxDiff.toFixed(2)}s · final=${finalDiff.toFixed(2)}s`,
  )
  check(
    'B 加入时未广播落后 play 覆盖 A 的进度',
    staleBPlays.length === 0,
    `playPosts=${JSON.stringify(bPlayPosts)}`,
  )
  check(
    '房间共享快照与两端实际进度一致（≤ 1.5s）',
    Boolean(sharedSnapshot) && sharedSnapshot.paused === false && sharedSnapshot.driftA <= 1.5 && sharedSnapshot.driftB <= 1.5,
    JSON.stringify(sharedSnapshot),
  )
  check(
    '暂停后由 A 恢复仍能广播并带动 B（差 ≤ 1.2s）',
    Boolean(pauseResume) && pauseResume.aPaused === true && pauseResume.aPlaying === true && pauseResume.bPlaying === true && pauseResume.diff <= 1.2,
    JSON.stringify(pauseResume),
  )
  check(
    '双端无页面报错 / 4xx/5xx 接口错误',
    a.pageErrors.length === 0 && a.badApi.length === 0 && b.pageErrors.length === 0 && b.badApi.length === 0,
    [...a.pageErrors, ...a.badApi, ...b.pageErrors, ...b.badApi].slice(0, 3).join(' | ') || 'clean',
  )
} catch (err) {
  check('用例执行完成', false, String(err?.stack ?? err).slice(0, 300))
} finally {
  await a?.ctx.close().catch(() => {})
  await b?.ctx.close().catch(() => {})
  if (code) await postRoom(code, { clientId: a ? `sync-a-clean` : 'cleanup', dissolve: true }).catch(() => {})
  await br.close().catch(() => {})
}

const failed = results.filter(r => !r.ok)
const payload = {
  base: BASE,
  at: new Date().toISOString(),
  passed: results.length - failed.length,
  total: results.length,
  results,
  samples: samples.map(s => ({
    at: s.at - bOpenAt,
    a: s.a ? { t: Number(s.a.time.toFixed(2)), p: s.a.paused } : null,
    b: s.b ? { t: Number(s.b.time.toFixed(2)), p: s.b.paused } : null,
  })),
  bPlayPosts,
  sharedSnapshot,
}
if (OUT) writeFileSync(OUT, JSON.stringify(payload, null, 2))
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS`)
if (failed.length) {
  console.log('FAILED:')
  for (const f of failed) console.log(`- ${f.name} :: ${f.detail}`)
  process.exitCode = 1
}