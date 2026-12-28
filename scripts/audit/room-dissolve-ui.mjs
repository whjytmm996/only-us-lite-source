/**
 * 1.3.59 房间生命周期回归：
 * - 建房端看到「解散」入口，确认后房号立刻失效并回首页
 * - 另一端弹「房间不存在或已解散」，给创建 / 重新输码两个出口
 * - 从来没有过的房号也弹同一张卡（不再只给一行小字）
 *
 * 用法：E2E_BASE=https://1359-preview.only-us-lite.pages.dev node scripts/audit/room-dissolve-ui.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.E2E_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')

const code = Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('')
const hostId = `e2e-host-1359-${'a'.repeat(8)}`
const peerId = `e2e-peer-1359-${'b'.repeat(8)}`
const missing = 'ZZZZZZ'

const br = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--mute-audio'] })
const errors = []

const hostCtx = await br.newContext({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true })
await hostCtx.addInitScript(({ code, hostId }) => {
  window.sessionStorage.setItem('onlyus.lite.clientId', hostId)
  window.sessionStorage.setItem(`only-us-host-${code}`, '1')
}, { code, hostId })
const host = await hostCtx.newPage()
host.on('pageerror', error => errors.push(`host: ${String(error?.message ?? error).slice(0, 160)}`))
await host.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 })

const created = await host.evaluate(async ({ code, hostId }) => {
  const res = await fetch(`/api/room/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: hostId, create: true, presence: { ready: false, buffering: false } }),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}, { code, hostId })
if (created.status !== 200) throw new Error(`建房失败 ${created.status} ${JSON.stringify(created.body)}`)

await host.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
const hostDissolve = host.locator('.room-dissolve')
await hostDissolve.waitFor({ state: 'visible', timeout: 15000 })
await host.waitForTimeout(1200)
await host.screenshot({ path: 'shots/probe/1359-host-room.png' }).catch(() => {})
const hostButton = (await hostDissolve.innerText()).trim()

const peerCtx = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
await peerCtx.addInitScript(({ peerId }) => {
  window.sessionStorage.setItem('onlyus.lite.clientId', peerId)
}, { peerId })
const peer = await peerCtx.newPage()
peer.on('pageerror', error => errors.push(`peer: ${String(error?.message ?? error).slice(0, 160)}`))
await peer.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
await peer.waitForTimeout(4500)
const peerJoined = (await host.locator('.status-pill').innerText()).replace(/\n/g, ' ').trim()

await hostDissolve.click()
const confirm = host.locator('.leave-card .leave-go.is-danger')
await confirm.waitFor({ state: 'visible', timeout: 8000 })
await confirm.click()
await host.waitForFunction(() => !window.location.search.includes('room='), null, { timeout: 10000 })
const hostBackHome = !host.url().includes('room=')

await peer.locator('.leave-card strong').waitFor({ state: 'visible', timeout: 12000 })
const goneTitle = (await peer.locator('.leave-card strong').innerText()).trim()
const goneActions = await peer.locator('.leave-card button').allInnerTexts()

const missingPage = await peerCtx.newPage()
missingPage.on('pageerror', error => errors.push(`missing: ${String(error?.message ?? error).slice(0, 160)}`))
await missingPage.goto(`${BASE}/?room=${missing}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
await missingPage.locator('.leave-card strong').waitFor({ state: 'visible', timeout: 15000 })
const missingTitle = (await missingPage.locator('.leave-card strong').innerText()).trim()

await host.screenshot({ path: 'shots/probe/1359-host-home.png' }).catch(() => {})
await peer.screenshot({ path: 'shots/probe/1359-room-gone.png' }).catch(() => {})

const verdict = {
  code,
  hostButton,
  hostBackHome,
  peerJoined: peerJoined.replace(/\n/g, ' ').slice(0, 40),
  goneTitle,
  goneActions,
  missingTitle,
  errors,
}
console.log(JSON.stringify(verdict, null, 1))

await br.close()
const ok = hostButton.includes('解散') && hostBackHome && goneTitle.includes('不存在') &&
  goneActions.some(text => text.includes('创建')) && goneActions.some(text => text.includes('房码')) &&
  missingTitle.includes('不存在') && errors.length === 0
if (!ok) {
  console.error('FAIL: 解散/房间不存在链路不完整')
  process.exitCode = 2
}
