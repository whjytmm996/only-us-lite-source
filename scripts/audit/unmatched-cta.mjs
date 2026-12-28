/**
 * 1.3.52 回归：采集站「没有同名条目」时，详情页主按钮必须说人话，且能落到候选。
 *
 * 判据：
 * 1) 主按钮文案是「挑相近片源 · N 条」，不再写「选片源，一起看」；
 * 2) 点它能滚到候选区，并把第一个候选聚焦；
 * 3) 候选行的「本机可放」标记依赖本机账本——脚本先按候选片名取真实线路 id、预置账本，再验标记。
 */
import { chromium } from 'playwright-core'
import { ProxyAgent, setGlobalDispatcher } from 'undici'
const _proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY
if (_proxy) setGlobalDispatcher(new ProxyAgent(_proxy))

const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const BASE = (process.env.BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const br = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const ctx = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
const page = await ctx.newPage()
let failed = 0
const check = (name, ok, detail = '') => {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` · ${detail}` : ''}`)
  if (!ok) failed++
}

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 })
for (let i = 0; i < 40; i++) {
  if (await page.locator('.catalog-card').count().catch(() => 0) > 2) break
  await sleep(250)
}
await sleep(1000)

// 找一张「没有同名条目」的卡（首页头两张常是未上映片，正好是这个状态）
let candidates = []
let ctaText = ''
let found = false
let foundIdx = 0
for (let idx = 0; idx < Math.min(await page.locator('.catalog-card').count(), 4); idx++) {
  await page.locator('.catalog-card').nth(idx).locator('button:has-text("查看")').first().click().catch(() => {})
  for (let i = 0; i < 40; i++) {
    const st = await page.evaluate(() => ({
      chips: document.querySelectorAll('.cms-line-chip').length,
      cands: document.querySelectorAll('.cms-other-item').length,
    }))
    if (st.chips > 0 || st.cands > 0) break
    await sleep(250)
  }
  candidates = await page.evaluate(() =>
    [...document.querySelectorAll('.cms-other-item')].map(e => e.innerText.replace(/\s+/g, ' ').trim()),
  )
  const chips = await page.evaluate(() => document.querySelectorAll('.cms-line-chip').length)
  ctaText = (await page.locator('.dt-play').innerText().catch(() => '')).trim()
  if (chips === 0 && candidates.length > 0) {
    found = true
    foundIdx = idx
    break
  }
  await page.locator('.dt-back').first().click().catch(() => {})
  await sleep(700)
}
check('无同名条目卡可复现', found, `候选 ${candidates.length} 条 · CTA「${ctaText}」`)
check('CTA 说清只有候选', /挑相近片源 · \d+ 条/.test(ctaText), ctaText)

// 点主按钮 → 落到候选，并聚焦第一个
await page.locator('.dt-play').click().catch(() => {})
await sleep(700)
const landed = await page.evaluate(() => {
  const first = document.querySelector('.cms-other-item')
  if (!first) return { ok: false, reason: '无候选' }
  const r = first.getBoundingClientRect()
  return { ok: r.top >= 0 && r.top < innerHeight, focused: document.activeElement === first, top: Math.round(r.top) }
})
check('点 CTA 落到候选区', landed.ok, `候选首条 top=${landed.top}px`)
check('第一个候选被聚焦', Boolean(landed.focused))

// 预置账本：拿候选片名的真实线路 id，记一次「本机放过」
const firstName = candidates[0]?.split('·')[0]?.trim() ?? ''
let links = []
if (firstName) {
  const res = await fetch(`${BASE}/api/cms/search?wd=${encodeURIComponent(firstName)}`)
  const body = await res.json().catch(() => ({}))
  const film = (body.films ?? [])[0]
  links = (film?.lines ?? []).map(line => line.id).filter(Boolean)
}
check('取到候选线路 id', links.length > 0, `${links.length} 条（${firstName}）`)

if (links.length > 0) {
  const health = Object.fromEntries(links.map(id => [id, { fail: 0, slow: 0, at: Date.now(), ok: 3, ms: 900 }]))
  await page.evaluate(seed => window.localStorage.setItem('only-us-line-health', JSON.stringify(seed)), health)
  // health 账本在模块加载时读盘一次；写完必须整页重载，标记才会从账本渲染
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 })
  for (let i = 0; i < 40; i++) {
    if (await page.locator('.catalog-card').count().catch(() => 0) > 2) break
    await sleep(250)
  }
  await sleep(1000)
  await page.locator('.catalog-card').nth(foundIdx).locator('button:has-text("查看")').first().click().catch(() => {})
  for (let i = 0; i < 40; i++) {
    const cands = await page.evaluate(() => document.querySelectorAll('.cms-other-item').length)
    if (cands > 0) break
    await sleep(250)
  }
  const badges = await page.evaluate(() => [...document.querySelectorAll('.cms-other-badge')].map(e => e.innerText.trim()))
  check('候选标出本机可放', badges.includes('本机可放'), badges.join(' / ') || '没渲染出标记')
}

await page.screenshot({ path: '/home/user/shots/unmatched-cta.png' }).catch(() => {})
await br.close()
console.log(failed === 0 ? '规则：没同名条目就说清楚，按钮落到候选而不是假装能播。' : `${failed} 项未过`)
process.exit(failed === 0 ? 0 : 1)
