/**
 * 双端同房播放 60 秒，量「谁在制造卡顿」：
 * - waiting 次数与总时长
 * - 硬 seek 次数（currentTime 被直接赋值）
 * - 每秒缓冲余量、readyState
 * - 两端进度差
 *
 * 用真实 CMS 片源（签名代理地址）作为房间视频源，A/B 两端都进房。
 * 用法：node scripts/audit/two-client-stall.mjs 75
 */
import { chromium } from 'playwright-core'

const BASE = process.env.BENCH_BASE || 'https://only-us-lite.pages.dev'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const SECONDS = Number(process.argv[2] || 60)

const sleep = ms => new Promise(r => setTimeout(r, ms))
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
  const r = await fetch(BASE + path, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
  return { status: r.status, text: await r.text() }
}

async function pickVideo() {
  const search = JSON.parse((await get(`/api/cms/search?wd=${encodeURIComponent('流浪地球')}`)).text)
  const film = (search.films || []).find(f => (f.lines || []).length >= 2)
  // 两条不同域名：房间带上线路清单，B 端才有备用线可切（真机就是这个路径）。
  const picked = []
  for (const line of film.lines) {
    const ep = (line.episodes || [])[0]
    if (!ep?.proxy) continue
    const host = new URL(ep.url).hostname
    if (picked.some(item => item.host === host)) continue
    picked.push({
      host,
      url: `${BASE}${ep.proxy}`,
      name: `${line.sourceName} / ${ep.name}`,
      lineId: line.id,
    })
    if (picked.length === 2) break
  }
  if (!picked.length) throw new Error('没有签名代理片源')
  return {
    url: picked[0].url,
    name: picked[0].name,
    sourceList: picked.map(item => ({ id: `cms-${item.lineId}-e1`, name: item.name, url: item.url })),
    sourceId: `cms-${picked[0].lineId}-e1`,
  }
}

async function main() {
  const video = await pickVideo()
  console.log(`片源：${video.name}`)
  const code = randCode()
  const seedId = `probe-seed-${Date.now().toString(36)}`
  const state = {
    url: video.url,
    filmId: 'cms-probe-film',
    sourceId: video.sourceId,
    sourceList: video.sourceList,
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
  console.log(`房间 ${code} 建好（${made.status}）`)

  const browser = await chromium.launch({
    executablePath: CHROME,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  })

  const instrument = () => {
    window.__m = { waiting: 0, waitMs: 0, seeks: 0, seekTargets: [], samples: [], errors: [] }
    let waitingAt = 0
    const attach = () => {
      const v = document.querySelector('video')
      if (!v) return setTimeout(attach, 300)
      window.__v = v
      v.addEventListener('waiting', () => {
        window.__m.waiting++
        waitingAt = performance.now()
      })
      v.addEventListener('playing', () => {
        if (waitingAt) {
          window.__m.waitMs += Math.round(performance.now() - waitingAt)
          waitingAt = 0
        }
      })
      v.addEventListener('seeking', () => {
        window.__m.seeks++
        window.__m.seekTargets.push(Math.round(v.currentTime * 10) / 10)
      })
      setInterval(() => {
        const b = v.buffered
        let ahead = 0
        for (let i = 0; i < b.length; i++) {
          if (b.start(i) <= v.currentTime + 0.5 && b.end(i) >= v.currentTime) ahead = b.end(i) - v.currentTime
        }
        window.__m.samples.push({
          t: Math.round(v.currentTime * 10) / 10,
          ahead: Math.round(ahead * 10) / 10,
          rs: v.readyState,
          paused: v.paused,
        })
      }, 1000)
    }
    attach()
  }

  const open = async tag => {
    const context = await browser.newContext({ viewport: { width: 900, height: 600 } })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(String(e?.message ?? e).slice(0, 120)))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)) })
    await page.addInitScript(instrument)
    await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
    return { tag, page, context, errors }
  }

  const A = await open('A')
  await sleep(2500)
  const B = await open('B')
  await sleep(4000)

  for (const p of [A, B]) {
    const playing = await p.page.evaluate(async () => {
      const v = document.querySelector('video')
      if (!v) return 'no-video'
      if (v.paused) {
        try {
          await v.play()
        } catch (e) {
          return 'blocked:' + String(e?.message ?? e).slice(0, 60)
        }
      }
      return `ready=${v.readyState} t=${v.currentTime.toFixed(1)}`
    })
    console.log(`${p.tag} 起播：${playing}`)
  }

  await sleep(SECONDS * 1000)

  for (const p of [A, B]) {
    const m = await p.page.evaluate(() => {
      const v = document.querySelector('video')
      return { ...window.__m, now: v ? { t: Math.round(v.currentTime * 10) / 10, paused: v.paused, rs: v.readyState, dur: v.duration } : null }
    })
    const aheads = m.samples.map(s => s.ahead)
    const minAhead = aheads.length ? Math.min(...aheads) : null
    const zero = aheads.filter(x => x === 0).length
    console.log(`\n${p.tag}：waiting ${m.waiting} 次 / ${m.waitMs}ms｜seeking ${m.seeks} 次｜缓冲最低 ${minAhead}s｜0 缓冲秒数 ${zero}/${aheads.length}｜页面错误 ${p.errors.length}`)
    console.log(`  seek 目标：${m.seekTargets.slice(0, 12).join(', ')}`)
    console.log(`  时间线：${m.samples.filter((_, i) => i % 5 === 0).map(s => `${s.t}(${s.ahead}s,rs${s.rs}${s.paused ? ',paused' : ''})`).join(' → ')}`)
    if (p.errors.length) console.log(`  错误样例：${p.errors.slice(0, 3).join(' | ')}`)
  }

  await browser.close()
  await post(`/api/room/${code}`, { clientId: 'probe-end', leave: true, final: false }).catch(() => {})
}

main().catch(e => {
  console.error('FATAL', e.message)
  process.exitCode = 2
})
