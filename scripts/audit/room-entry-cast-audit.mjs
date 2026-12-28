/**
 * 进房核验态 + 投屏状态回收回归（1.8.15 P1）
 *
 * 1) 错房码/房间核验中：只显示「正在核验房码…」，不出现「放映室已就绪」，
 *    不提供复制邀请链接/复制房码，顶栏房码胶囊禁用且不暴露房码；404 后弹不存在的弹窗。
 * 2) 合法房码核验中同样不误报就绪；确认存在后才露出房码与复制邀请按钮。
 * 3) 投屏失败/迟到 connecting 事件/9 秒超时/连接中二次点击取消/迟到 resolve/
 *    正常连接与断开：状态条与按钮高亮必须跟着状态回收，不残留「正在连接电视…」。
 *
 * 用法：
 *   BASE=https://only-us-lite.pages.dev CHROME_PATH=/usr/local/bin/chromium node scripts/audit/room-entry-cast-audit.mjs
 *   本地预览（API 走生产）：
 *   BASE=http://127.0.0.1:4173 API_BASE=https://only-us-lite.pages.dev CHROME_PATH=/usr/local/bin/chromium node scripts/audit/room-entry-cast-audit.mjs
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
const SHOTS = process.env.SHOTS || 'shots/room-entry-cast'
const TAG = process.env.TAG || 'prod'
const OUT = process.env.OUT || argOf('--out', '')
const WEBM = Buffer.from(TEST_WEBM_B64, 'base64')
mkdirSync(SHOTS, { recursive: true })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const check = (id, name, ok, detail = '') => {
  results.push({ id, name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${id} · ${name}${detail ? ` · ${detail}` : ''}`)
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

async function dissolveRoom(code, clientId) {
  try {
    await postRoom(code, { clientId, dissolve: true })
  } catch {
    /* 清理失败不覆盖测试结论 */
  }
}

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

async function attachApi(page, gates = new Map()) {
  await page.route(/\/api\//, async route => {
    try {
      const incoming = new URL(route.request().url())
      const gate = gates.get(incoming.pathname)
      if (gate) await gate.promise
      if (API_BASE !== BASE) {
        const response = await route.fetch({ url: `${API_BASE}${incoming.pathname}${incoming.search}` })
        await route.fulfill({ response })
        return
      }
      await route.continue()
    } catch {
      await route.abort().catch(() => {})
    }
  })
}

async function attachWebm(page, pattern) {
  await page.route(pattern, async route => {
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
      headers: { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': String(WEBM.length) },
      body: WEBM,
    })
  })
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

