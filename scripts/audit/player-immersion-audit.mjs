/**
 * 播放器沉浸式界面回归（1.8.13 · A3）
 *
 * 用真实房间接口 + 内置 36 秒纯色测试视频，覆盖播放器的交互合同：
 * 1) 桌面：播放后控制条 4500ms 自动隐藏；鼠标移动唤醒；停在控制条上时不隐藏；
 *    鼠标离开后重新计时隐藏；M 键与方向键唤醒；暂停时常驻；表情浮层避开字幕带；
 *    投屏连接后显示常驻状态条并跟随控制条显隐。
 * 2) 手机竖屏：叠加式控制条自动隐藏，单击画面唤醒不误触暂停，唤醒后可点击暂停。
 * 3) 手机横屏：叠加式控制条自动隐藏，单击画面唤醒不误触暂停/快进；进入全屏不裁切，CSS 带横屏安全区。
 * 4) 双端：进度条出现 TA 的位置点；同帧时淡出；TA 暂停时变为暂停态。
 *
 * 用法：
 *   BASE=https://only-us-lite.pages.dev CHROME_PATH=/usr/local/bin/chromium node scripts/audit/player-immersion-audit.mjs
 *   本地预览（API 走生产）：
 *   BASE=http://127.0.0.1:4173 API_BASE=https://only-us-lite.pages.dev CHROME_PATH=/usr/local/bin/chromium node scripts/audit/player-immersion-audit.mjs
 */
import { chromium } from 'playwright-core'
import { mkdirSync } from 'node:fs'

