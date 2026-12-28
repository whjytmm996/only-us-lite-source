/**
 * 房主离线宽限 + 接管 CAS + 房主断线 10 秒重连回归（第 0 批 #20 接管安全补丁）。
 *
 * 覆盖：
 * A. 纯决策：房主在场禁止接管；房主离线 10 秒仍在 30 秒宽限内禁止接管；满 30 秒允许；未见房主/单人/房主允许。
 * B. room API CAS：stale expectedVersion 返回 409 version_conflict 且不覆盖状态；最新 version 接管成功并持久化 takeover 标记；旧 version 再写被拒。
 * C. 双端浏览器：host/guest 进同一测试片房 → 关掉 host（断线）→ 等 10 秒 → guest 没有接管、房间 sourceId 不变 →
 *    同一 host（同 clientId + 房主标记）重连 → 双端视频仍可播放、房间无 takeover、无 JS 报错。
 *
 * 用法（本地 pages dev 已启动）：
 *   BASE=http://127.0.0.1:8788 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/room-host-takeover-audit.mjs --out /tmp/takeover.json
 */
import { chromium } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { TEST_WEBM_B64 } from './lib/test-video.mjs'

const argv = process.argv.slice(2)
const argOf = (k, d = '') => {
  const i = argv.indexOf(k)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const BASE = (process.env.BASE || argOf('--base', 'https://only-us-lite.pages.dev')).replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const OUT = process.env.OUT || argOf('--out', '')
const SHOTS = process.env.SHOTS || 'shots/room-host-takeover'
const TAG = process.env.TAG || 'local'
const WEBM = Buffer.from(TEST_WEBM_B64, 'base64')
mkdirSync(SHOTS, { recursive: true })

const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok), detail: String(detail).slice(0, 700) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${id}${detail ? ` · ${String(detail).slice(0, 300)}` : ''}`)
}
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i += 1) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}

async function api(code, body) {
  const res = await fetch(`${BASE}/api/room/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}
