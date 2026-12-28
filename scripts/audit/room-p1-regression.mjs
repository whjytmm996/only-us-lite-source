/**
 * 1.8.36 三条 P1 回归（本地预览 + 生产 API 实时通道，不部署）
 *
 * 覆盖：
 * 1) 鼠标点过播放器工具条后按空格，仍是播放/暂停，不会误触静音；Enter 与菜单空格原生行为保留；
 * 2) 后加入者被浏览器自动播放限制拦住停在「点击继续播放」时，房主顶栏显示「TA 待点播放」；
 *    B 点击继续后两端恢复播放且进度对齐；
 * 3) 首线 8 秒没首帧自动换线时，加载层说明「哪条没出帧、换到哪条」，提示可见不被遮挡，出帧后消失。
 *
 * 用法：
 *   BASE=http://127.0.0.1:4173 API_BASE=https://only-us-lite.pages.dev \
 *   CHROME_PATH=/usr/local/bin/chromium node scripts/audit/room-p1-regression.mjs
 */
import { chromium } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TEST_WEBM_B64 } from './lib/test-video.mjs'

const argv = process.argv.slice(2)
const argOf = (k, d) => {
  const i = argv.indexOf(k)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const BASE = (process.env.BASE || argOf('--base', 'https://only-us-lite.pages.dev')).replace(/\/$/, '')
const API_BASE = (process.env.API_BASE || BASE).replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const SHOTS = process.env.SHOTS || 'shots/room-p1-regression'
const OUT = process.env.OUT || argOf('--out', '')
const WEBM = Buffer.from(TEST_WEBM_B64, 'base64')
// 30 秒带音轨测试视频在运行时用 ffmpeg 生成；首次用到时再落盘。
let audioWebmCache = null
function getAudioWebm() {
  if (audioWebmCache) return audioWebmCache
  const dir = mkdtempSync(join(tmpdir(), 'only-us-p1-audio-'))
  const file = join(dir, 'audio.webm')
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x223344:s=160x90:r=10:d=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30',
    '-c:v', 'libvpx', '-b:v', '20k', '-c:a', 'libopus', '-b:a', '12k', '-shortest',
    file,
  ], { stdio: 'pipe' })
  audioWebmCache = readFileSync(file)
  return audioWebmCache
}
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

async function seedRoom(code, clientId, statePatch) {
  const now = Date.now()
  const state = {
    url: statePatch.url,
    filmId: statePatch.filmId || 'p1-regression',
    sourceId: statePatch.sourceId || 'p1-regression',
    event: 'pause',
    time: 0,
    paused: true,
    playbackRate: 1,
    by: clientId,
    clock: now,
    seq: 1,
    ts: now,
    ...(statePatch.sourceList ? { sourceList: statePatch.sourceList } : {}),
    ...(statePatch.filmTitle ? { title: statePatch.filmTitle } : {}),
  }
  const res = await postRoom(code, {
    clientId,
    create: true,
    state,
    presence: { ready: false, buffering: false },
  })
  if (res.status !== 200) throw new Error(`seed room failed ${res.status}: ${res.text.slice(0, 160)}`)
}

async function serveWebm(route, delayMs = 0, buf = WEBM) {
  if (delayMs > 0) await sleep(delayMs)
  const range = route.request().headers()['range'] || ''
  const match = /^bytes=(\d*)-(\d*)/.exec(range)
  if (match) {
    const start = match[1] ? Number(match[1]) : 0
    const end = match[2] ? Math.min(Number(match[2]), buf.length - 1) : buf.length - 1
    if (!Number.isFinite(start) || start > end || start >= buf.length) {
      await route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${buf.length}` }, body: '' })
      return
    }
    const chunk = buf.subarray(start, end + 1)
    await route.fulfill({
      status: 206,
      headers: {
        'Content-Type': 'video/webm',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${buf.length}`,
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
      'Content-Length': String(buf.length),
    },
    body: buf,
  })
}