const BASE = (process.env.BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const API_BASE = (process.env.API_BASE || BASE).replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const SHOTS = process.env.SHOTS || 'shots/player-immersion'
const TAG = process.env.TAG || 'prod'
const CONTROLS_HIDE_MS = 4500
const WEBM_B64 =
  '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3PD/uDM+rscP7mxzi2Qwo8yBD6CAsAUAnQEqoABaAABHCIWFiJmEiAICAnWqAgZ5k+CGqpNdxDqqTXcQ6qk13EOqpNdxDqqTXcQYAP7+3PD/uDM+rscP7mxzi2Qwo8yBE4iAsAUAnQEqoABaAABHCIWFiJmEiAICAnWqAgZ5k+CGqpNdxDqqTXcQ6qk13EOqpNdxDqqTXcQYAP7+3PD/uDM+rscP7mxzi2QwH0O2dUHY54J1MKPMgQAAgLAFAJ0BKqAAWgAARwiFhYiZhIgCAgJ1qgIGeZPghqqTXcQ6qk13EOqpNdxDqqTXcQ6qk13EGAD+/tzw/7gzPq7HD+5sc4tkMKPMgQPogLAFAJ0BKqAAWgAARwiFhYiZhIgCAgJ1qgIGeZPghqqTXcQ6qk13EOqpNdxDqqTXcQ6qk13EGAD+/tzw/7gzPq7HD+5sc4tkMKPMgQfQgLAFAJ0BKqAAWgAARwiFhYiZhIgCAgJ1qgIGeZPghqqTXcQ6qk13EOqpNdxDqqTXcQ6qk13EGAD+/tzw/7gzPq7HD+5sc4tkMKPMgQu4gLAFAJ0BKqAAWgAARwiFhYiZhIgCAgJ1qgIGeZPghqqTXcQ6qk13EOqpNdxDqqTXcQ6qk13EGAD+/tzw/7gzPq7HD+5sc4tkMKPMgQ+ggLAFAJ0BKqAAWgAARwiFhYiZhIgCAgJ1qgIGeZPghqqTXcQ6qk13EOqpNdxDqqTXcQ6qk13EGAD+/tzw/7gzPq7HD+5sc4tkMKPMgROIgLAFAJ0BKqAAWgAARwiFhYiZhIgCAgJ1qgIGeZPghqqTXcQ6qk13EOqpNdxDqqTXcQ6qk13EGAD+/tzw/7gzPq7HD+5sc4tkMBxTu2tCk7uPs4EAt4r3gQHxggHC8IEDu5CzggPot4r3gQHxggHC8IFEu5CzggfQt4r3gQHxggHC8IGPu5Czggu4t4r3gQHxggHC8IHdu5Gzgg+gt4v3gQHxggHC8IIBK7uRs4ITiLeL94EB8YIBwvCCAXm7kLOCF3C3iveBAfGCA4/wgQS7kLOCG1i3iveBAfGCA4/wgVK7kLOCH0C3iveBAfGCA4/wgaC7kLOCIyi3iveBAfGCA4/wge67kbOCJxC3i/eBAfGCA4/wggE8u5Gzgir4t4v3gQHxggOP8IIBiruQs4Iu4LeK94EB8YIFbfCBBLuQs4IyyLeK94EB8YIFbfCBUruQs4I2sLeK94EB8YIFbfCBoLuQs4I6mLeK94EB8YIFbfCB7ruRs4I+gLeL94EB8YIFbfCCATy7kbOCQmi3i/eBAfGCBW3wggGKu5CzgkZQt4r3gQHxggdL8IEEu5Czgko4t4r3gQHxggdL8IFSu5Czgk4gt4r3gQHxggdL8IGgu5CzglIIt4r3gQHxggdL8IHuu5GzglXwt4v3gQHxggdL8IIBPLuRs4JZ2LeL94EB8YIHS/CCAYq7kLOCXcC3iveBAfGCCSnwgQS7kLOCYai3iveBAfGCCSnwgVK7kLOCZZC3iveBAfGCCSnwgaC7kLOCaXi3iveBAfGCCSnwge67kbOCbWC3i/eBAfGCCSnwggE8u5GzgnFIt4v3gQHxggkp8IIBiruQs4J1MLeK94EB8YILB/CBBLuQs4J5GLeK94EB8YILB/CBUruQs4J9ALeK94EB8YILB/CBoLuQs4KA6LeK94EB8YILB/CB7ruRs4KE0LeL94EB8YILB/CCATy7kbOCiLi3i/eBAfGCCwfwggGK'
const WEBM = Buffer.from(WEBM_B64, 'base64')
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
    filmId: 'player-immersion-probe',
    sourceId: 'player-immersion-probe',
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

async function openRoomPage(browser, code, { clientId, viewport, isMobile = false, host = false, castStub = false }) {
  const ctx = await browser.newContext({
    viewport,
    isMobile,
    hasTouch: isMobile,
    serviceWorkers: 'block',
  })
  if (castStub) {
    await ctx.addInitScript(() => {
      const listeners = new Map()
      const remote = {
        state: 'disconnected',
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set())
          listeners.get(type).add(fn)
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn)
        },
        async prompt() {
          this.state = 'connected'
          for (const fn of listeners.get('connect') ?? []) fn()
        },
      }
      Object.defineProperty(HTMLVideoElement.prototype, 'remote', {
        configurable: true,
        get: () => remote,
      })
    })
  }
  const page = await ctx.newPage()
  const pageErrors = []
  const badApi = []
  page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 180)))
  page.on('response', r => {
    try {
      const u = new URL(r.url())
      if (u.pathname.startsWith('/api/') && r.status() >= 400) badApi.push(`${r.status()} ${u.pathname}`)
    } catch {
      /* 忽略非标准 URL */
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
  await page.route(/\/__immersion-test\.webm/, async route => {
    const range = route.request().headers()['range'] || ''
    const match = /^bytes=(\d*)-(\d*)/.exec(range)
    if (match) {
      const start = match[1] ? Number(match[1]) : 0
      const end = match[2] ? Math.min(Number(match[2]), WEBM.length - 1) : WEBM.length - 1
      if (!Number.isFinite(start) || start > end || start >= WEBM.length) {
        await route.fulfill({
          status: 416,
          headers: { 'Content-Range': `bytes */${WEBM.length}` },
          body: '',
        })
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

  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.player-shell', { timeout: 15000 })
  await page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && v.readyState >= 1)
  }, null, { timeout: 15000 }).catch(() => {})
  return { ctx, page, pageErrors, badApi }
}

const controlsState = page => page.evaluate(() => {
  const shell = document.querySelector('.player-shell')
  const controls = document.querySelector('.player-controls')
  if (!shell || !controls) return null
  const cs = getComputedStyle(controls)
  const r = controls.getBoundingClientRect()
  return {
    shellHidden: shell.classList.contains('is-controls-hidden'),
    isVisible: controls.classList.contains('is-visible'),
    opacity: Number(cs.opacity),
    pointerEvents: cs.pointerEvents,
    rect: { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) },
  }
})

const videoState = page => page.evaluate(() => {
  const v = document.querySelector('video')
  return v ? { paused: v.paused, time: v.currentTime, muted: v.muted, readyState: v.readyState, duration: v.duration } : null
})

async function startPlaying(page) {
  await page.keyboard.press('k')
  const deadline = Date.now() + 7000
  while (Date.now() < deadline) {
    const v = await videoState(page)
    if (v && !v.paused && v.time > 0.25) return v
    await sleep(150)
  }
  return videoState(page)
}

async function waitControlsHidden(page, timeout = CONTROLS_HIDE_MS + 2600) {
  const started = Date.now()
  try {
    await page.waitForFunction(
      () => !document.querySelector('.player-controls')?.classList.contains('is-visible'),
      null,
      { timeout },
    )
  } catch {
    /* 交给调用方断言 */
  }
  return Date.now() - started
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

try {
  /* ---------------- 1) 桌面：4520ms 自动隐藏 + 鼠标/键盘唤醒 + 悬停驻留 + 表情/投屏 ---------------- */
  {
    const label = 'desktop'
    console.log(`\n=== ${label} ===`)
    const code = randCode()
    const clientId = `immersion-desktop-${Date.now().toString(36)}`
    const videoUrl = `${BASE}/__immersion-test.webm?case=${code}`
    await seedRoom(code, clientId, videoUrl)
    const { ctx, page, pageErrors, badApi } = await openRoomPage(br, code, {
      clientId,
      viewport: { width: 1440, height: 900 },
      host: true,
      castStub: true,
    })

    const startedAt = Date.now()
    const v0 = await startPlaying(page)
    check(`${label} 测试视频进入播放`, v0 && !v0.paused && v0.time > 0.25, JSON.stringify(v0))

    const hideWait = await waitControlsHidden(page)
    await sleep(320)
    const hidden = await controlsState(page)
    const elapsed = Date.now() - startedAt
    check(
      `${label} 播放后 ${CONTROLS_HIDE_MS}ms 自动隐藏控制条`,
      elapsed >= CONTROLS_HIDE_MS - 200 && elapsed <= CONTROLS_HIDE_MS + 2800 && hideWait >= CONTROLS_HIDE_MS - 400 && hidden && !hidden.isVisible && hidden.opacity <= 0.05,
      `elapsed=${elapsed}ms · hideWait=${hideWait}ms · opacity=${hidden?.opacity} · visible=${hidden?.isVisible}`,
    )
    check(`${label} 隐藏后控制条不挡点击且光标隐藏`, hidden?.pointerEvents === 'none' && hidden?.shellHidden, `pe=${hidden?.pointerEvents} · shellHidden=${hidden?.shellHidden}`)
    await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-controls-hidden.png` })

    await page.mouse.move(720, 360)
    await sleep(350)
    const woke = await controlsState(page)
    check(`${label} 鼠标移动唤醒控制条`, woke?.isVisible && woke.opacity > 0.9, `visible=${woke?.isVisible} · opacity=${woke?.opacity}`)
    await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-controls-visible.png` })

    const bar = await page.locator('.player-bar').boundingBox()
    if (bar) await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2)
    await sleep(4800)
    const hovered = await controlsState(page)
    check(`${label} 鼠标停在控制条上时不自动隐藏`, hovered?.isVisible && hovered.opacity > 0.9, `visible=${hovered?.isVisible} · opacity=${hovered?.opacity}`)

    const shellBox = await page.locator('.player-shell').boundingBox()
    if (shellBox) await page.mouse.move(shellBox.x + 30, shellBox.y + 30)
    await sleep(300)
    await waitControlsHidden(page)
    await sleep(320)
    const afterLeave = await controlsState(page)
    check(`${label} 鼠标离开控制条后重新计时并隐藏`, afterLeave && !afterLeave.isVisible && afterLeave.opacity <= 0.05, `visible=${afterLeave?.isVisible} · opacity=${afterLeave?.opacity}`)

    await page.keyboard.press('m')
    await sleep(300)
    const afterMuteKey = await controlsState(page)
    const mutedVideo = await videoState(page)
    check(`${label} M 键静音同时唤醒控制条`, afterMuteKey?.isVisible && afterMuteKey.opacity > 0.9 && mutedVideo?.muted === true, `visible=${afterMuteKey?.isVisible} · muted=${mutedVideo?.muted}`)
    await page.keyboard.press('m')

    await waitControlsHidden(page)
    await sleep(260)
    const beforeSeek = await videoState(page)
    await page.keyboard.press('ArrowRight')
    await sleep(350)
    const afterSeek = await controlsState(page)
    const seekedVideo = await videoState(page)
    check(
      `${label} 方向键跳转并唤醒控制条`,
      afterSeek?.isVisible && seekedVideo && beforeSeek && seekedVideo.time >= beforeSeek.time + 4,
      `visible=${afterSeek?.isVisible} · ${beforeSeek?.time?.toFixed(2)} → ${seekedVideo?.time?.toFixed(2)}`,
    )

    await page.keyboard.press('Space')
    await sleep(350)
    const paused0 = await videoState(page)
    check(`${label} 空格暂停生效`, paused0?.paused === true, JSON.stringify(paused0))
    await sleep(5000)
    const pausedHold = await controlsState(page)
    check(`${label} 暂停时控制条保持可见`, pausedHold?.isVisible && pausedHold.opacity > 0.9, `visible=${pausedHold?.isVisible} · opacity=${pausedHold?.opacity}`)

    await page.keyboard.press('1')
    await sleep(350)
    const reaction = await page.evaluate(() => {
      const bubble = document.querySelector('.reaction-bubble')
      const video = document.querySelector('.player-video')
      const controls = document.querySelector('.player-controls')
      if (!bubble || !video || !controls) return null
      const b = bubble.getBoundingClientRect()
      const v = video.getBoundingClientRect()
      const c = controls.getBoundingClientRect()
      return {
        text: bubble.innerText.replace(/\s+/g, ' ').trim(),
        bubble: { top: Math.round(b.top), bottom: Math.round(b.bottom), centerY: Math.round(b.top + b.height / 2) },
        video: { top: Math.round(v.top), bottom: Math.round(v.bottom), height: Math.round(v.height) },
        controlsTop: Math.round(c.top),
      }
    })
    const subtitleTop = reaction ? reaction.video.top + reaction.video.height * 0.82 : 0
    check(
      `${label} 表情浮层避开底部字幕带与控制条`,
      Boolean(reaction) && reaction.bubble.bottom <= subtitleTop && reaction.bubble.bottom <= reaction.controlsTop - 4,
      reaction ? `bubbleBottom=${reaction.bubble.bottom} · subtitleTop=${Math.round(subtitleTop)} · controlsTop=${reaction.controlsTop}` : '无气泡',
    )
    await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-reaction.png` })

    const castBtn = page.locator('.cast-btn')
    const castExists = await castBtn.count()
    if (castExists) {
      await castBtn.click()
      await sleep(600)
      const chip = await page.evaluate(() => {
        const el = document.querySelector('.player-cast-chip')
        if (!el) return null
        const cs = getComputedStyle(el)
        return { text: el.innerText.replace(/\s+/g, ' ').trim(), opacity: Number(cs.opacity), visible: el.classList.contains('is-visible') }
      })
      check(`${label} 投屏连接后显示同步状态条`, Boolean(chip) && chip.visible && chip.opacity > 0.5 && chip.text.includes('已投到电视') && chip.text.includes('同步继续'), JSON.stringify(chip))
      await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-cast.png` })
    } else {
      check(`${label} 投屏连接后显示同步状态条`, false, '未找到投屏按钮（cast stub 未生效）')
    }

    check(`${label} 无页面报错/接口错误`, pageErrors.length === 0 && badApi.length === 0, [...pageErrors, ...badApi].slice(0, 3).join(' | ') || 'clean')
    await ctx.close().catch(() => {})
    await postRoom(code, { clientId, dissolve: true }).catch(() => {})
  }

  /* ---------------- 2) 手机竖屏：叠加控制条自动隐藏 + 单击唤醒不误触 + 唤醒后可点暂停 ---------------- */
  {
    const label = 'mobile-portrait'
    console.log(`\n=== ${label} ===`)
    const code = randCode()
    const clientId = `immersion-mp-${Date.now().toString(36)}`
    const videoUrl = `${BASE}/__immersion-test.webm?case=${code}`
    await seedRoom(code, clientId, videoUrl)
    const { ctx, page, pageErrors, badApi } = await openRoomPage(br, code, {
      clientId,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      host: true,
    })

    const v0 = await startPlaying(page)
    check(`${label} 测试视频进入播放`, v0 && !v0.paused && v0.time > 0.25, JSON.stringify(v0))
    await waitControlsHidden(page)
    await sleep(320)
    const hidden = await controlsState(page)
    check(
      `${label} 竖屏播放后控制条自动隐藏且不挡画面`,
      hidden && !hidden.isVisible && hidden.opacity <= 0.05 && hidden.pointerEvents === 'none',
      `visible=${hidden?.isVisible} · opacity=${hidden?.opacity} · pe=${hidden?.pointerEvents}`,
    )

    const shellBox = await page.locator('.player-shell').boundingBox()
    const tapX = shellBox ? shellBox.x + shellBox.width / 2 : 195
    const tapY = shellBox ? shellBox.y + shellBox.height / 2 : 140
    const beforeTap = await videoState(page)
    await page.touchscreen.tap(tapX, tapY)
    await sleep(350)
    const woke = await controlsState(page)
    const afterTap = await videoState(page)
    check(
      `${label} 单击画面唤醒控制条且不误触暂停`,
      woke?.isVisible && woke.opacity > 0.9 && afterTap && !afterTap.paused && Math.abs(afterTap.time - beforeTap.time) < 2.5,
      `visible=${woke?.isVisible} · opacity=${woke?.opacity} · paused=${afterTap?.paused} · dt=${((afterTap?.time ?? 0) - (beforeTap?.time ?? 0)).toFixed(2)}`,
    )
    const insideShell = await page.evaluate(() => {
      const shell = document.querySelector('.player-shell')
      const controls = document.querySelector('.player-controls')
      if (!shell || !controls) return null
      const s = shell.getBoundingClientRect()
      const c = controls.getBoundingClientRect()
      return {
        inside: c.top >= s.top - 1 && c.bottom <= s.bottom + 1 && c.left >= s.left - 1 && c.right <= s.right + 1,
        shell: { top: Math.round(s.top), bottom: Math.round(s.bottom) },
        controls: { top: Math.round(c.top), bottom: Math.round(c.bottom) },
      }
    })
    check(`${label} 竖屏控制条完整落在画面卡片内`, Boolean(insideShell?.inside), JSON.stringify(insideShell))
    await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-awake.png` })

    await page.locator('.player-controls .play-btn').click({ timeout: 2500 }).catch(() => {})
    await sleep(400)
    const v1 = await videoState(page)
    check(`${label} 唤醒后点击暂停按钮真实生效`, v1?.paused === true, JSON.stringify(v1))

    check(`${label} 无页面报错/接口错误`, pageErrors.length === 0 && badApi.length === 0, [...pageErrors, ...badApi].slice(0, 3).join(' | ') || 'clean')
    await ctx.close().catch(() => {})
    await postRoom(code, { clientId, dissolve: true }).catch(() => {})
  }

  /* ---------------- 3) 手机横屏：触摸唤醒 + 单击不误触 + 全屏安全区 ---------------- */
  {
    const label = 'mobile-landscape'
    console.log(`\n=== ${label} ===`)
    const code = randCode()
    const clientId = `immersion-ml-${Date.now().toString(36)}`
    const videoUrl = `${BASE}/__immersion-test.webm?case=${code}`
    await seedRoom(code, clientId, videoUrl)
    const { ctx, page, pageErrors, badApi } = await openRoomPage(br, code, {
      clientId,
      viewport: { width: 844, height: 390 },
      isMobile: true,
      host: true,
    })

    const v0 = await startPlaying(page)
    check(`${label} 测试视频进入播放`, v0 && !v0.paused && v0.time > 0.25, JSON.stringify(v0))
    await waitControlsHidden(page)
    await sleep(320)
    const hidden = await controlsState(page)
    check(`${label} 横屏播放后控制条自动隐藏`, hidden && !hidden.isVisible && hidden.opacity <= 0.05, `visible=${hidden?.isVisible} · opacity=${hidden?.opacity}`)

    const beforeTap = await videoState(page)
    await page.touchscreen.tap(422, 175)
    await sleep(350)
    const woke = await controlsState(page)
    const afterTap = await videoState(page)
    check(
      `${label} 单击画面唤醒控制条且不误触暂停/跳转`,
      woke?.isVisible && woke.opacity > 0.9 && afterTap && !afterTap.paused && Math.abs(afterTap.time - beforeTap.time) < 2.5,
      `visible=${woke?.isVisible} · paused=${afterTap?.paused} · dt=${(afterTap.time - beforeTap.time).toFixed(2)}`,
    )

    const fsBtn = page.locator('.fullscreen-btn')
    await fsBtn.click({ timeout: 3000 }).catch(() => {})
    await sleep(450)
    const fs = await page.evaluate(() => {
      const shell = document.querySelector('.player-shell')
      const controls = document.querySelector('.player-controls')
      if (!shell || !controls) return null
      const c = controls.getBoundingClientRect()
      return {
        active: Boolean(document.fullscreenElement || document.webkitFullscreenElement),
        controls: { left: Math.round(c.left), right: Math.round(c.right), bottom: Math.round(c.bottom) },
        viewport: { w: window.innerWidth, h: window.innerHeight },
      }
    })
    check(
      `${label} 横屏全屏后控制条完整落在视口内`,
      Boolean(fs?.active) && fs.controls.left >= 0 && fs.controls.right <= fs.viewport.w + 1 && fs.controls.bottom <= fs.viewport.h + 1,
      JSON.stringify(fs),
    )
    await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-fullscreen.png` }).catch(() => {})
    await page.keyboard.press('Escape').catch(() => {})

    const css = await page.evaluate(async () => {
      const hrefs = [...document.querySelectorAll('link[rel="stylesheet"]')].map(l => l.href).filter(Boolean)
      const parts = await Promise.all(hrefs.map(h => fetch(h).then(r => r.text()).catch(() => '')))
      return parts.join('\n')
    })
    const safeControls = /\.player-shell:fullscreen\s+\.player-controls[^{]*\{[^}]*safe-area-inset-left[^}]*safe-area-inset-right/s.test(css)
    const safeTopbar = /\.player-shell:fullscreen\s+\.player-topbar[^{]*\{[^}]*safe-area-inset-top/s.test(css)
    check(`${label} 全屏控制条与顶栏带横屏/刘海安全区规则`, safeControls && safeTopbar, `controls=${safeControls} · topbar=${safeTopbar}`)

    check(`${label} 无页面报错/接口错误`, pageErrors.length === 0 && badApi.length === 0, [...pageErrors, ...badApi].slice(0, 3).join(' | ') || 'clean')
    await ctx.close().catch(() => {})
    await postRoom(code, { clientId, dissolve: true }).catch(() => {})
  }

  /* ---------------- 4) 双端：进度条 TA 位置点（同位淡出 / TA 暂停变空心） ---------------- */
  {
    const label = 'partner-dot'
    console.log(`\n=== ${label} ===`)
    const code = randCode()
    const clientA = `immersion-a-${Date.now().toString(36)}`
    const clientB = `immersion-b-${Date.now().toString(36)}`
    const videoUrl = `${BASE}/__immersion-test.webm?case=${code}`
    await seedRoom(code, clientA, videoUrl)
    const a = await openRoomPage(br, code, {
      clientId: clientA,
      viewport: { width: 1280, height: 820 },
      host: true,
    })
    // 两端都在暂停状态就位后再由 A 起播，覆盖「同一帧的两端」这个位置点合同；
    // 不在这里测「播放中后加入」的首次对齐（那是房间同步链路的事）。
    const b = await openRoomPage(br, code, {
      clientId: clientB,
      viewport: { width: 1280, height: 820 },
    })
    await sleep(400)
    await startPlaying(a.page)
    await b.page.waitForFunction(() => {
      const v = document.querySelector('video')
      return Boolean(v && !v.paused && v.readyState >= 2)
    }, null, { timeout: 10000 }).catch(async () => {
      await startPlaying(b.page)
    })

    let dot = null
    try {
      await a.page.waitForSelector('.peer-dot', { timeout: 9000 })
      await a.page.waitForFunction(() => document.querySelector('.peer-dot')?.classList.contains('is-together'), null, { timeout: 9000 }).catch(() => {})
      // 位置点透明度有 0.2s 过渡，等动画落定再读 computed style。
      await sleep(320)
      dot = await a.page.evaluate(() => {
        const el = document.querySelector('.peer-dot')
        const scrub = document.querySelector('.scrub-inner')
        if (!el || !scrub) return null
        const r = el.getBoundingClientRect()
        const s = scrub.getBoundingClientRect()
        return {
          cls: el.className,
          title: el.getAttribute('title') || '',
          opacity: Number(getComputedStyle(el).opacity),
          withinTrack: r.left >= s.left && r.right <= s.right,
          localTime: Number(document.querySelector('video')?.currentTime?.toFixed(2) ?? -1),
        }
      })
    } catch {
      /* 下方断言给出失败详情 */
    }
    const peerTimes = await Promise.all([
      a.page.evaluate(() => Number(document.querySelector('video')?.currentTime?.toFixed(2) ?? -1)),
      b.page.evaluate(() => Number(document.querySelector('video')?.currentTime?.toFixed(2) ?? -1)),
    ]).catch(() => [-1, -1])
    check(
      `${label} 进度条显示 TA 的位置点，同帧时淡出`,
      Boolean(dot) && dot.cls.includes('is-together') && dot.opacity > 0 && dot.opacity <= 0.35 && dot.withinTrack,
      `${JSON.stringify(dot)} · A/B=${peerTimes[0]}/${peerTimes[1]}`,
    )
    await a.page.screenshot({ path: `${SHOTS}/${TAG}-${label}-together.png` }).catch(() => {})

    await b.page.keyboard.press('Space')
    let pausedDot = null
    try {
      await a.page.waitForFunction(() => {
        const v = document.querySelector('video')
        const el = document.querySelector('.peer-dot')
        return Boolean(v?.paused && el?.classList.contains('is-paused'))
      }, null, { timeout: 8000 })
      await sleep(320)
      pausedDot = await a.page.evaluate(() => {
        const el = document.querySelector('.peer-dot')
        if (!el) return null
        return { cls: el.className, opacity: Number(getComputedStyle(el).opacity), title: el.getAttribute('title') || '' }
      })
    } catch {
      /* 下方断言给出失败详情 */
    }
    check(
      `${label} TA 暂停后位置点切为暂停态`,
      Boolean(pausedDot) && pausedDot.cls.includes('is-paused') && !pausedDot.cls.includes('is-together') && pausedDot.opacity >= 0.45,
      JSON.stringify(pausedDot),
    )
    await a.page.screenshot({ path: `${SHOTS}/${TAG}-${label}-paused.png` }).catch(() => {})

    check(
      `${label} 无页面报错/接口错误`,
      a.pageErrors.length === 0 && a.badApi.length === 0 && b.pageErrors.length === 0 && b.badApi.length === 0,
      [...a.pageErrors, ...a.badApi, ...b.pageErrors, ...b.badApi].slice(0, 3).join(' | ') || 'clean',
    )
    await a.ctx.close().catch(() => {})
    await b.ctx.close().catch(() => {})
    await postRoom(code, { clientId: clientA, dissolve: true }).catch(() => {})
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