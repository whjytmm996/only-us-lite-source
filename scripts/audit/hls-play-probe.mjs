/**
 * 真实 m3u8 播放探针：把 CMS 搜索返回的签名代理地址种进房间，开页看视频到底走不走。
 * 用来判定「能搜到、点进去不会动」是不是出在 HLS 播放链路。
 *
 * 用法：node scripts/audit/hls-play-probe.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.E2E_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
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

async function api(path, init) {
  const res = await fetch(BASE + path, init)
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}

// 拿几条真实线路（不同站点各取一条）
const search = await api(`/api/cms/search?wd=${encodeURIComponent('庆余年')}`)
const films = search.json?.films ?? []
const picks = []
for (const film of films) {
  for (const line of film.lines ?? []) {
    const ep = line.episodes?.[0]
    if (ep?.proxy) picks.push({ film: film.name, site: line.sourceName, url: ep.proxy, host: new URL(ep.proxy, BASE).searchParams.get('h') })
  }
  if (picks.length >= 3) break
}
console.log('候选线路：', picks.map(p => `${p.site}(${p.host})`).join(' · '))

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

for (const pick of picks) {
  const code = randCode()
  const seedId = `hls-seed-${Date.now().toString(36)}`
  const state = {
    url: BASE + pick.url,
    filmId: 'probe',
    sourceId: 'probe',
    event: 'load',
    time: 0,
    paused: true,
    playbackRate: 1,
    by: seedId,
    clock: 500,
    seq: 1,
    ts: Date.now(),
  }
  const made = await api(`/api/room/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: seedId, create: true, state, presence: { ready: false, buffering: false } }),
  })
  await api(`/api/room/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: seedId, leave: true, final: false }),
  })

  const ctx = await br.newContext({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true })
  const page = await ctx.newPage()
  const net = []
  page.on('response', r => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/')) net.push(`${r.status()} ${u.pathname}`)
  })
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await sleep(6000)
  await page.locator('.solo-wait-dismiss').first().click({ timeout: 2000 }).catch(() => {})
  await page.locator('.player-center-play[aria-label="播放"]').first().click({ force: true, timeout: 4000 }).catch(() => {})

  const info = () => page.evaluate(() => {
    const v = document.querySelector('video')
    if (!v) return null
    return { t: Math.round(v.currentTime * 100) / 100, paused: v.paused, rs: v.readyState, dur: Number.isFinite(v.duration) ? Math.round(v.duration) : null, err: v.error?.code ?? null }
  })
  const samples = []
  for (let i = 0; i < 12; i++) {
    await sleep(500)
    samples.push(await info())
  }
  const hlsNet = Object.entries(net.reduce((a, s) => { a[s] = (a[s] ?? 0) + 1; return a }, {}))
  console.log(`\n=== ${pick.site} · ${pick.host} · 房间 ${code} · seed=${made.status} ===`)
  console.log('采样：', samples.map(s => (s ? `${s.paused ? 'P' : '>'}${s.t}/rs${s.rs}${s.err ? '/e' + s.err : ''}` : 'null')).join(' '))
  console.log('接口：', hlsNet.map(([k, v]) => `${k}×${v}`).join(' | ') || 'none')
  await page.screenshot({ path: `shots/probe/hls-${pick.site}.png` }).catch(() => {})
  await ctx.close()
}

await br.close()