async function openRoomPage(browser, code, { clientId, host = false, routes, dismissSolo = true, blockAutoplay = false, waitReady = true } = {}) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 820 },
    serviceWorkers: 'block',
  })
  const page = await ctx.newPage()
  const pageErrors = []
  const badApi = []
  page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 180)))
  page.on('response', r => {
    try {
      const u = new URL(r.url())
      if (u.pathname.startsWith('/api/') && r.status() >= 400) badApi.push(`${r.status()} ${u.pathname}`)
    } catch {
      /* 非标准 URL 忽略 */
    }
  })
  await page.addInitScript(({ code, clientId, host, blockAutoplay }) => {
    sessionStorage.setItem('onlyus.lite.clientId', clientId)
    if (host) sessionStorage.setItem(`only-us-host-${code}`, '1')
    if (blockAutoplay) {
      const orig = HTMLMediaElement.prototype.play
      let allowed = false
      window.addEventListener('pointerdown', () => { allowed = true }, true)
      window.addEventListener('keydown', () => { allowed = true }, true)
      HTMLMediaElement.prototype.play = function (...args) {
        if (!allowed) return Promise.reject(new DOMException('play blocked by policy', 'NotAllowedError'))
        return orig.apply(this, args)
      }
    }
  }, { code, clientId, host, blockAutoplay })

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
  if (routes) {
    await routes(page)
  } else {
    await page.route(/\/__p1-test\.webm/, route => serveWebm(route).catch(() => {}))
  }

  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.player-shell', { timeout: 15000 })
  if (waitReady) {
    await page.waitForFunction(() => {
      const v = document.querySelector('video')
      return Boolean(v && v.readyState >= 1)
    }, null, { timeout: 15000 }).catch(() => {})
  }
  if (dismissSolo) await page.locator('.solo-wait-dismiss').first().click({ timeout: 1500 }).catch(() => {})
  return { ctx, page, pageErrors, badApi }
}

const videoState = page => page.evaluate(() => {
  const v = document.querySelector('video')
  return v
    ? {
        paused: v.paused,
        muted: v.muted,
        time: Number(v.currentTime.toFixed(2)),
        readyState: v.readyState,
      }
    : null
})

async function startPlaying(page) {
  await page.keyboard.press('k')
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const v = await videoState(page)
    if (v && !v.paused && v.time > 0.2) return v
    await sleep(120)
  }
  return videoState(page)
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})
const brRestricted = await chromium.launch({
  executablePath: CHROME,
  ignoreDefaultArgs: ['--mute-audio'],
  args: ['--no-sandbox', '--autoplay-policy=document-user-activation-required'],
})

const rooms = []
let pageErrors = []
let badApi = []

