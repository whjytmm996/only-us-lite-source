/**
 * 1.3.52 回归：好友进出必须给一条人话提示。
 *
 * 做法：先建房，A 打开房间页（一个人），B 再打开同一房码。
 * 断言 A 顶部出现「TA 进来了」；B 关掉后，A 在 25 秒内出现「TA 离开了」，且提示会自己收掉。
 * 不依赖片子：只看 presence，不需要出帧。
 */
import { chromium } from 'playwright-core'
import { ProxyAgent, setGlobalDispatcher } from 'undici'
const _proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY
if (_proxy) setGlobalDispatcher(new ProxyAgent(_proxy))

const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const BASE = (process.env.BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  return Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('')
}

const br = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const code = randCode()
const created = await fetch(`${BASE}/api/room/${code}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ clientId: 'audit-owner-0001', create: true, presence: { ready: false, buffering: false } }),
})
console.log(`建房 ${code} → HTTP ${created.status}`)

const A = await (await br.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' })).newPage()
await A.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
await sleep(2500)

const B = await (await br.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', isMobile: true, hasTouch: true })).newPage()
await B.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })

let joinText = ''
for (let i = 0; i < 40; i++) {
  joinText = await A.evaluate(() => (document.querySelector('.presence-toast')?.innerText ?? '').trim()).catch(() => '')
  if (joinText) break
  await sleep(500)
}

let leaveText = ''
await B.close()
for (let i = 0; i < 50; i++) {
  leaveText = await A.evaluate(() => (document.querySelector('.presence-toast')?.innerText ?? '').trim()).catch(() => '')
  if (leaveText.includes('离开了')) break
  await sleep(500)
}

// 提示要自己收掉，不能常驻挡视线
let gone = false
for (let i = 0; i < 12; i++) {
  const exists = await A.evaluate(() => Boolean(document.querySelector('.presence-toast'))).catch(() => false)
  if (!exists) { gone = true; break }
  await sleep(500)
}

let failed = 0
const check = (name, ok, detail = '') => {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` · ${detail}` : ''}`)
  if (!ok) failed++
}
check('好友进来有提示', joinText.includes('进来了'), joinText || '未出现')
check('好友离开有提示', leaveText.includes('离开了'), leaveText || '未出现')
check('提示会自己收掉', gone)

await A.screenshot({ path: '/home/user/shots/presence-toast.png' }).catch(() => {})
await br.close()
console.log(failed === 0 ? '规则：进出各一条提示，3 秒自己收。' : `${failed} 项未过`)
process.exit(failed === 0 ? 0 : 1)