async function getRoom(code) {
  const res = await fetch(`${BASE}/api/room/${code}?since=0`, { cache: 'no-store' })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

// ---------- A. 纯决策测试（esbuild 打包 src/lib/takeover.ts） ----------
const temp = mkdtempSync(join(tmpdir(), 'only-us-takeover-'))
let browser
try {
  const bundle = join(temp, 'takeover.mjs')
  execFileSync(
    resolve('node_modules/.bin/esbuild'),
    ['src/lib/takeover.ts', '--bundle', '--format=esm', '--platform=node', `--outfile=${bundle}`],
    { stdio: 'pipe' },
  )
  const { guestTakeoverDecision, HOST_OFFLINE_GRACE_MS } = await import(pathToFileURL(bundle).href)
  const seen = 1_000_000
  const base = { solo: false, isHost: false, peerCount: 0, hostLastSeenAt: seen, now: seen + 10_000 }
  const d10 = guestTakeoverDecision(base)
  check('grace-10s-blocked', !d10.allowed && d10.reason === 'host-offline-grace' && d10.remainingMs === 20_000, JSON.stringify(d10))
  const d30 = guestTakeoverDecision({ ...base, now: seen + HOST_OFFLINE_GRACE_MS })
  check('grace-30s-allowed', d30.allowed && d30.reason === 'grace-expired', JSON.stringify(d30))
  const hostPresent = guestTakeoverDecision({ ...base, peerCount: 1 })
  check('host-present-defer', !hostPresent.allowed && hostPresent.reason === 'partner-present', JSON.stringify(hostPresent))
  const neverSeen = guestTakeoverDecision({ ...base, hostLastSeenAt: null })
  check('host-never-seen-allowed', neverSeen.allowed && neverSeen.reason === 'host-never-seen', JSON.stringify(neverSeen))
  const solo = guestTakeoverDecision({ ...base, solo: true, peerCount: 1 })
  check('solo-allowed', solo.allowed && solo.reason === 'solo', JSON.stringify(solo))
  const hostDecision = guestTakeoverDecision({ ...base, isHost: true })
  check('host-allowed', hostDecision.allowed && hostDecision.reason === 'host', JSON.stringify(hostDecision))

  // ---------- B. room API CAS + 审计字段 ----------
  console.log(`\n=== API CAS · BASE=${BASE} ===`)
  const apiCode = randCode()
  const hostId = `takeover-host-${Date.now().toString(36)}`
  const guestId = `takeover-guest-${Date.now().toString(36)}`
  const t = Date.now()
  const baseState = {
    filmId: 'cms-takeover-probe',
    sourceId: 'takeover-src-a',
    url: `${BASE}/__host-grace-test.webm?api=${apiCode}`,
    title: '接管回归测试片',
    paused: true,
    time: 0,
    playbackRate: 1,
    sourceList: [
      { id: 'takeover-src-a', name: '线路 A', url: `${BASE}/__host-grace-test.webm?api=${apiCode}` },
      { id: 'takeover-src-b', name: '线路 B', url: `${BASE}/__host-grace-test.webm?api=${apiCode}` },
    ],
    dirtyLines: [],
    by: hostId,
    event: 'pause',
    clock: 100,
    seq: 1,
    ts: t,
  }
  const created = await api(apiCode, { clientId: hostId, create: true, state: baseState, presence: { ready: true, buffering: false } })
  check('api-create-owner', created.status === 200 && created.body.owner === hostId && Number(created.body.version) > 0, JSON.stringify({ status: created.status, owner: created.body.owner, version: created.body.version }))
  const joined = await api(apiCode, { clientId: guestId, presence: { ready: false, buffering: false } })
  const read1 = await getRoom(apiCode)
  const v1 = Number(read1.body.version) || 0
  check('api-presence-both', joined.status === 200 && read1.body.presence?.[hostId] && read1.body.presence?.[guestId] && read1.body.owner === hostId, JSON.stringify({ status: joined.status, owner: read1.body.owner, peers: Object.keys(read1.body.presence || {}), version: v1 }))

  const staleTakeover = {
    ...baseState,
    sourceId: 'takeover-src-b',
    url: `${BASE}/__host-grace-test.webm?api=${apiCode}&stale=1`,
    by: guestId,
    event: 'sourceChange',
    clock: 120,
    seq: 5,
    ts: Date.now(),
    takeover: { peerId: guestId, at: Date.now(), baseVersion: v1 + 7, reason: 'stale-cas-test' },
  }
  const stale = await api(apiCode, { clientId: guestId, state: staleTakeover, expectedVersion: v1 + 7 })
  check('cas-stale-rejected', stale.status === 409 && stale.body.code === 'version_conflict' && Number(stale.body.version) === v1 && stale.body.state?.sourceId === 'takeover-src-a', JSON.stringify({ status: stale.status, code: stale.body.code, version: stale.body.version, sourceId: stale.body.state?.sourceId }))

  const read2 = await getRoom(apiCode)
  const v2 = Number(read2.body.version) || 0
  const takeoverMeta = { peerId: guestId, at: Date.now(), baseVersion: v2, reason: 'host-offline-grace' }
  const accepted = await api(apiCode, {
    clientId: guestId,
    expectedVersion: v2,
    state: { ...staleTakeover, clock: 130, seq: 6, ts: Date.now(), sourceId: 'takeover-src-b', takeover: takeoverMeta },
  })
  check('cas-fresh-accepted', accepted.status === 200 && Number(accepted.body.version) === v2 + 1 && accepted.body.state?.sourceId === 'takeover-src-b' && accepted.body.state?.takeover?.peerId === guestId, JSON.stringify({ status: accepted.status, version: accepted.body.version, sourceId: accepted.body.state?.sourceId, takeover: accepted.body.state?.takeover }))

  const replay = await api(apiCode, {
    clientId: guestId,
    expectedVersion: v2,
    state: { ...staleTakeover, clock: 140, seq: 7, ts: Date.now(), sourceId: 'takeover-src-a', takeover: { ...takeoverMeta, baseVersion: v2, reason: 'stale-replay' } },
  })
  const afterReplay = await getRoom(apiCode)
  check('cas-old-version-rejected', replay.status === 409 && replay.body.code === 'version_conflict' && afterReplay.body.state?.sourceId === 'takeover-src-b' && afterReplay.body.state?.takeover?.reason === 'host-offline-grace', JSON.stringify({ status: replay.status, code: replay.body.code, sourceId: afterReplay.body.state?.sourceId, takeoverReason: afterReplay.body.state?.takeover?.reason }))

  // ---------- C. 双端浏览器：房主断线 10 秒后重连 ----------
  console.log(`\n=== browser host disconnect 10s reconnect · BASE=${BASE} ===`)
  const code = randCode()
  const bHost = `grace-host-${Date.now().toString(36)}`
  const bGuest = `grace-guest-${Date.now().toString(36)}`
  const videoUrl = `${BASE}/__host-grace-test.webm?room=${code}`
  // 用非 cms 的直链片（与 room-join-sync 同款测试片），避免 hls.js 把 webm 当 m3u8 解析。
  const seedState = {
    ...baseState,
    filmId: 'host-grace-probe',
    url: videoUrl,
    sourceId: 'host-grace-src',
    sourceList: undefined,
    by: bHost,
    clock: 200,
    seq: 1,
    ts: Date.now(),
  }
  const seeded = await api(code, { clientId: bHost, create: true, state: seedState, presence: { ready: true, buffering: false } })
  if (seeded.status !== 200) throw new Error(`seed room failed ${seeded.status}`)

  browser = await chromium.launch({
    executablePath: CHROME,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  })

  const openPage = async (clientId, host) => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    const pageErrors = []
    const roomEvents = []
    page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 180)))
    page.on('request', req => {
      if (req.method() !== 'POST') return
      try {
        const u = new URL(req.url())
        if (!u.pathname.startsWith('/api/room/')) return
        const body = JSON.parse(req.postData() || '{}')
        if (body?.state && typeof body.state === 'object') {
          roomEvents.push({ event: body.state.event, sourceId: body.state.sourceId, takeover: body.state.takeover || null, expectedVersion: body.expectedVersion })
        }
      } catch { /* ignore */ }
    })
    await page.addInitScript(({ code, clientId, host }) => {
      sessionStorage.setItem('onlyus.lite.clientId', clientId)
      if (host) sessionStorage.setItem(`only-us-host-${code}`, '1')
    }, { code, clientId, host })
    await page.route(/\/__host-grace-test\.webm/, async route => {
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
          headers: { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${WEBM.length}`, 'Content-Length': String(chunk.length) },
          body: chunk,
        })
        return
      }
      await route.fulfill({ status: 200, headers: { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': String(WEBM.length) }, body: WEBM })
    })
    await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForSelector('.player-shell', { timeout: 15000 })
    await page.waitForFunction(() => {
      const v = document.querySelector('video')
      return Boolean(v && v.readyState >= 1)
    }, null, { timeout: 15000 }).catch(() => {})
    return { context, page, pageErrors, roomEvents }
  }

  let host = await openPage(bHost, true)
  let guest = await openPage(bGuest, false)
  // 暂停态房间不会主动给 video 设 src；按 k 起播一次，让两端都真正加载测试片后再模拟房主断线。
  await host.page.locator('.solo-wait-dismiss').first().click({ timeout: 1200 }).catch(() => {})
  await host.page.keyboard.press('k')
  await host.page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && v.readyState >= 1)
  }, null, { timeout: 10000 }).catch(() => {})
  await guest.page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && v.readyState >= 1)
  }, null, { timeout: 10000 }).catch(() => {})
  // 等 guest 真正观察到房主（presence + 本机 sessionStorage 时间戳）
  let observedHost = null
  const observeDeadline = Date.now() + 8000
  while (Date.now() < observeDeadline) {
    const [roomNow, seenAt] = await Promise.all([
      getRoom(code),
      guest.page.evaluate(c => Number(sessionStorage.getItem(`onlyus.host-last-seen.${c}`) || 0), code).catch(() => 0),
    ])
    const peers = Object.keys(roomNow.body.presence || {})
    if (peers.includes(bHost) && peers.includes(bGuest) && seenAt > 0) {
      observedHost = { seenAt, peers }
      break
    }
    await sleep(300)
  }
  check('guest-observed-host', Boolean(observedHost), JSON.stringify(observedHost))

  // 房主断开（关闭页面 = 真实离线）
  const offlineAt = Date.now()
  await host.context.close()
  await sleep(10_000)
  const during = await getRoom(code)
  const guestStateDuring = await guest.page.evaluate(() => {
    const v = document.querySelector('video')
    return { hasVideo: Boolean(v), rs: v?.readyState ?? 0 }
  }).catch(() => ({ hasVideo: false, rs: 0 }))
  const guestSeenPersisted = await guest.page.evaluate(c => Number(sessionStorage.getItem(`onlyus.host-last-seen.${c}`) || 0), code).catch(() => 0)
  check('grace-10s-no-takeover', !during.body.state?.takeover && during.body.state?.sourceId === 'host-grace-src' && guest.roomEvents.every(ev => !ev.takeover), JSON.stringify({ offlineMs: Date.now() - offlineAt, sourceId: during.body.state?.sourceId, takeover: during.body.state?.takeover || null, guestTakeoverPosts: guest.roomEvents.filter(ev => ev.takeover).length, guestSeenPersisted, guestStateDuring }))

  // 房主 10 秒后重连（同一 clientId + 房主标记）
  const reconnectAt = Date.now()
  host = await openPage(bHost, true)
  await sleep(3500)
  const after = await getRoom(code)
  const hostVideo = await host.page.evaluate(() => {
    const v = document.querySelector('video')
    return v ? { rs: v.readyState, paused: v.paused, time: Math.round(v.currentTime * 10) / 10 } : null
  }).catch(() => null)
  const guestVideo = await guest.page.evaluate(() => {
    const v = document.querySelector('video')
    return v ? { rs: v.readyState, paused: v.paused, time: Math.round(v.currentTime * 10) / 10 } : null
  }).catch(() => null)
  const hostAfterReconnect = host.roomEvents
  check('host-10s-reconnect-aligned', !after.body.state?.takeover && after.body.state?.sourceId === 'host-grace-src' && Boolean(hostVideo && hostVideo.rs >= 1) && Boolean(guestVideo && guestVideo.rs >= 1) && guestStateDuring.rs >= 1 && host.pageErrors.length === 0 && guest.pageErrors.length === 0 && guest.roomEvents.every(ev => !ev.takeover) && hostAfterReconnect.every(ev => !ev.takeover), JSON.stringify({ offlineToReconnectMs: reconnectAt - offlineAt, sourceId: after.body.state?.sourceId, takeover: after.body.state?.takeover || null, owner: after.body.owner, hostVideo, guestVideo, hostErrors: host.pageErrors.slice(0, 2), guestErrors: guest.pageErrors.slice(0, 2), guestTakeoverPosts: guest.roomEvents.filter(ev => ev.takeover).length }))

  await host.page.screenshot({ path: `${SHOTS}/${TAG}-host-reconnected.png` }).catch(() => {})
  await guest.page.screenshot({ path: `${SHOTS}/${TAG}-guest-10s.png` }).catch(() => {})

  // 清理临时房（房主解散）
  await api(code, { clientId: bHost, dissolve: true }).catch(() => {})
  await host.context.close().catch(() => {})
  await guest.context.close().catch(() => {})
  await api(apiCode, { clientId: hostId, dissolve: true }).catch(() => {})
} catch (error) {
  check('audit-runtime', false, error instanceof Error ? error.stack?.slice(0, 600) || error.message : String(error))
} finally {
  if (browser) await browser.close().catch(() => {})
  rmSync(temp, { recursive: true, force: true })
}

const passed = results.filter(r => r.ok).length
const report = { base: BASE, tag: TAG, at: new Date().toISOString(), total: results.length, passed, failed: results.length - passed, results }
if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n')
console.log(`\nSUMMARY ${passed}/${results.length} ${results.every(r => r.ok) ? 'PASS' : 'FAIL'}`)
process.exit(results.every(r => r.ok) ? 0 : 1)