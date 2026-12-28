/**
 * 1.3.51 回归：点「和 TA 一起看」必须当场掐断后台测速队列。
 *
 * 判据（都要成立才算 PASS）：
 * 1) 开播后不再有「没测过的线路」发起新请求（最多容 1 条新 host ——那是播放器自己那条）；
 * 2) 至少有一条在途探测被抓到 ERR_ABORTED，证明中断真的发生了，而不是「碰巧测完了」；
 * 3) 页面确实进了房间（URL 带 ?room=）。
 *
 * 为什么要这条：冷门片线路数 21-31，队列 3 并发跑得比开播还久；不掐断就会跟首帧抢连接，
 * 弱网上表现就是「一直在切线路」。历史 bug 是脚本只测「能不能播」，没测「探测有没有收手」。
 */
import { chromium } from 'playwright-core'

const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const BASE = process.env.BASE || 'https://only-us-lite.pages.dev'
const RUNS = Number(process.env.RUNS || 1)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
})

let failed = 0
for (let run = 1; run <= RUNS; run++) {
  const ctx = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  const page = await ctx.newPage()
  const seenHosts = new Set()
  const afterHosts = []
  let aborted = 0
  let clickAt = 0

  const hostOf = url => {
    try {
      return new URL(url).searchParams.get('h') ?? ''
    } catch {
      return ''
    }
  }
  page.on('request', req => {
    const url = req.url()
    if (!url.includes('/api/hls')) return
    const host = hostOf(url)
    if (!host) return
    if (clickAt && Date.now() > clickAt) afterHosts.push(host)
    seenHosts.add(host)
  })
  page.on('requestfailed', req => {
    if (req.url().includes('/api/hls') && /ERR_ABORTED|aborted/i.test(req.failure()?.errorText ?? '')) aborted++
  })

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 })
  for (let i = 0; i < 40; i++) {
    if (await page.locator('.catalog-card').count().catch(() => 0) > 2) break
    await sleep(250)
  }
  await sleep(800)

  // 找一张线路多的卡（线路越多，探测队列越长，越能暴露「开播不收手」）。
  const cards = await page.locator('.catalog-card').count().catch(() => 0)
  let chips = 0
  for (let idx = 0; idx < Math.min(cards, 5); idx++) {
    const card = page.locator('.catalog-card').nth(idx)
    const view = card.locator('button:has-text("查看")').first()
    for (let i = 0; i < 10; i++) {
      if (await view.isEnabled().catch(() => false)) break
      await sleep(300)
    }
    if (!(await view.isEnabled().catch(() => false))) continue
    await view.click().catch(() => {})
    for (let i = 0; i < 40; i++) {
      chips = await page.evaluate(() => document.querySelectorAll('.cms-line-chip').length)
      const cands = await page.evaluate(() => document.querySelectorAll('.cms-other-item').length)
      if (chips > 0 || cands > 0) break
      await sleep(250)
    }
    if (chips >= 6) break
    if (chips > 0) break
    await page.locator('.dt-back').first().click().catch(() => {})
    await sleep(600)
  }

  const probeHostsAtOpen = new Set(seenHosts)
  const go = page.locator('.cms-play-go').first()
  for (let i = 0; i < 12; i++) {
    if (await go.isEnabled().catch(() => false)) break
    await sleep(300)
  }
  const goText = (await go.innerText().catch(() => '')).trim()
  clickAt = Date.now()
  await go.click().catch(() => {})
  await sleep(6000)

  const url = page.url()
  const inRoom = /\?room=[A-Z0-9]{6}/.test(url)
  const fresh = afterHosts.filter(host => !probeHostsAtOpen.has(host))
  const stopped = fresh.length <= 1
  const proved = aborted >= 1
  const ok = inRoom && stopped && proved

  console.log(
    `[${ok ? 'PASS' : 'FAIL'}] run${run}：线路 ${chips} 条 · 开播前已探测 ${probeHostsAtOpen.size} 个 host · ` +
      `开播后新增 ${fresh.length} 个（${fresh.slice(0, 3).join(',') || '无'}）· 被中断 ${aborted} 条 · 进房=${inRoom} · CTA「${goText}」`,
  )
  if (!ok) {
    failed++
    console.log(
      `  判据：停手=${stopped}（新增 ≤1）· 中断证据=${proved}（≥1 条 ERR_ABORTED）· 进房=${inRoom}`,
    )
  }
  await ctx.close()
}

await br.close()
console.log(failed === 0 ? '规则：开播即停手，探测不跟首帧抢连接。' : `有 ${failed} 轮没过。`)
process.exit(failed === 0 ? 0 : 1)
