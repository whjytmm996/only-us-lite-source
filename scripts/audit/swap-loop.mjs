/**
 * 1.3.49 回归：所有线路对本机都不可达时，必须停手报错，不能无限换线。
 *
 * 场景来源（线上真实反馈）：同一房间，手机流量能正常播，电脑 wifi 一直在切线路，
 * 永远等不到「点播放」。根因是换线额度依赖 state.url 重置，换一次 url 就归零，
 * 上限形同虚设；叠加 pickFallbackSource 永远能回绕出候选，就成了死循环。
 *
 * 期望：
 *   1) 45 秒内出现 .player-error，且文案含「已停止自动换线」；
 *   2) 自动换线次数 ≤ 3（进房阶段预算），不再来回跳。
 *
 * 用法：BASE=https://only-us-lite.pages.dev CHROME_PATH=... node scripts/audit/swap-loop.mjs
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
if (!film) throw new Error('没有找到多线路影片')

const pool = []
for (const line of film.lines) {
  const ep = (line.episodes || [])[0]
  if (!ep?.proxy) continue
  const host = new URL(ep.url).hostname
  if (pool.some(item => item.host === host)) continue
  pool.push({ line, ep, host, url: BASE + ep.proxy })
}
if (pool.length < 2) throw new Error('需要至少两条不同域名的线路')
const lines = pool.slice(0, 3)
console.log(`线路：${lines.map(item => `${item.line.sourceName}(${item.host})`).join(' / ')}`)

const ref = (item, index) => ({
  id: `cms-${item.line.id}-e${index + 1}`,
  name: `${item.line.sourceName} · ${item.ep.name}`,
  url: item.url,
})

const code = randCode()
const clientId = `probe-loop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const state = {
  url: lines[0].url,
  filmId: 'cms-loop-film',
  sourceId: ref(lines[0], 0).id,
  sourceList: lines.map(item => ref(item, 0)),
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

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
const page = await context.newPage()

let hlsHits = 0
// 全部线路都按「源站硬拒绝」处理：这是 wifi 出口被风控时的真实形态。
const hosts = new Set(lines.map(item => item.host))
await page.route('**/api/hls**', async route => {
  const u = new URL(route.request().url())
  let h = u.searchParams.get('h') || ''
  if (!h) {
    const target = u.searchParams.get('url') || ''
    try {
      h = new URL(target).hostname
    } catch {
      h = ''
    }
  }
  if (!hosts.has(h)) return route.continue()
  hlsHits += 1
  return route.fulfill({
    status: 403,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ error: '上游返回 HTTP 444', code: 'hls_proxy_error', upstream: 444, blocked: true }),
  })
})

const t0 = Date.now()
await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })

const notices = new Set()
let errorText = ''
let stageText = ''
for (let i = 0; i < 90; i += 1) {
  const snap = await page.evaluate(() => {
    const err = document.querySelector('.player-error')
    const text = document.body.innerText.replace(/\s+/g, ' ')
    const notice = (text.match(/已自动换线|已切到备用源「[^」]+」|没加载成功，已切到备用源「[^」]+」|8 秒没出首帧/g) || [])
    return {
      error: err?.innerText.replace(/\s+/g, ' ').trim() || '',
      stage: document.querySelector('.player-error-meta')?.innerText.replace(/\s+/g, ' ').trim() || '',
      notice,
    }
  })
  for (const n of snap.notice) notices.add(n)
  if (snap.error) errorText = snap.error
  if (snap.stage) stageText = snap.stage
  if (errorText) break
  await sleep(500)
}
const elapsed = Date.now() - t0

await page.screenshot({ path: 'shots-swap-loop.png' }).catch(() => {})
await context.close()
await browser.close()

const stopped = /已停止自动换线/.test(errorText)
const pass = stopped && notices.size <= 3
console.log(
  JSON.stringify(
    {
      pass,
      elapsed,
      hlsHits,
      noticeVariants: [...notices],
      errorText: errorText.slice(0, 240),
      stageText,
      rule: '45 秒内出现「已停止自动换线」且自动换线次数 ≤ 3',
    },
    null,
    2,
  ),
)
process.exit(pass ? 0 : 1)
