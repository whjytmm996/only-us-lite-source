/**
 * 1.3.60 互动感回归：
 * - 单人等待层给出三步进度，且只把当前该做的那步标成进行中
 * - 另一端进房：顶栏座位点亮、提示条带两个头像圆点且是「进来」态
 * - 提示条 3.2 秒自动收，不拦操作
 * - 另一端离开：提示条变灰态，座位点灭掉
 *
 * 用法：E2E_BASE=https://only-us-lite.pages.dev node scripts/audit/presence-ui.mjs
 */
import { chromium } from 'playwright-core'
import { mkdirSync } from 'node:fs'

const BASE = (process.env.E2E_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')

mkdirSync('shots/probe', { recursive: true })

const code = Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('')
const hostId = `e2e-host-1360-${'a'.repeat(8)}`
const peerId = `e2e-peer-1360-${'b'.repeat(8)}`

const br = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--mute-audio'] })
const errors = []

const hostCtx = await br.newContext({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true })
await hostCtx.addInitScript(({ code, hostId }) => {
  window.sessionStorage.setItem('onlyus.lite.clientId', hostId)
  window.sessionStorage.setItem(`only-us-host-${code}`, '1')
}, { code, hostId })
const host = await hostCtx.newPage()
host.on('pageerror', error => errors.push(`host: ${String(error?.message ?? error).slice(0, 160)}`))

const created = await (async () => {
  await host.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })
  return host.evaluate(async ({ code, hostId }) => {
    const res = await fetch(`/api/room/${code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: hostId, create: true, presence: { ready: false, buffering: false } }),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }, { code, hostId })
})()
if (created.status !== 200) throw new Error(`建房失败 ${created.status} ${JSON.stringify(created.body)}`)

await host.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
await host.locator('.waiting-steps').waitFor({ state: 'visible', timeout: 20000 })
await host.waitForTimeout(1200)

const soloSteps = await host.locator('.waiting-step').evaluateAll(nodes => nodes.map(node => ({
  label: node.textContent.trim(),
  done: node.classList.contains('is-done'),
  active: node.classList.contains('is-active'),
})))
const soloSeats = await host.locator('.status-seats.is-two').count()
await host.screenshot({ path: 'shots/probe/1360-solo-waiting.png' })

const peerCtx = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
await peerCtx.addInitScript(({ peerId }) => {
  window.sessionStorage.setItem('onlyus.lite.clientId', peerId)
}, { peerId })
const peer = await peerCtx.newPage()
peer.on('pageerror', error => errors.push(`peer: ${String(error?.message ?? error).slice(0, 160)}`))
await peer.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })

// 进来这一下：提示条 + 座位点，尽量在 3.2 秒收掉之前抓到。
await host.locator('.presence-toast.is-in').waitFor({ state: 'visible', timeout: 20000 })
await host.waitForTimeout(420)
const inToast = {
  text: (await host.locator('.presence-toast .presence-faces + span').innerText()).trim(),
  faces: await host.locator('.presence-toast .presence-face').count(),
  twoSeats: (await host.locator('.status-seats.is-two').count()) === 1,
}
await host.screenshot({ path: 'shots/probe/1360-peer-in.png' })

const pairedSteps = await host.locator('.waiting-step').evaluateAll(nodes => nodes.map(node => ({
  label: node.textContent.trim(),
  done: node.classList.contains('is-done'),
  active: node.classList.contains('is-active'),
})))
const pairedSub = (await host.locator('.waiting-sub').innerText()).trim()

// 3.2 秒后必须自己收掉，别占着屏幕。
await host.waitForTimeout(3600)
const toastGone = (await host.locator('.presence-toast').count()) === 0

await peer.close()
await host.locator('.presence-toast.is-out').waitFor({ state: 'visible', timeout: 25000 })
await host.waitForTimeout(420)
const outToast = {
  text: (await host.locator('.presence-toast .presence-faces + span').innerText()).trim(),
  twoSeats: (await host.locator('.status-seats.is-two').count()) === 1,
}
const outFaceDim = await host.locator('.presence-toast.is-out .presence-face.is-peer').evaluate(node => {
  const style = getComputedStyle(node)
  return { filter: style.filter, opacity: Number(style.opacity) }
})
await host.screenshot({ path: 'shots/probe/1360-peer-out.png' })

const verdict = {
  code,
  soloSteps,
  soloSeats,
  inToast,
  pairedSteps,
  pairedSub,
  toastGone,
  outToast,
  outFaceDim,
  errors,
}
console.log(JSON.stringify(verdict, null, 1))

await br.close()

const stepOk = soloSteps.length === 3 &&
  soloSteps[0].done && soloSteps[1].done && !soloSteps[2].done && soloSteps[2].active
const pairedOk = pairedSteps.length === 3 && pairedSteps.every(step => step.done) && !pairedSteps.some(step => step.active)
const ok = stepOk && soloSeats === 0 && inToast.faces === 2 && inToast.twoSeats && inToast.text.includes('进来') &&
  pairedOk && toastGone && outToast.twoSeats === false && outToast.text.includes('离开') &&
  outFaceDim.opacity < 0.6 && errors.length === 0
if (!ok) {
  console.error('FAIL: 进出提示 / 座位点 / 三步进度不符合预期')
  process.exitCode = 2
}