try {
  /* ---------------- 1) 错房码：核验中不许假就绪，也不许提前分享 ---------------- */
  {
    const code = randCode()
    const gate = deferred()
    const ctx = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    const page = await ctx.newPage()
    const pageErrors = []
    page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 180)))
    await attachApi(page, new Map([[`/api/room/${code}`, gate]]))
    await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForSelector('.waiting-kicker', { timeout: 15000 })

    const pending = await page.evaluate(() => {
      const text = (document.body.innerText || '').replace(/\s+/g, ' ')
      const codeBtn = document.querySelector('.room-code')
      const actions = document.querySelectorAll('.waiting-actions button').length
      return {
        kicker: document.querySelector('.waiting-kicker')?.textContent?.trim() ?? '',
        text,
        ready: text.includes('放映室已就绪'),
        copyInvite: text.includes('复制邀请链接'),
        copyCode: text.includes('复制房码'),
        actions,
        codeDisabled: codeBtn instanceof HTMLButtonElement ? codeBtn.disabled : null,
        codeText: codeBtn?.querySelector('strong')?.textContent?.trim() ?? '',
      }
    })
    check('invalid-checking-copy', '错房码核验中显示「正在核验房码…」', pending.kicker.includes('正在核验房码'), pending.kicker)
    check('invalid-no-ready', '错房码核验中不出现「放映室已就绪」', !pending.ready, `ready=${pending.ready}`)
    check(
      'invalid-no-share',
      '错房码核验中不提供复制邀请链接/复制房码',
      !pending.copyInvite && !pending.copyCode && pending.actions === 0,
      `copyInvite=${pending.copyInvite} copyCode=${pending.copyCode} actions=${pending.actions}`,
    )
    check(
      'invalid-code-hidden',
      '错房码核验中顶栏房码胶囊禁用且不暴露房码',
      pending.codeDisabled === true && pending.codeText !== code && pending.codeText === '······',
      `disabled=${pending.codeDisabled} text=${pending.codeText}`,
    )
    await page.screenshot({ path: `${SHOTS}/${TAG}-invalid-checking.png` })

    await page.setViewportSize({ width: 390, height: 844 })
    await sleep(120)
    const mobile = await page.evaluate(() => {
      const text = (document.body.innerText || '').replace(/\s+/g, ' ')
      const bar = document.querySelector('.room-page .room-bar')
      const kids = [...(bar?.children ?? [])].filter(el => el.getClientRects().length > 0)
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        barOverflow: kids.some(el => {
          const rect = el.getBoundingClientRect()
          return rect.left < -1 || rect.right > window.innerWidth + 1
        }),
        kicker: document.querySelector('.waiting-kicker')?.textContent?.trim() ?? '',
        ready: text.includes('放映室已就绪'),
        copyInvite: text.includes('复制邀请链接'),
      }
    })
    check(
      'invalid-mobile-no-overflow',
      '手机 390px 核验态顶栏与页面无横向溢出',
      !mobile.overflow && !mobile.barOverflow,
      JSON.stringify(mobile),
    )
    check(
      'invalid-mobile-no-share',
      '手机核验态同样不显示就绪文案与复制入口',
      mobile.kicker.includes('正在核验房码') && !mobile.ready && !mobile.copyInvite,
      JSON.stringify(mobile),
    )
    await page.screenshot({ path: `${SHOTS}/${TAG}-invalid-checking-mobile.png` })
    await page.setViewportSize({ width: 1440, height: 900 })

    // 从这一刻起记录整个过渡过程，确认直到 404 弹窗都没有闪现过就绪/复制入口。
    await page.evaluate(() => {
      window.__entrySeen = { ready: false, copy: false }
      const scan = () => {
        const text = document.body.innerText || ''
        if (text.includes('放映室已就绪')) window.__entrySeen.ready = true
        if (text.includes('复制邀请链接')) window.__entrySeen.copy = true
      }
      scan()
      new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true, characterData: true })
    })
    gate.resolve()
    await page.waitForSelector('.leave-veil', { timeout: 15000 })
    const after = await page.evaluate(() => ({
      seen: window.__entrySeen,
      modal: document.querySelector('.leave-veil')?.innerText?.replace(/\s+/g, ' ') ?? '',
    }))
    check('invalid-never-false-ready', '错房码从核验到弹窗全程未闪现就绪或复制入口', !after.seen.ready && !after.seen.copy, JSON.stringify(after.seen))
    check('invalid-404-modal', '错房码返回 404 后弹出「这个房间不存在或已解散」', after.modal.includes('这个房间不存在或已解散'), after.modal.slice(0, 120))
    check('invalid-no-js-errors', '错房码流程无页面 JS 报错', pageErrors.length === 0, pageErrors.join('；'))
    await ctx.close()
  }

  /* ---------------- 2) 合法房码：核验中不假就绪，确认后才露出分享入口 ---------------- */
  {
    const code = randCode()
    const hostId = `entry-audit-host-${Date.now().toString(36)}`
    const seed = await postRoom(code, {
      clientId: hostId,
      create: true,
      presence: { ready: false, buffering: false },
    })
    if (seed.status !== 200) throw new Error(`seed room failed ${seed.status}: ${seed.text.slice(0, 160)}`)
    const gate = deferred()
    const ctx = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    const page = await ctx.newPage()
    const pageErrors = []
    page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 180)))
    await page.addInitScript(clientId => sessionStorage.setItem('onlyus.lite.clientId', clientId), `entry-audit-viewer-${Date.now().toString(36)}`)
    await attachApi(page, new Map([[`/api/room/${code}`, gate]]))
    await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForSelector('.waiting-kicker', { timeout: 15000 })

    const beforeReady = await page.evaluate(() => {
      const codeBtn = document.querySelector('.room-code')
      const text = (document.body.innerText || '').replace(/\s+/g, ' ')
      return {
        kicker: document.querySelector('.waiting-kicker')?.textContent?.trim() ?? '',
        disabled: codeBtn instanceof HTMLButtonElement ? codeBtn.disabled : null,
        ready: text.includes('放映室已就绪'),
        copyInvite: text.includes('复制邀请链接'),
      }
    })
    check(
      'valid-checking',
      '合法房码核验中同样只显示核验态并禁用分享',
      beforeReady.kicker.includes('正在核验房码') && beforeReady.disabled === true && !beforeReady.ready && !beforeReady.copyInvite,
      JSON.stringify(beforeReady),
    )
    gate.resolve()
    await page.waitForFunction(
      () => document.querySelector('.waiting-kicker')?.textContent?.includes('放映室已就绪'),
      null,
      { timeout: 15000 },
    )
    const ready = await page.evaluate(() => {
      const codeBtn = document.querySelector('.room-code')
      const buttons = [...document.querySelectorAll('button')].map(btn => ({ text: (btn.innerText || '').trim(), disabled: btn.disabled }))
      return {
        kicker: document.querySelector('.waiting-kicker')?.textContent?.trim() ?? '',
        codeDisabled: codeBtn instanceof HTMLButtonElement ? codeBtn.disabled : null,
        codeText: codeBtn?.querySelector('strong')?.textContent?.trim() ?? '',
        shareBtn: buttons.find(btn => btn.text === '复制邀请链接') ?? null,
      }
    })
    check('valid-ready', '合法房码确认后正常显示「放映室已就绪 · 等一个人」', ready.kicker.includes('放映室已就绪'), ready.kicker)
    check(
      'valid-share-enabled',
      '合法房码确认后房码可见且复制邀请按钮可用',
      ready.codeDisabled === false && ready.codeText === code && ready.shareBtn?.disabled === false,
      JSON.stringify({ disabled: ready.codeDisabled, codeText: ready.codeText, shareBtn: ready.shareBtn }),
    )
    check('valid-no-js-errors', '合法房码流程无页面 JS 报错', pageErrors.length === 0, pageErrors.join('；'))
    await ctx.close()
    await dissolveRoom(code, hostId)
  }

  /* ---------------- 3) 投屏状态机：失败/超时/取消/断开都要回收 ---------------- */
  {
    const code = randCode()
    const hostId = `cast-audit-host-${Date.now().toString(36)}`
    const videoUrl = `${BASE}/__entry-cast-test.webm`
    const now = Date.now()
    const seed = await postRoom(code, {
      clientId: hostId,
      create: true,
      state: {
        url: videoUrl,
        filmId: 'entry-cast-audit',
        sourceId: 'entry-cast-audit',
        event: 'pause',
        time: 0,
        paused: true,
        playbackRate: 1,
        by: hostId,
        clock: now,
        seq: 1,
        ts: now,
      },
      presence: { ready: true, buffering: false },
    })
    if (seed.status !== 200) throw new Error(`seed cast room failed ${seed.status}: ${seed.text.slice(0, 160)}`)

    const ctx = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    await ctx.addInitScript(() => {
      window.__castMode = 'reject'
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
        emit(type) {
          for (const fn of listeners.get(type) ?? []) fn()
        },
        prompt() {
          const mode = window.__castMode
          if (mode === 'reject') return Promise.reject(new Error('boom'))
          if (mode === 'hang') return new Promise(() => {})
          if (mode === 'defer') {
            return new Promise((resolve, reject) => {
              window.__castDeferred = { resolve, reject }
            })
          }
          if (mode === 'connect') {
            remote.state = 'connected'
            setTimeout(() => remote.emit('connect'), 30)
            return Promise.resolve()
          }
          return Promise.resolve()
        },
      }
      window.__castRemote = remote
      Object.defineProperty(HTMLVideoElement.prototype, 'remote', { configurable: true, get: () => remote })
    })
    const page = await ctx.newPage()
    const pageErrors = []
    page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 180)))
    await page.addInitScript(
      ({ code, viewerId }) => {
        sessionStorage.setItem('onlyus.lite.clientId', viewerId)
        sessionStorage.setItem(`only-us-host-${code}`, '0')
      },
      { code, viewerId: `cast-audit-viewer-${Date.now().toString(36)}` },
    )
    await attachApi(page)
    await attachWebm(page, /\/__entry-cast-test\.webm/)
    await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForSelector('.cast-btn', { timeout: 15000 })
    await page.waitForFunction(() => {
      const v = document.querySelector('video')
      return Boolean(v && v.readyState >= 1)
    }, null, { timeout: 15000 }).catch(() => {})

    const snap = () => page.evaluate(() => {
      const chip = document.querySelector('.player-cast-chip')
      const btn = document.querySelector('.cast-btn')
      const style = chip ? getComputedStyle(chip) : null
      return {
        chipPresent: Boolean(chip),
        chipText: chip?.textContent?.trim() ?? '',
        chipVisible: Boolean(chip && style && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0.05),
        chipClass: chip?.className ?? '',
        btnActive: btn?.classList.contains('is-active') ?? null,
        btnPressed: btn?.getAttribute('aria-pressed') ?? null,
        toast: document.querySelector('.player-toast')?.textContent?.trim() ?? '',
      }
    })

    // 3.1 prompt 直接 reject -> 状态条/高亮回收
    await page.locator('.cast-btn').click()
    await page.waitForFunction(
      () => {
        const text = document.querySelector('.player-toast')?.textContent ?? ''
        return text.includes('投屏没成功') || text.includes('可投屏的电视')
      },
      null,
      { timeout: 3000 },
    )
    let s = await snap()
    const rejectHumanized = s.toast.includes('没找到电视') || s.toast.includes('可投屏的电视') || s.toast.includes('投屏没成功')
    check(
      'cast-reject-idle',
      '投屏 reject 后状态条消失、按钮不高亮并给出人话提示',
      !s.chipPresent && s.btnActive === false && rejectHumanized,
      JSON.stringify(s),
    )

    // 3.2 失败后迟到的 connecting 事件不能把状态条复活
    await page.evaluate(() => {
      window.__castRemote.state = 'connecting'
      window.__castRemote.emit('connecting')
    })
    await sleep(250)
    s = await snap()
    check(
      'cast-late-connecting-ignored',
      '投屏失败后迟到的 connecting 事件不再复活状态条',
      !s.chipPresent && s.btnActive === false,
      JSON.stringify(s),
    )
    await page.evaluate(() => { window.__castRemote.state = 'disconnected' })

    // 3.3 prompt 永不返回 -> 9 秒超时后自动回收
    await page.evaluate(() => { window.__castMode = 'hang' })
    await page.locator('.cast-btn').click()
    await sleep(300)
    s = await snap()
    check('cast-connecting-shown', '投屏连接中正常显示状态条与按钮高亮', s.chipPresent && s.chipVisible && s.btnActive === true && s.chipText.includes('正在连接电视'), JSON.stringify(s))
    await page.waitForFunction(
      () =>
        !document.querySelector('.player-cast-chip') &&
        !document.querySelector('.cast-btn')?.classList.contains('is-active') &&
        document.querySelector('.player-toast')?.textContent?.includes('投屏没成功'),
      null,
      { timeout: 11000 },
    )
    s = await snap()
    check('cast-timeout-idle', '投屏 9 秒无进展自动回到空闲态并提示失败', !s.chipPresent && s.btnActive === false && s.toast.includes('投屏没成功'), JSON.stringify(s))
    await page.screenshot({ path: `${SHOTS}/${TAG}-cast-timeout.png` })

    // 3.4 连接中再次点击 = 取消；取消后迟到的 resolve 不影响状态
    await page.evaluate(() => { window.__castMode = 'defer' })
    await page.locator('.cast-btn').click()
    await page.waitForSelector('.player-cast-chip.is-connecting', { timeout: 3000 })
    await page.locator('.cast-btn').click()
    await page.waitForFunction(
      () => !document.querySelector('.player-cast-chip') && !document.querySelector('.cast-btn')?.classList.contains('is-active'),
      null,
      { timeout: 3000 },
    )
    s = await snap()
    check('cast-cancel', '投屏连接中再次点击立即取消并回收状态', !s.chipPresent && s.btnActive === false && s.toast.includes('已取消投屏'), JSON.stringify(s))
    await page.evaluate(() => window.__castDeferred?.resolve())
    await sleep(250)
    s = await snap()
    check('cast-cancel-late-resolve', '取消后迟到的投屏结果不改变当前空闲态', !s.chipPresent && s.btnActive === false && !s.chipText.includes('已投到电视'), JSON.stringify(s))

    // 3.5 正常连接与断开
    await page.evaluate(() => { window.__castMode = 'connect' })
    await page.locator('.cast-btn').click()
    await page.waitForFunction(
      () => {
        const chip = document.querySelector('.player-cast-chip')
        const btn = document.querySelector('.cast-btn')
        return Boolean(chip && chip.textContent?.includes('已投到电视') && btn?.classList.contains('is-active') && btn?.getAttribute('aria-pressed') === 'true')
      },
      null,
      { timeout: 4000 },
    )
    s = await snap()
    check('cast-connected-chip', '投屏连接后保留状态条且按钮为已连接', s.chipVisible && s.chipText.includes('已投到电视 · 同步继续') && s.btnActive === true && s.btnPressed === 'true', JSON.stringify(s))
    await page.screenshot({ path: `${SHOTS}/${TAG}-cast-connected.png` })
    await page.evaluate(() => {
      window.__castRemote.state = 'disconnected'
      window.__castRemote.emit('disconnect')
    })
    await page.waitForFunction(
      () =>
        !document.querySelector('.player-cast-chip') &&
        !document.querySelector('.cast-btn')?.classList.contains('is-active') &&
        document.querySelector('.player-toast')?.textContent?.includes('投屏已断开'),
      null,
      { timeout: 3000 },
    )
    s = await snap()
    check('cast-disconnect-reset', '投屏断开后状态条与按钮高亮同步清除', !s.chipPresent && s.btnActive === false && s.toast.includes('投屏已断开'), JSON.stringify(s))
    check('cast-no-js-errors', '投屏状态机全流程无页面 JS 报错', pageErrors.length === 0, pageErrors.join('；'))

    await ctx.close()
    await dissolveRoom(code, hostId)
  }
} catch (error) {
  check('probe', '探测过程未抛异常', false, error instanceof Error ? error.message : String(error))
} finally {
  await br.close().catch(() => {})
}

const failed = results.filter(item => !item.ok)
const exitCode = failed.length ? 1 : 0
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS${failed.length ? ` · FAILED ${failed.length}` : ''}`)
if (OUT) {
  writeFileSync(
    OUT,
    JSON.stringify({ base: BASE, apiBase: API_BASE, tag: TAG, at: new Date().toISOString(), exitCode, results }, null, 2) + '\n',
  )
}
process.exit(exitCode)