try {
  console.log(`\n=== 1) 播放器工具条空格 / Enter / 菜单键 · BASE=${BASE} ===`)
  const codeA = randCode()
  rooms.push(codeA)
  const clientA = `p1-regression-a-${Date.now().toString(36)}`
  await seedRoom(codeA, clientA, { url: `${BASE}/__p1-test.webm?a=${codeA}` })
  const a = await openRoomPage(br, codeA, { clientId: clientA, host: true })
  pageErrors = pageErrors.concat(a.pageErrors.map(e => `A:${e}`))
  badApi = badApi.concat(a.badApi.map(e => `A:${e}`))
  await startPlaying(a.page)

  const mute = a.page.locator('.mute-btn')
  await a.page.locator('.player-shell').hover().catch(() => {})
  await mute.click({ timeout: 5000 })
  const afterMute = await videoState(a.page)
  const focusedAfterMute = await a.page.evaluate(() => document.activeElement?.className || '')
  await a.page.screenshot({ path: `${SHOTS}/space-after-mute.png` }).catch(() => {})
  check(
    '点静音：变静音且继续播放，焦点回到播放器外壳',
    afterMute?.muted === true && afterMute?.paused === false && String(focusedAfterMute).includes('player-shell'),
    `muted=${afterMute?.muted} paused=${afterMute?.paused} active=${focusedAfterMute}`,
  )

  await a.page.keyboard.press('Space')
  await sleep(450)
  const afterSpacePause = await videoState(a.page)
  check(
    '点过工具条后按空格：暂停且不会把静音切回来',
    afterSpacePause?.paused === true && afterSpacePause?.muted === true,
    `muted=${afterSpacePause?.muted} paused=${afterSpacePause?.paused}`,
  )

  await a.page.keyboard.press('Space')
  await sleep(450)
  const afterSpaceResume = await videoState(a.page)
  check(
    '再按空格：恢复播放且静音状态不变',
    afterSpaceResume?.paused === false && afterSpaceResume?.muted === true,
    `muted=${afterSpaceResume?.muted} paused=${afterSpaceResume?.paused}`,
  )

  // 键盘聚焦菜单触发器，空格应走按钮原生点击（打开菜单），不能变成暂停。
  await a.page.evaluate(() => document.querySelector('.reaction-trigger')?.focus())
  const pausedBeforeMenu = (await videoState(a.page))?.paused
  await a.page.keyboard.press('Space')
  await sleep(350)
  const menuOpen = await a.page.locator('#player-reaction-menu').isVisible().catch(() => false)
  const pausedAfterMenu = (await videoState(a.page))?.paused
  check(
    '键盘聚焦表情菜单触发器按空格：菜单打开，播放状态不变',
    menuOpen && pausedAfterMenu === pausedBeforeMenu,
    `menuOpen=${menuOpen} pausedBefore=${pausedBeforeMenu} pausedAfter=${pausedAfterMenu}`,
  )
  await a.page.keyboard.press('Escape').catch(() => {})

  // Enter 仍交给按钮原生处理：聚焦静音按钮按 Enter 切换静音。
  await a.page.evaluate(() => document.querySelector('.mute-btn')?.focus())
  const mutedBeforeEnter = (await videoState(a.page))?.muted
  await a.page.keyboard.press('Enter')
  await sleep(350)
  const mutedAfterEnter = (await videoState(a.page))?.muted
  check(
    '键盘聚焦静音按钮按 Enter：原生切换静音仍生效',
    mutedAfterEnter !== mutedBeforeEnter,
    `before=${mutedBeforeEnter} after=${mutedAfterEnter}`,
  )
  await a.ctx.close().catch(() => {})

  console.log('\n=== 2) 后加入者等待点击 → 房主顶栏「TA 待点播放」 ===')
  const codeB = randCode()
  rooms.push(codeB)
  const hostId = `p1-regression-host-${Date.now().toString(36)}`
  const joinId = `p1-regression-join-${Date.now().toString(36)}`
  await seedRoom(codeB, hostId, { url: `${BASE}/__p1-audio.webm?b=${codeB}` })

  const audioWebm = getAudioWebm()
  const serveAudio = async page => { await page.route(/\/__p1-audio\.webm/, route => serveWebm(route, 0, audioWebm).catch(() => {})) }
  const host = await openRoomPage(br, codeB, { clientId: hostId, host: true, routes: serveAudio })
  pageErrors = pageErrors.concat(host.pageErrors.map(e => `host:${e}`))
  badApi = badApi.concat(host.badApi.map(e => `host:${e}`))
  await startPlaying(host.page)
  await host.page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && v.currentTime >= 2.5)
  }, null, { timeout: 12000 })
  const hostBeforeJoin = await host.page.evaluate(() => ({
    text: document.querySelector('.status-pill')?.textContent?.trim() || '',
    waitingClass: document.querySelector('.status-pill')?.classList.contains('status-waiting-user') || false,
  }))

  // 用最小 play() 拦截确定性模拟浏览器的自动播放限制：首次用户手势前拒绝 play，点击后放行。
  const guest = await openRoomPage(brRestricted, codeB, { clientId: joinId, routes: serveAudio, dismissSolo: false, blockAutoplay: true })
  pageErrors = pageErrors.concat(guest.pageErrors.map(e => `guest:${e}`))
  badApi = badApi.concat(guest.badApi.map(e => `guest:${e}`))
  const gestureVisible = await guest.page.locator('.gesture-btn').waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)
  const guestWaiting = await videoState(guest.page)
  await host.page.screenshot({ path: `${SHOTS}/host-waiting-user.png` }).catch(() => {})
  await guest.page.screenshot({ path: `${SHOTS}/guest-click-to-play.png` }).catch(() => {})

  const hostWaiting = await host.page.waitForFunction(() => {
    const pill = document.querySelector('.status-pill')
    return Boolean(pill && pill.classList.contains('status-waiting-user'))
  }, null, { timeout: 10000 }).then(() => true).catch(() => false)
  const hostPill = await host.page.evaluate(() => ({
    text: document.querySelector('.status-pill')?.textContent?.trim() || '',
    title: document.querySelector('.status-pill')?.getAttribute('title') || '',
    waitingClass: document.querySelector('.status-pill')?.classList.contains('status-waiting-user') || false,
  }))
  check(
    'B 被自动播放限制拦住：停在「点击继续播放」且未播放',
    gestureVisible && guestWaiting?.paused === true && guestWaiting?.readyState >= 1,
    `gestureVisible=${gestureVisible} paused=${guestWaiting?.paused} muted=${guestWaiting?.muted} ready=${guestWaiting?.readyState}`,
  )
  check(
    'B 等待点击时：房主顶栏从普通状态切成「TA 待点播放」',
    hostBeforeJoin.waitingClass === false && hostWaiting && hostPill.waitingClass === true && hostPill.text.includes('TA 待点播放'),
    `before=${JSON.stringify(hostBeforeJoin)} after=${JSON.stringify(hostPill)}`,
  )

  await guest.page.locator('.gesture-btn').click({ timeout: 5000 })
  await guest.page.waitForFunction(() => {
    const v = document.querySelector('video')
    return Boolean(v && !v.paused && v.currentTime > 0.3)
  }, null, { timeout: 8000 })
  const hostWaitingCleared = await host.page.waitForFunction(() => {
    const pill = document.querySelector('.status-pill')
    return Boolean(pill && !pill.classList.contains('status-waiting-user'))
  }, null, { timeout: 8000 }).then(() => true).catch(() => false)
  await sleep(2500)
  const [hostNow, guestNow] = await Promise.all([videoState(host.page), videoState(guest.page)])
  const diff = Math.abs((hostNow?.time ?? 0) - (guestNow?.time ?? 0))
  const hostPillAfter = await host.page.evaluate(() => document.querySelector('.status-pill')?.textContent?.trim() || '')
  check(
    'B 点击后双端播放、房主等待态消失且进度对齐（≤ 1.5s）',
    hostWaitingCleared && hostNow?.paused === false && guestNow?.paused === false && diff <= 1.5 && !hostPillAfter.includes('TA 待点播放'),
    `cleared=${hostWaitingCleared} hostPaused=${hostNow?.paused} guestPaused=${guestNow?.paused} diff=${diff.toFixed(2)}s pill=${hostPillAfter}`,
  )
  await host.ctx.close().catch(() => {})
  await guest.ctx.close().catch(() => {})

  console.log('\n=== 3) 首播换线加载层说明（不遮挡、出帧后消失） ===')
  const codeC = randCode()
  rooms.push(codeC)
  const swapId = `p1-regression-swap-${Date.now().toString(36)}`
  // 生成真实可解码的 HLS 素材：CMS 线路走 hls.js，假 WebM 会被当播放列表解析失败。
  const workDir = mkdtempSync(join(tmpdir(), 'only-us-p1-hls-'))
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
    '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
    '-g', '25', '-keyint_min', '25', '-sc_threshold', '0', '-b:v', '180k', '-an',
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
    '-hls_segment_filename', join(workDir, 'seg%d.ts'),
    join(workDir, 'index.m3u8'),
  ], { stdio: 'pipe' })
  const hlsSegments = readdirSync(workDir).filter(name => name.endsWith('.ts')).sort().map(name => readFileSync(join(workDir, name)))
  if (hlsSegments.length === 0) throw new Error('ffmpeg 没产出 HLS 分片')
  const badUrl = `${BASE}/__p1-bad-source.m3u8?c=${codeC}`
  const goodUrl = `${BASE}/__p1-good-source.m3u8?c=${codeC}`
  await seedRoom(codeC, swapId, {
    url: badUrl,
    filmId: 'cms-p1-swap-test',
    sourceId: 'cms-p1-red',
    filmTitle: '',
    sourceList: [
      { id: 'cms-p1-red', name: '红牛资源 · 线路一', url: badUrl },
      { id: 'cms-p1-gold', name: '金鹰资源 · 线路二', url: goodUrl },
    ],
  })
  const swap = await openRoomPage(br, codeC, {
    clientId: swapId,
    host: true,
    waitReady: false,
    routes: async page => {
      await page.route(/\/__p1-bad-source\.m3u8/, async route => {
        // 模拟首线挂住：8 秒自动换线计时器到点后仍未响应。
        await sleep(9000).catch(() => {})
        await route.abort('timedout').catch(() => {})
      })
      await page.route(/\/__p1-good-source\.m3u8/, async route => {
        const playlist = [
          '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0',
          ...hlsSegments.flatMap((_, index) => ['#EXTINF:2.0,', `/__p1-good-seg-${index}.ts?c=${codeC}`]),
          '#EXT-X-ENDLIST',
        ].join('\n')
        await route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: playlist })
      })
      await page.route(/\/__p1-good-seg-\d+\.ts/, async route => {
        await sleep(3000).catch(() => {})
        const hit = /__p1-good-seg-(\d+)\.ts/.exec(route.request().url())
        const index = Math.min(hlsSegments.length - 1, Number(hit?.[1] ?? 0))
        await route.fulfill({ status: 200, contentType: 'video/mp2t', body: hlsSegments[index] }).catch(() => {})
      })
    },
  })
  pageErrors = pageErrors.concat(swap.pageErrors.map(e => `swap:${e}`))
  badApi = badApi.concat(swap.badApi.map(e => `swap:${e}`))
  const noteAppeared = await swap.page.locator('.sourcing-swap-note').waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false)
  const noteInfo = await swap.page.evaluate(() => {
    const note = document.querySelector('.sourcing-swap-note')
    if (!note) return null
    const rect = note.getBoundingClientRect()
    const hit = rect.width > 0 && rect.height > 0
      ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      : null
    return {
      text: note.textContent?.trim() || '',
      visible: rect.width > 0 && rect.height > 0,
      hitInsideNote: Boolean(hit && (hit === note || note.contains(hit))),
      hitClass: hit?.className || '',
    }
  })
  await swap.page.screenshot({ path: `${SHOTS}/swap-note.png` }).catch(() => {})
  check(
    '首线 8 秒没出帧换线：加载层写明「红牛资源」没出帧并换到「金鹰资源」（2/2）',
    noteAppeared && Boolean(noteInfo) && noteInfo.text.includes('红牛资源') && noteInfo.text.includes('金鹰资源') && noteInfo.text.includes('2/2'),
    JSON.stringify(noteInfo),
  )
  check(
    '换线说明显示在加载层最上层，不被片源遮罩盖住',
    Boolean(noteInfo) && noteInfo.visible && noteInfo.hitInsideNote,
    JSON.stringify({ visible: noteInfo?.visible, hitClass: noteInfo?.hitClass, hitInsideNote: noteInfo?.hitInsideNote }),
  )
  const noteCleared = await swap.page.locator('.sourcing-swap-note').waitFor({ state: 'detached', timeout: 12000 }).then(() => true).catch(() => false)
  const swapVideo = await videoState(swap.page)
  check(
    '备用线路出帧后换线说明自动消失，播放器进入可播状态',
    noteCleared && swapVideo?.readyState >= 1,
    `noteCleared=${noteCleared} ready=${swapVideo?.readyState}`,
  )
  await swap.ctx.close().catch(() => {})

  check(
    '三段回归无页面报错 / 4xx/5xx 接口错误',
    pageErrors.length === 0 && badApi.length === 0,
    [...pageErrors, ...badApi].slice(0, 4).join(' | ') || 'clean',
  )
} catch (err) {
  check('用例执行完成', false, String(err?.stack ?? err).slice(0, 400))
} finally {
  for (const code of rooms) {
    await postRoom(code, { clientId: 'p1-cleanup', dissolve: true }).catch(() => {})
  }
  await br.close().catch(() => {})
  await brRestricted.close().catch(() => {})
}

const failed = results.filter(r => !r.ok)
const payload = {
  base: BASE,
  apiBase: API_BASE,
  at: new Date().toISOString(),
  passed: results.length - failed.length,
  total: results.length,
  results,
}
if (OUT) writeFileSync(OUT, JSON.stringify(payload, null, 2))
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS`)
if (failed.length) {
  console.log('FAILED:')
  for (const f of failed) console.log(`- ${f.name} :: ${f.detail}`)
  process.exitCode = 1
}