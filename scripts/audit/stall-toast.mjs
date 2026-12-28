/**
 * 验证「播放中长缓冲 6 秒 → 换线提示」。
 * 用 CMS 真实片源建一个「在线片源」房间（filmId=cms-…），进房起播后拦掉 .ts 分片并跳到缓冲区末尾，
 * 断言 .player-stall-toast 出现且带「换一条线路」。
 * 用法：node scripts/audit/stall-toast.mjs
 */
import { chromium } from 'playwright-core'

const BASE = process.env.BENCH_BASE || 'https://only-us-lite.pages.dev'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const result = { ok: false, steps: [] }
const step = msg => { result.steps.push(msg); console.log(msg) }
const race = (p, ms, tag) => Promise.race([p, sleep(ms).then(() => `timeout:${tag}`)])
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}
async function post(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  return { status: r.status, text: await r.text() }
}
async function get(path) {
  const r = await fetch(BASE + path, { cache: 'no-store', signal: AbortSignal.timeout(20000) })
  return { status: r.status, text: await r.text() }
}

function episodeId(name) {
  const digits = name.match(/\d+/g)
  if (digits?.length) return digits.map(item => String(Number(item))).join('-')
  const text = name.replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）[\]【】_/|]+/g, '').toLowerCase()
  let hash = 5381
  for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0
  return `x${hash.toString(36)}`
}

async function pickFilm() {
  const query = process.env.FILM || '流浪地球'
  const data = JSON.parse((await get(`/api/cms/search?wd=${encodeURIComponent(query)}`)).text)
  const film = (data.films || []).find(f => (f.lines || []).filter(l => l.episodes?.length).length > 1)
  if (!film) throw new Error('没有多线路片源')
  const usable = film.lines.filter(l => l.episodes?.length)
  const episodeName = usable[0].episodes[0].name
  const sourceList = usable.map(l => ({
    id: l.id,
    name: l.sourceName,
    url: `${BASE}${l.episodes[0].proxy}`,
  }))
  return { film, sourceList, episodeName }
}

async function main() {
  const { film, sourceList, episodeName } = await pickFilm()
  step(`片源 ${film.name} 线路 ${sourceList.length}`)
  const code = randCode()
  const seedId = `probe-seed-${Date.now().toString(36)}`
  const state = {
    url: sourceList[0].url,
    filmId: `cms-${film.key}-${episodeId(episodeName)}`,
    title: film.name,
    sourceId: sourceList[0].id,
    sourceList,
    event: 'load',
    time: 20,
    paused: false,
    playbackRate: 1,
    by: seedId,
    clock: 500,
    seq: 1,
    ts: Date.now(),
  }
  const made = await post(`/api/room/${code}`, { clientId: seedId, create: true, state, presence: { ready: true, buffering: false } })
  await post(`/api/room/${code}`, { clientId: seedId, leave: true, final: false })
  step(`建房 ${made.status} ${code}`)

  const browser = await chromium.launch({
    executablePath: CHROME,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  })
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 25000 })
  await sleep(9000)
  const started = await race(page.evaluate(async () => {
    const v = document.querySelector('video')
    if (!v) return 'no-video'
    if (v.paused) {
      try { await v.play() } catch (e) { return 'blocked:' + String(e?.message ?? e).slice(0, 60) }
    }
    return `ready=${v.readyState} t=${v.currentTime.toFixed(1)}`
  }), 15000, 'play')
  step(`起播 ${started}`)
  await sleep(6000)

  let blocked = 0
  page.route('**/api/hls**', route => {
    const target = decodeURIComponent(new URL(route.request().url()).searchParams.get('url') || '')
    if (target.includes('.ts')) {
      // 挂住不返回：既不出数据也不报错，模拟「线路慢慢吞吞」，逼出真 waiting
      blocked++
      return
    }
    return route.continue()
  })
  step('挂起 .ts 分片')

  // 埋事件探针：记录 waiting/playing/pause/seeking 与 stall toast 出现时刻
  await page.evaluate(() => {
    const v = document.querySelector('video')
    window.__ev = []
    const mark = tag => window.__ev.push(`${Math.round(performance.now())} ${tag} t=${v.currentTime.toFixed(1)} rs=${v.readyState} paused=${v.paused}`)
    ;['waiting', 'playing', 'pause', 'seeking', 'seeked', 'canplay', 'stalled', 'error'].forEach(name => v.addEventListener(name, () => mark(name)))
    const obs = new MutationObserver(() => {
      const el = document.querySelector('.player-stall-toast')
      if (el && !window.__seen) {
        window.__seen = true
        window.__ev.push(`${Math.round(performance.now())} toast-in t=${v.currentTime.toFixed(1)}`)
      }
      const loading = document.querySelector('[class*="player-sourcing"], [class*="load-error"], .player-toast')
      if (loading && !window.__loadingSeen) {
        window.__loadingSeen = true
        window.__ev.push(`${Math.round(performance.now())} overlay:${loading.className.slice(0, 40)}`)
      }
    })
    obs.observe(document.body, { childList: true, subtree: true, attributes: true })
    window.__obs = obs
  })

  const jumped = await race(page.evaluate(() => {
    const v = document.querySelector('video')
    let end = 0
    for (let i = 0; i < v.buffered.length; i++) if (v.buffered.end(i) > end) end = v.buffered.end(i)
    if (!end) return 'no-buffer'
    v.currentTime = Math.max(v.currentTime + 0.5, end - 0.3)
    return `seek ${v.currentTime.toFixed(1)} / buffered-end ${end.toFixed(1)}`
  }), 10000, 'seek')
  step(jumped)
  await sleep(10000)

  const toast = await race(page.evaluate(() => {
    const el = document.querySelector('.player-stall-toast')
    const v = document.querySelector('video')
    if (!el) return { miss: true, video: v ? { paused: v.paused, rs: v.readyState, t: v.currentTime.toFixed(1) } : null }
    const btn = el.querySelector('button')
    return { text: el.textContent.trim().slice(0, 80), button: btn ? btn.textContent.trim() : null }
  }), 10000, 'toast')
  step(`toast ${JSON.stringify(toast)} 拦掉 ${blocked} 个分片`)
  const ev = await page.evaluate(() => window.__ev || []).catch(() => [])
  step(`事件 ${ev.join(' | ')}`)
  const dom = await page.evaluate(() => ({
    text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 300),
    swap: document.body.innerText.includes('换一条线路'),
    toasts: Array.from(document.querySelectorAll('.player-toast')).map(n => n.className),
  })).catch(() => null)
  step(`DOM ${JSON.stringify(dom)}`)
  result.ok = Boolean(toast && toast.button && toast.button.includes('换'))
  await race(page.screenshot({ path: 'shots/daily/stall-toast.png' }).catch(() => {}), 10000, 'shot')
  await race(page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {}), 5000, 'unroute')
  await race(browser.close().catch(() => {}), 8000, 'close')
}

main()
  .catch(e => { result.error = String(e?.message ?? e); process.exitCode = 2 })
  .finally(() => {
    console.log(JSON.stringify(result, null, 1))
    process.exit(result.ok ? 0 : result.error ? 2 : 1)
  })
setTimeout(() => { console.log(JSON.stringify({ ok: false, steps: result.steps, error: 'watchdog' })); process.exit(4) }, 150000).unref()
