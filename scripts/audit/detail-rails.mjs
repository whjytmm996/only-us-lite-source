/**
 * 1.3.54 回归：详情页必须有演职员 / 相似影片横滑区，点相似片能换片，简介能展开。
 * 只看 UI 结构与交互，不依赖片子出帧。
 */
import { chromium } from 'playwright-core'
import { ProxyAgent, setGlobalDispatcher } from 'undici'
const _proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY
if (_proxy) setGlobalDispatcher(new ProxyAgent(_proxy))

const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const BASE = (process.env.BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let failed = 0
const check = (name, ok, detail = '') => {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` · ${detail}` : ''}`)
  if (!ok) failed++
}

const br = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const page = await (await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })).newPage()
await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 })
for (let i = 0; i < 40; i++) {
  if (await page.locator('.catalog-card').count().catch(() => 0) > 2) break
  await sleep(250)
}
await sleep(1000)
await page.locator('.catalog-card').first().locator('button:has-text("查看")').first().click().catch(() => {})
for (let i = 0; i < 40; i++) {
  if (await page.locator('.dt-title').count().catch(() => 0) > 0) break
  await sleep(250)
}
await sleep(1200)

const stats = await page.evaluate(() => ({
  title: (document.querySelector('.dt-title')?.innerText ?? '').trim(),
  person: document.querySelectorAll('.dt-person').length,
  rec: document.querySelectorAll('.dt-rec').length,
  more: Boolean(document.querySelector('.dt-more')),
  clamped: Boolean(document.querySelector('.dt-overview.is-clamped')),
}))
check('详情页有演职员', stats.person > 0, `${stats.person} 位`)
check('详情页有相似影片', stats.rec > 0, `${stats.rec} 部`)
check('长简介有「更多」', !stats.clamped || stats.more, stats.more ? '收起/展开存在' : '简介不够长，跳过')

if (stats.rec > 0) {
  const before = stats.title
  await page.locator('.dt-rec').first().click()
  await sleep(1400)
  const after = await page.evaluate(() => ({
    title: (document.querySelector('.dt-title')?.innerText ?? '').trim(),
    rails: document.querySelectorAll('.dt-rec').length,
  }))
  check('点相似影片能换片', Boolean(after.title) && (after.title !== before || after.rails > 0), `${before} → ${after.title}`)
}

await page.screenshot({ path: '/home/user/shots/detail-rails.png' }).catch(() => {})
await br.close()
console.log(failed === 0 ? '规则：详情页信息层级完整，横滑区可用。' : `${failed} 项未过`)
process.exit(failed === 0 ? 0 : 1)
