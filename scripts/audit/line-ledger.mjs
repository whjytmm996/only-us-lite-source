/**
 * 1.3.50 回归：线路账本的三条硬断言。
 *
 * 1) 进房直起本机测过能放的那条：房间给的线被锁/没记录时，播放器不去无脑试房间那条，
 *    直接起账本里 record.ok > 0 的线（这一条解决「每次都从头现场赌」）。
 * 2) 硬拒绝自动锁定：源站 403/444 一次就把线路写进锁表，后续不再参与换线。
 * 3) 锁定自愈：锁 30 分钟自动过期（用伪造 31 分钟前的锁验），过期后线路重新可用。
 *
 * 用法：BASE=https://only-us-lite.pages.dev CHROME_PATH=... node scripts/audit/line-ledger.mjs
 */
import { chromium } from 'playwright-core'

const BASE = process.env.BASE || 'https://only-us-lite.pages.dev'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i += 1) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}

const search = await (await fetch(`${BASE}/api/cms/search?wd=${encodeURIComponent('流浪地球')}`)).json()
const film = (search.films || []).find(f => (f.lines || []).length >= 2)
if (!film) throw new Error('没有多线路影片')
const pool = []
for (const line of film.lines) {
  const ep = (line.episodes || [])[0]
  if (!ep?.proxy) continue
  const host = new URL(ep.url).hostname
  if (pool.some(item => item.host === host)) continue
  pool.push({ line, ep, host, url: BASE + ep.proxy })
}
if (pool.length < 2) throw new Error('需要两条不同域名线路')
const good = pool.find(item => /kuktxu/.test(item.host)) ?? pool[0]
const other = pool.find(item => item.host !== good.host)
if (!other) throw new Error('缺少第二条线路')
console.log(`能放的那条：${good.line.sourceName} (${good.host})  对照：${other.line.sourceName} (${other.host})`)

const ref = (item, index) => ({
  id: `cms-${item.line.id}-e${index + 1}`,
  name: `${item.line.sourceName} · ${item.ep.name}`,
  url: item.url,
})

async function seedRoom(primary, list) {
  const code = randCode()
  const clientId = `probe-ledger-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const state = {
    url: primary.url,
    filmId: 'cms-ledger-film',
    sourceId: ref(primary, 0).id,
    sourceList: list.map(item => ref(item, 0)),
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
  return code
}

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

const HEALTH_KEY = 'only-us-line-health'
const LOCK_KEY = 'only-us-line-lock'
const results = []

/** 场景 1：房间给的是没记录/不通的那条，账本里 good 有成功记录 → 必须直接请求 good */
async function casePreferLocal() {
  const code = await seedRoom(other, [other, good])
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  context.addInitScript(
    ([key, payload]) => {
      window.localStorage.setItem(key, payload)
    },
    [HEALTH_KEY, JSON.stringify({ [good.line.id]: { fail: 0, slow: 0, at: Date.now(), ok: 2, ms: 1800 } })],
  )
  const page = await context.newPage()
  const hits = []
  page.on('request', req => {
    if (!/\/api\/hls/.test(req.url())) return
    const u = new URL(req.url())
    let h = u.searchParams.get('h') || ''
    if (!h) {
      try {
        h = new URL(u.searchParams.get('url') || '').hostname
      } catch {
        h = ''
      }
    }
    hits.push(h)
  })
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  for (let i = 0; i < 40; i += 1) {
    await sleep(500)
    if (hits.includes(good.host)) break
  }
  const firstHost = hits.find(h => h === good.host || h === other.host) || ''
  const pass = firstHost === good.host
  await context.close()
  results.push({
    id: 'prefer-local',
    pass,
    detail: `首次请求 ${firstHost || '无'}（期望 ${good.host}）· 命中顺序 ${hits.slice(0, 4).join(' > ')}`,
  })
}

/** 场景 2：唯一能播的是被 403 的那条 → 一次硬拒绝就锁定，锁表里必须有它 */
async function caseAutoLock() {
  const code = await seedRoom(other, [other, good])
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  await page.route('**/api/hls**', async route => {
    const u = new URL(route.request().url())
    let h = u.searchParams.get('h') || ''
    if (!h) {
      try {
        h = new URL(u.searchParams.get('url') || '').hostname
      } catch {
        h = ''
      }
    }
    if (h === other.host) {
      return route.fulfill({
        status: 403,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: '上游返回 HTTP 444', code: 'hls_proxy_error', upstream: 444, blocked: true }),
      })
    }
    return route.continue()
  })
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  let lock = {}
  for (let i = 0; i < 50; i += 1) {
    await sleep(500)
    lock = await page.evaluate(key => {
      try {
        return JSON.parse(window.localStorage.getItem(key) || '{}')
      } catch {
        return {}
      }
    }, LOCK_KEY)
    if (lock[other.line.id]) break
  }
  const pass = Boolean(lock[other.line.id])
  await context.close()
  results.push({
    id: 'auto-lock',
    pass,
    detail: pass ? `${other.line.id} → ${lock[other.line.id].reason}` : '锁表里没有这条线',
  })
}

/** 场景 3：伪造 31 分钟前的锁 → 必须已过期，不再算锁定 */
async function caseSelfHeal() {
  const code = await seedRoom(other, [other, good])
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const stale = Date.now() - 31 * 60 * 1000
  context.addInitScript(
    ([key, payload]) => {
      window.localStorage.setItem(key, payload)
    },
    [LOCK_KEY, JSON.stringify({ [other.line.id]: { at: stale, reason: '源站直接拒绝（403/444）' } })],
  )
  const page = await context.newPage()
  const hits = []
  page.on('request', req => {
    if (!/\/api\/hls/.test(req.url())) return
    const u = new URL(req.url())
    let h = u.searchParams.get('h') || ''
    if (!h) {
      try {
        h = new URL(u.searchParams.get('url') || '').hostname
      } catch {
        h = ''
      }
    }
    hits.push(h)
  })
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  for (let i = 0; i < 24; i += 1) {
    await sleep(500)
    if (hits.includes(other.host)) break
  }
  // 锁过期后这条线重新参与：房间给的就是它，应当被真实请求到。
  const pass = hits.includes(other.host)
  await context.close()
  results.push({ id: 'self-heal', pass, detail: `过期锁未拦截 · 请求 ${hits.slice(0, 4).join(' > ') || '无'}` })
}

await casePreferLocal()
await caseAutoLock()
await caseSelfHeal()
await browser.close()

let bad = 0
for (const r of results) {
  console.log(`\n[${r.pass ? 'PASS' : 'FAIL'}] ${r.id}：${r.detail}`)
  if (!r.pass) bad += 1
}
console.log(`\n规则：账本有成功记录就直接起那条；403 一次就锁；锁 30 分钟自动过期。`)
process.exit(bad === 0 ? 0 : 1)
