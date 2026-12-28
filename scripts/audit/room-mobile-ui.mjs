/**
 * 房间移动端状态收口回归（1.8.9）
 *
 * 用真实生产接口建一间带延迟视频的房间（路由拦截图片响应，先挂起 3 秒），覆盖两段状态：
 * 1) 拉取片源中：手机顶栏必须单行不溢出；页面只显示加载层，不再同时叠「等 TA 进来」；
 *    加载/卡死时控制条退场（桌面与手机都一样）。
 * 2) 首帧就绪后：加载层消失，「等 TA 进来」卡片出现；手机上卡片不压住控制条。
 *
 * 用法：
 *   BASE=https://only-us-lite.pages.dev CHROME_PATH=/usr/local/bin/chromium node scripts/audit/room-mobile-ui.mjs
 */
import { chromium } from 'playwright-core'
import { mkdirSync } from 'node:fs'

const BASE = (process.env.BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const API_BASE = (process.env.API_BASE || BASE).replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const SHOTS = process.env.SHOTS || 'shots/room-mobile'
const TAG = process.env.TAG || 'prod'
const MP4_B64 = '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'
const MP4 = Buffer.from(MP4_B64, 'base64')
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

async function seedRoom(code, clientId, videoUrl) {
  const now = Date.now()
  const state = {
    url: videoUrl,
    filmId: 'room-mobile-ui-probe',
    sourceId: 'room-mobile-ui-probe',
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

function topbarMetrics() {
  const bar = document.querySelector('.room-page .room-bar')
  const kids = [...document.querySelectorAll('.room-page .room-bar > *')]
    .filter(el => el.getClientRects().length > 0)
    .map(el => {
      const r = el.getBoundingClientRect()
      return {
        cls: el.className,
        text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 12),
        left: Math.round(r.left),
        right: Math.round(r.right),
        centerY: Math.round(r.top + r.height / 2),
        width: Math.round(r.width),
      }
    })
  const centers = kids.map(k => k.centerY)
  return {
    barHeight: bar ? Math.round(bar.getBoundingClientRect().height) : 0,
    kids,
    rowSpread: centers.length ? Math.max(...centers) - Math.min(...centers) : 999,
    overflow: kids.some(k => k.left < 0 || k.right > window.innerWidth),
    dissolve: kids.some(k => String(k.cls).includes('room-dissolve')),
  }
}

function playerMetrics() {
  const visible = sel => {
    const el = document.querySelector(sel)
    if (!el) return { present: false, visible: false }
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return {
      present: true,
      visible: cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05 && r.width > 0 && r.height > 0,
      opacity: cs.opacity,
      pointerEvents: cs.pointerEvents,
      rect: { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) },
    }
  }
  const controls = document.querySelector('.player-controls')
  const card = document.querySelector('.solo-wait-card')
  const cs = controls ? getComputedStyle(controls) : null
  return {
    sourcing: visible('.player-sourcing'),
    soloLayer: visible('.solo-wait'),
    pauseVeil: visible('.pause-veil'),
    soloCard: card ? { ...visible('.solo-wait-card'), rect: { top: Math.round(card.getBoundingClientRect().top), bottom: Math.round(card.getBoundingClientRect().bottom) } } : { visible: false },
    controls: controls ? {
      opacity: cs.opacity,
      pointerEvents: cs.pointerEvents,
      rect: { top: Math.round(controls.getBoundingClientRect().top), bottom: Math.round(controls.getBoundingClientRect().bottom) },
    } : null,
  }
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

try {
  for (const [label, viewport, isMobile] of [['mobile', { width: 390, height: 844 }, true], ['desktop', { width: 1440, height: 900 }, false]]) {
    const code = randCode()
    const clientId = `probe-room-ui-${Date.now().toString(36)}-${label}`
    const videoUrl = `${BASE}/__room-test.mp4?case=${code}`
    await seedRoom(code, clientId, videoUrl)

    const ctx = await br.newContext({ viewport, isMobile, hasTouch: isMobile, serviceWorkers: 'block' })
    const page = await ctx.newPage()
    const pageErrors = []
    const badApi = []
    page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 160)))
    page.on('response', r => {
      const u = new URL(r.url())
      if (u.pathname.startsWith('/api/') && r.status() >= 400) badApi.push(`${r.status()} ${u.pathname}`)
    })
    await page.addInitScript(({ code, clientId }) => {
      sessionStorage.setItem('onlyus.lite.clientId', clientId)
      sessionStorage.setItem(`only-us-host-${code}`, '1')
    }, { code, clientId })

    let releaseVideo
    const gate = new Promise(resolve => { releaseVideo = resolve })
    let videoHits = 0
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
    await page.route(/\/__room-test\.mp4/, async route => {
      videoHits += 1
      await gate
      await route.fulfill({ status: 200, contentType: 'video/mp4', body: MP4 })
    })

    await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
    try {
      await page.waitForSelector('.player-sourcing', { state: 'visible', timeout: 8000 })
    } catch (e) {
      const dump = await page.evaluate(() => ({
        url: location.href,
        body: document.body.innerText.replace(/\s+/g, ' ').slice(0, 260),
        hasPlayer: Boolean(document.querySelector('.player-shell')),
        hasVideo: Boolean(document.querySelector('video')),
        videoState: (() => { const v = document.querySelector('video'); return v ? { src: v.currentSrc || v.src, rs: v.readyState, paused: v.paused, err: v.error?.code ?? null } : null })(),
        shellClass: document.querySelector('.player-shell')?.className ?? null,
        errors: window.__errors ?? null,
      })).catch(err => ({ evalError: String(err) }))
      console.log('DEBUG', label, JSON.stringify({ videoHits, badApi, pageErrors, dump }))
      await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-debug.png` }).catch(() => {})
      throw e
    }
    await sleep(250)

    const barLoading = await page.evaluate(topbarMetrics)
    const playLoading = await page.evaluate(playerMetrics)
    await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-room-loading.png` })

    check(`${label} 顶栏 5 项单行（含解散）`, barLoading.rowSpread <= 3 && barLoading.kids.length === 5 && barLoading.dissolve, `spread=${barLoading.rowSpread}px · kids=${barLoading.kids.length} · h=${barLoading.barHeight}px`)
    check(`${label} 顶栏不横向溢出`, !barLoading.overflow && barLoading.barHeight <= 76, `h=${barLoading.barHeight}px · overflow=${barLoading.overflow}`)
    check(`${label} 拉流中只显示加载层（不叠等 TA）`, playLoading.sourcing.visible && !playLoading.soloLayer.visible, `sourcing=${playLoading.sourcing.visible} · solo=${playLoading.soloLayer.visible}`)
    check(`${label} 拉流中控制条退场`, playLoading.controls?.opacity === '0' && playLoading.controls?.pointerEvents === 'none', `opacity=${playLoading.controls?.opacity} · pe=${playLoading.controls?.pointerEvents}`)
    check(`${label} 视频请求已发出`, videoHits > 0, `hits=${videoHits}`)

    releaseVideo()
    await page.waitForSelector('.player-sourcing', { state: 'detached', timeout: 12000 }).catch(() => {})
    await page.waitForSelector('.solo-wait', { state: 'visible', timeout: 12000 }).catch(() => {})
    await sleep(250)

    const barReady = await page.evaluate(topbarMetrics)
    const playReady = await page.evaluate(playerMetrics)
    await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-room-ready.png` })

    check(`${label} 首帧就绪后加载层消失、单人等待卡出现`, !playReady.sourcing.visible && playReady.soloLayer.visible, `sourcing=${playReady.sourcing.visible} · solo=${playReady.soloLayer.visible}`)
    check(`${label} 等待卡出现时不再叠已暂停小卡`, playReady.soloLayer.visible && !playReady.pauseVeil.visible, `solo=${playReady.soloLayer.visible} · pauseVeil=${playReady.pauseVeil.visible}`)
    check(`${label} 就绪后顶栏仍单行不溢出`, barReady.rowSpread <= 3 && !barReady.overflow, `spread=${barReady.rowSpread}px · h=${barReady.barHeight}px · overflow=${barReady.overflow}`)
    if (label === 'mobile') {
      const cardBottom = playReady.soloCard?.rect?.bottom ?? 0
      const controlsTop = playReady.controls?.rect?.top ?? 0
      check('mobile 等待卡不压住控制条', cardBottom > 0 && controlsTop > 0 && cardBottom <= controlsTop + 1, `cardBottom=${cardBottom} · controlsTop=${controlsTop}`)
    }
    check(`${label} 无页面报错/接口错误`, pageErrors.length === 0 && badApi.length === 0, [...pageErrors, ...badApi].slice(0, 3).join(' | ') || 'clean')

    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
    await ctx.close()
    await postRoom(code, { clientId, dissolve: true }).catch(() => {})
  }
} finally {
  await br.close()
}

const failed = results.filter(r => !r.ok)
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS`)
if (failed.length) {
  console.log('FAILED:')
  for (const f of failed) console.log(`- ${f.name} :: ${f.detail}`)
  process.exitCode = 1
}