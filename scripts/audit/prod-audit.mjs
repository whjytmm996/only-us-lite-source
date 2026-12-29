/**
 * Only Us 生产体检（每日定时任务调用）
 *
 * 用法：
 *   node scripts/audit/prod-audit.mjs            # 核心项，约 60-80 秒
 *   node scripts/audit/prod-audit.mjs --deep     # 加深：4 部片换线轮换 + 断网感知，约 3-4 分钟
 *   node scripts/audit/prod-audit.mjs --out <json路径> --shots <截图目录>
 *
 * 检查：线上版本 / SW 代际是否与仓库一致、房码守门（错码 404、create 才建房）、
 *       手机首屏指标与海报、首页响应、进房 CTA、播放器、侧栏推进返回、慢源 12 秒自动换线、
 *       片源搜索缓存冷/热归一化命中（共 20 项）。
 * 退出码：0 全过；1 有 FAIL；2 探测本身失败（打不开页面/代理挂了）。
 */
import { chromium } from 'playwright-core'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execSync } from 'node:child_process'

const BASE = process.env.AUDIT_BASE ?? 'https://only-us-lite.pages.dev'
const argv = process.argv.slice(2)
const DEEP = argv.includes('--deep')
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }
const OUT = argOf('--out', '/home/user/audit-reports')
const SHOTS = argOf('--shots', '/home/user/shots/daily')
const REPO = resolve(process.cwd())
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')
const sleep = ms => new Promise(r => setTimeout(r, ms))

mkdirSync(OUT, { recursive: true })
mkdirSync(SHOTS, { recursive: true })

const res = []
const check = (id, name, ok, detail = '') => {
  res.push({ id, name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ·  ' + detail : ''}`)
}
const info = (id, name, detail) => {
  res.push({ id, name, ok: true, detail, info: true })
  console.log(`INFO  ${name}  ·  ${detail}`)
}

async function httpGet(path) {
  for (let i = 0; i < 3; i++) {
    try {
      const started = Date.now()
      const r = await fetch(BASE + path, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
      const text = await r.text()
      return { ok: r.ok, status: r.status, text, headers: r.headers, ms: Date.now() - started }
    } catch (e) {
      if (i === 2) return { ok: false, status: 0, text: String(e?.message ?? e), headers: null, ms: 0 }
      await sleep(1500)
    }
  }
}

async function httpPost(path, body) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(BASE + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
      })
      return { ok: r.ok, status: r.status, text: await r.text() }
    } catch (e) {
      if (i === 2) return { ok: false, status: 0, text: String(e?.message ?? e) }
      await sleep(1500)
    }
  }
}

async function open(page, url) {
  for (let i = 0; i < 4; i++) {
    try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }); return true } catch { await sleep(2000) }
  }
  return false
}

// 首屏分段观测：记录 DOM 首次出现海报卡的时间与关键请求耗时，避免只拿一个总毫秒数猜瓶颈。
async function installPerfProbe(page) {
  await page.addInitScript(() => {
    window.__auditPerf = { firstCardDomMs: null, heroDomMs: null }
    const timer = setInterval(() => {
      const now = performance.now()
      if (window.__auditPerf.firstCardDomMs === null && document.querySelector('.catalog-card')) {
        window.__auditPerf.firstCardDomMs = Math.round(now)
      }
      if (window.__auditPerf.heroDomMs === null && document.querySelector('.hero')) {
        window.__auditPerf.heroDomMs = Math.round(now)
      }
      if (window.__auditPerf.firstCardDomMs !== null) clearInterval(timer)
    }, 20)
  })
}

async function readPerf(page) {
  return await page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0]
    const paints = performance.getEntriesByType('paint')
    const resources = performance.getEntriesByType('resource')
    const find = re => resources.find(entry => re.test(new URL(entry.name).pathname))
    const dur = entry => (entry ? Math.round(entry.duration) : null)
    const start = entry => (entry ? Math.round(entry.startTime) : null)
    const end = entry => (entry ? Math.round(entry.responseEnd) : null)
    const bytes = entry => (entry ? entry.transferSize : null)
    const js = find(/\/assets\/index-[^/]+\.js$/)
    const css = find(/\/assets\/style-[^/]+\.css$/)
    const trending = find(/\/api\/catalog\/trending$/)
    const topRated = find(/\/api\/catalog\/top-rated$/)
    const fcp = paints.find(item => item.name === 'first-contentful-paint')
    return {
      domFirstCardMs: window.__auditPerf?.firstCardDomMs ?? null,
      heroDomMs: window.__auditPerf?.heroDomMs ?? null,
      fcpMs: fcp ? Math.round(fcp.startTime) : null,
      ttfbMs: nav ? Math.round(nav.responseStart) : null,
      dclMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
      js: { start: start(js), end: end(js), ms: dur(js), bytes: bytes(js) },
      css: { start: start(css), end: end(css), ms: dur(css), bytes: bytes(css) },
      trending: { start: start(trending), end: end(trending), ms: dur(trending), bytes: bytes(trending) },
      topRated: { start: start(topRated), end: end(topRated), ms: dur(topRated), bytes: bytes(topRated) },
    }
  }).catch(() => null)
}

function formatPerf(perf) {
  if (!perf) return '无'
  return `DOM首卡 ${perf.domFirstCardMs ?? '-'}ms · FCP ${perf.fcpMs ?? '-'}ms · TTFB ${perf.ttfbMs ?? '-'}ms · JS ${perf.js?.ms ?? '-'}ms · CSS ${perf.css?.ms ?? '-'}ms · trending ${perf.trending?.ms ?? '-'}ms · top-rated ${perf.topRated?.ms ?? '-'}ms`
}

// 进房：首页 → 查看 → CTA → 房间。返回 { ctaText, entered, perf }
async function enterRoom(page) {
  await installPerfProbe(page)
  // 与手机首屏同口径：从发起导航开始计时，不能把 domcontentloaded 的等待漏掉，
  // 否则桌面只算「页面打开后到首卡」会凭空比手机快几秒。
  const t0 = Date.now()
  await open(page, BASE + '/')
  // 首帧口径：骨架或真实卡片先出现即算首帧目录（1.9.12 冷启动先出同版式骨架）。
  let firstPaintMs = -1
  for (let i = 0; i < 40; i++) {
    const n = await page.locator('.catalog-card').count().catch(() => 0)
    if (n > 0) { firstPaintMs = Date.now() - t0; break }
    await sleep(250)
  }
  // 交互口径：进详情/选线必须等真实三轨卡片，不能把骨架占位当可点卡片。
  const realCards = page.locator('.home-rails:not(.home-rails-skeleton) .catalog-card')
  let cards = 0
  for (let i = 0; i < 90; i++) {
    cards = await realCards.count().catch(() => 0)
    if (cards > 0) break
    await sleep(250)
  }
  const firstCardMs = firstPaintMs > 0 ? firstPaintMs : cards > 0 ? Date.now() - t0 : -1
  const perf = firstPaintMs > 0 ? await readPerf(page) : null

  // 首页头几张常是未上映片（复仇者联盟5 / 沙丘3 之类），采集站没有同名条目，只能给「相近结果」，
  // 那些条目的线路多是弱源，20 秒都不出帧——老脚本还在里面死等，把房间与慢源用例全带崩。
  // 真人做法是换一张能放的：这里按同一逻辑挑第一张有同名源的卡片，并优先点长期稳定的金鹰线。
  // 这台机器（Cloudflare 出口）能过的线路就那几条，冷门片经常一条都不给。
  // 挑卡时只认这些已知能过的线，碰不到就换下一张，避免把「线路全 403」判成产品故障。
  const GOOD_LINES = (process.env.AUDIT_GOOD_LINES ?? '金鹰,量子,艾旦,魔都,爱坤,360').split(',').filter(Boolean)
  let chips = 0
  let chosen = -1
  let ctaText = ''
  let entered = false
  let goodChip = ''
  for (let idx = 0; idx < Math.min(cards, 6); idx++) {
    const card = realCards.nth(idx)
    const view = card.locator('button:has-text("查看")').first()
    for (let i = 0; i < 12; i++) { if (await view.isEnabled().catch(() => false)) break; await sleep(300) }
    if (!(await view.isEnabled().catch(() => false))) continue
    await view.click().catch(() => {})

    let st = { chips: 0, cands: 0 }
    for (let i = 0; i < 40; i++) {
      st = await page.evaluate(() => ({
        chips: document.querySelectorAll('.cms-line-chip').length,
        cands: document.querySelectorAll('.cms-other-item').length,
      }))
      if (st.chips > 0 || st.cands > 0) break
      await sleep(250)
    }
    chips = st.chips
    if (chips > 0) {
      // 1.8.8：详情默认只露前 5 个站点，体检选线前先展开全部，避免漏掉排序靠后的可用线路。
      const more = page.locator('.cms-src-more').first()
      if (await more.isVisible().catch(() => false)) {
        const expanded = await more.getAttribute('aria-expanded').catch(() => null)
        if (expanded !== 'true') {
          await more.click().catch(() => {})
          await sleep(150)
        }
      }
      const texts = await page.evaluate(() => [...document.querySelectorAll('.cms-line-chip')].map(e => e.innerText.replace(/\s+/g, ' ').trim()))
      goodChip = texts.find(t => GOOD_LINES.some(g => t.includes(g))) ?? ''
      if (goodChip) { chosen = idx; break }
    }
    await page.locator('.dt-back').first().click().catch(() => {})
    await sleep(700)
    cards = await realCards.count().catch(() => cards)
  }

  if (chosen < 0) return { cards, firstCardMs, perf, ctaText: '无同名条目卡', entered: false, chips: 0 }

  if (goodChip) {
    const chip = page.locator('.cms-line-chip').filter({ hasText: goodChip.split(' ')[0] }).first()
    if (await chip.isVisible().catch(() => false)) {
      await chip.click().catch(() => {})
      await sleep(400)
    }
  }

  const cta = page.locator('.cms-play-go').first()
  for (let i = 0; i < 20; i++) { if (await cta.isEnabled().catch(() => false)) break; await sleep(500) }
  ctaText = (await cta.innerText().catch(() => '')).trim()
  entered = await cta.isEnabled().catch(() => false)
  await cta.click().catch(() => {})
  // 1.9.3：未抽检 / 已标水印的线路在开播前会弹确认；门禁走「继续播放」完成真实开播链路。
  for (let i = 0; i < 30; i++) {
    const confirm = page.locator('.line-gate-confirm').first()
    if (await confirm.isVisible().catch(() => false)) {
      await confirm.click().catch(() => {})
      break
    }
    const inRoom = await page.evaluate(() => location.search.includes('room=')).catch(() => false)
    if (inRoom) break
    await sleep(100)
  }
  await sleep(3200)
  return { cards, firstCardMs, perf, ctaText, entered, chips, chosen }
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
})
let fatal = null
const perfSummary = { order: 'mobile-first-then-desktop', mobile: null, desktop: null }
try {
  // ---------- 1. 版本 / SW 一致性 ----------
  // 以 /build.json 为准（包含 version / commit / builtAt）；部署切换后边缘可能短暂返回旧缓存，
  // 做几次短重试等版本对齐，避免把部署竞态误判成发布失败。
  const localVer = (readFileSync(join(REPO, 'src/version.ts'), 'utf8').match(/['"](1\.[0-9.]+)['"]/) ?? [])[1] ?? null
  let buildBody = null
  let buildRaw = ''
  for (let attempt = 0; attempt < 6; attempt++) {
    const buildRes = await httpGet(`/build.json?t=${Date.now()}`)
    buildRaw = buildRes.text
    try { buildBody = JSON.parse(buildRes.text) } catch { buildBody = null }
    if (buildBody && String(buildBody.version || '') === localVer) break
    if (attempt < 5) await sleep(1500)
  }
  const onlineVer = buildBody && buildBody.version ? String(buildBody.version) : null
  const onlineCommit = buildBody && buildBody.commit ? String(buildBody.commit) : ''
  check('build-json', '线上 /build.json 返回 JSON（含版本/commit/构建时间）', Boolean(buildBody && onlineVer && buildBody.builtAt), buildBody ? `v${onlineVer} · ${String(onlineCommit).slice(0, 7)} · ${buildBody.builtAt ?? '?'}` : `返回非 JSON：${buildRaw.slice(0, 80)}`)
  check('version', `线上版本 ${onlineVer ?? '未取到'}`, Boolean(onlineVer), `仓库 ${localVer}`)
  if (onlineVer && localVer && onlineVer !== localVer) {
    check('version-sync', '线上版本与仓库一致', false, `线上 ${onlineVer} ≠ 仓库 ${localVer}（疑似忘记发布或回滚）`)
  }

  const sw = await httpGet('/sw.js')
  const onlineGen = (sw.text.match(/only-us-shell-([A-Za-z0-9_-]+)/) ?? [])[1] ?? null
  const revForm = /^[0-9a-f]{10}$/.test(onlineGen ?? '')
  // 跨机器构建产物字节存在平台差异，不拿本地 dist 硬比；只校验线上代际本身是内容指纹形态，
  // 能证明「已不再用手写 vN、改包会自然换代际」，旧机制（v38 这种）会被这条抓出来。
  check('sw', `SW 缓存 ${onlineGen ?? '?'}`, Boolean(onlineGen), revForm ? '内容指纹' : '非指纹格式')
  check('sw-rev', 'SW 缓存代际为内容指纹', Boolean(onlineGen) && revForm, `线上 ${onlineGen ?? '?'}`)

  // ---------- 1a. 在线片源搜索缓存（1.8.11 固化） ----------
  // 同一片名的大小写 / 全角 / 多余空格必须共用缓存：首次可 miss，第二次必须命中（hit 或 hit-l1）且明显快。
  const cmsQueryPath = wd => `/api/cms/search?wd=${encodeURIComponent(wd)}&compact=1`
  const cmsCold = await httpGet(cmsQueryPath('Only Us'))
  let cmsColdBody = null
  try { cmsColdBody = JSON.parse(cmsCold.text) } catch {}
  const cmsColdState = cmsCold.headers?.get('x-catalog-cache') ?? ''
  const cmsWarm = await httpGet(cmsQueryPath('  ＯＮＬＹ　ＵＳ  '))
  let cmsWarmBody = null
  try { cmsWarmBody = JSON.parse(cmsWarm.text) } catch {}
  const cmsWarmState = cmsWarm.headers?.get('x-catalog-cache') ?? ''
  const cmsColdOk = cmsCold.status === 200 && Array.isArray(cmsColdBody?.films) && ['miss', 'hit', 'hit-l1'].includes(cmsColdState)
  const cmsWarmOk = cmsWarm.status === 200 && Array.isArray(cmsWarmBody?.films) && ['hit', 'hit-l1'].includes(cmsWarmState) && cmsWarmBody.films.length === cmsColdBody?.films?.length && cmsWarm.ms < 5000
  check('cms-cache', '片源搜索缓存命中（大小写/全角/空白归一）', cmsColdOk && cmsWarmOk, `${cmsColdState || '?'} ${cmsCold.ms}ms → ${cmsWarmState || '?'} ${cmsWarm.ms}ms · films ${cmsColdBody?.films?.length ?? '?'}/${cmsWarmBody?.films?.length ?? '?'}`)

  // ---------- 1b. 房码守门（服务端语义，纯 HTTP） ----------
  // 回归 1.3.20 的两条铁律：不带 create 的请求绝不能建房；带 create 的必须能建、能读回、能回收。
  // 用随机码，撞上真实房间的概率约 1/10^9，可忽略。
  const randCode = () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    let s = ''
    for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)]
    return s
  }
  const auditClient = `audit-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  const ghostCode = randCode()
  const ghost = await httpPost(`/api/room/${ghostCode}`, {
    clientId: auditClient,
    presence: { ready: false, buffering: false },
  })
  let ghostErr = ''
  try { ghostErr = JSON.parse(ghost.text).code ?? '' } catch {}
  check('room-gate', '错房码 404 且不建房', ghost.status === 404 && ghostErr === 'room_not_found', `POST ${ghostCode} → ${ghost.status} ${ghostErr || ghost.text.slice(0, 50)}`)

  const realCode = randCode()
  const made = await httpPost(`/api/room/${realCode}`, {
    clientId: auditClient,
    create: true,
    presence: { ready: false, buffering: false },
  })
  check('room-create', '新开房 create 请求可建房', made.status === 200 && made.ok, `POST create ${realCode} → ${made.status}`)

  const seen = await httpGet(`/api/room/${realCode}?since=0`)
  let seenBody = {}
  try { seenBody = JSON.parse(seen.text) } catch {}
  check('room-readback', '建房后 presence 可读回', seen.status === 200 && Boolean(seenBody?.presence?.[auditClient]), `presence ${Object.keys(seenBody?.presence ?? {}).length} 个`)

  const left = await httpPost(`/api/room/${realCode}`, { clientId: auditClient, leave: true, final: true })
  let leftBody = {}
  try { leftBody = JSON.parse(left.text) } catch {}
  check('room-release', '最后一人退出后空房回收', left.status === 200 && leftBody.released === true, `POST leave final ${realCode} → ${left.status} released=${leftBody.released}`)

  // ---------- 2. 手机首屏 ----------
  const cm = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, serviceWorkers: 'block' })
  const M = await cm.newPage()
  await installPerfProbe(M)
  const home0 = Date.now()
  const okHome = await open(M, BASE + '/')
  check('mobile-open', '手机首页可打开', okHome)
  let firstCard = -1
  for (let i = 0; i < 48; i++) {
    const n = await M.locator('.catalog-card').count().catch(() => 0)
    if (n > 0) { firstCard = Date.now() - home0; break }
    await sleep(250)
  }
  // 等真实三轨卡片（非骨架）再统计首屏海报，避免把占位卡当海报。
  await M.waitForSelector('.home-rails:not(.home-rails-skeleton) .catalog-card', { timeout: 45000 }).catch(() => {})
  await sleep(1500) // 等分类/海报稳定
  const mPerf = await readPerf(M)
  perfSummary.mobile = { ...(mPerf ?? {}), firstCardPollMs: firstCard }
  const home = await M.evaluate(() => {
    const vh = innerHeight
    const cards = [...document.querySelectorAll('.catalog-card')].filter(e => {
      const r = e.getBoundingClientRect()
      return r.top < vh - 40 && r.bottom > 0 && r.left < innerWidth - 40 && r.right > 0
    })
    const posters = cards.map(e => {
      const img = e.querySelector('img')
      return { ok: Boolean(img && img.complete && img.naturalWidth > 0), src: img?.currentSrc?.slice(0, 80) ?? '' }
    })
    const parts = ['.hero', '.discover-search', '.join-entry', '.genre-chips', '.first-hint'].map(s => {
      const e = document.querySelector(s); if (!e) return null
      const r = e.getBoundingClientRect()
      return { s, top: Math.round(r.top), h: Math.round(r.height) }
    }).filter(Boolean)
    return { posters: cards.length, postersOk: posters.filter(p => p.ok).length, parts }
  })
  const hero = home.parts.find(p => p.s === '.hero')?.h ?? 0
  check('m-posters', '手机首屏露出海报 ≥ 2', home.posters >= 2, `${home.posters} 张，图可用 ${home.postersOk}/${home.posters}`)
  check('m-posters-img', '首屏海报图片全部加载', home.posters > 0 && home.postersOk === home.posters, `${home.postersOk}/${home.posters}`)
  check('m-hero', 'hero 高度 ≤ 430', hero > 0 && hero <= 430, `${hero}px`)
  check('m-ttfc', '首页首帧目录 ≤ 6 秒', firstCard > 0 && firstCard <= 6000, `${firstCard}ms · DOM ${mPerf?.domFirstCardMs ?? '-'}ms · JS ${mPerf?.js?.ms ?? '-'}ms · trending ${mPerf?.trending?.ms ?? '-'}ms`)
  await M.screenshot({ path: join(SHOTS, 'mobile-home.png') }).catch(() => {})
  await cm.close()

  // ---------- 3. 进房 + 侧栏推进 ----------
  const ctx = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  const P = await ctx.newPage()
  const entry = await enterRoom(P)
  perfSummary.desktop = entry.perf ? { ...entry.perf, firstCardPollMs: entry.firstCardMs } : null
  check('entry', '详情页 CTA 可点', entry.entered, entry.ctaText)
  check('d-ttfc', '桌面首帧目录 ≤ 5 秒', entry.firstCardMs > 0 && entry.firstCardMs <= 5000, `${entry.firstCardMs}ms · DOM ${entry.perf?.domFirstCardMs ?? '-'}ms · JS ${entry.perf?.js?.ms ?? '-'}ms · trending ${entry.perf?.trending?.ms ?? '-'}ms`)
  const room = await P.evaluate(() => ({
    hasVideo: Boolean(document.querySelector('video')),
    pill: (document.querySelector('.status-full')?.innerText ?? document.querySelector('.status-pill')?.innerText ?? '').replace(/\s+/g, ' ').trim(),
  }))
  check('room-video', '房间存在播放器', room.hasVideo, room.pill)

  const detailBtn = P.locator('button:has-text("详情")').first()
  let side = { ok: false, detail: '无详情按钮' }
  for (let i = 0; i < 6; i++) { if (await detailBtn.isVisible().catch(() => false)) break; await sleep(500) }
  if (await detailBtn.isVisible().catch(() => false)) {
    await detailBtn.click().catch(() => {})
    await sleep(600)
    side = await P.evaluate(() => {
      const b = document.querySelector('.side-back')
      if (!b) return { ok: false, detail: '无返回按钮' }
      const r = b.getBoundingClientRect()
      return { ok: r.width > 0 && r.height > 0, detail: JSON.stringify({ text: b.innerText.trim(), w: Math.round(r.width), h: Math.round(r.height) }) }
    })
  }
  check('side-push', '详情推进后出现返回选集', side.ok, side.detail)
  if (side.ok) {
    await P.evaluate(() => document.querySelector('.side-back')?.click())
    await sleep(500)
    const back = await P.evaluate(() => !document.querySelector('.side-back'))
    check('side-back', '返回后退回选集', back)
  }
  await P.screenshot({ path: join(SHOTS, 'room-side.png') }).catch(() => {})

  // ---------- 4. 慢源守门 ----------
  // 1.3.49 起改成硬断言：只要 20 秒内没出帧就是 FAIL，不再「或者已经正常出帧」糊过去。
  // 原来 readyState=4 直接 PASS，等于换线分支一次没走到也能绿——四版换线逻辑就这么裸奔了四天。
  let toast = ''
  let rs = -1
  let swapped = false
  for (let i = 0; i < 20; i++) {
    await sleep(1000)
    const s = await P.evaluate(() => ({
      toast: (document.querySelector('.player-toast')?.innerText ?? '').replace(/\s+/g, ' '),
      rs: document.querySelector('video')?.readyState ?? -1,
    }))
    toast = s.toast; rs = s.rs
    if (/自动换/.test(toast)) swapped = true
    if (rs >= 3) break
  }
  check(
    'slow-source',
    '慢源 20 秒内必须出帧',
    rs >= 3,
    `readyState=${rs}${swapped ? ' 走过换线' : ' 未换线'} toast="${toast}"`,
  )
  await P.screenshot({ path: join(SHOTS, 'room-player.png') }).catch(() => {})

  // ---------- 4b. 换线链路必须每天被真实触发一次 ----------
  // 慢源大部分时候本来就能出帧，上面那条只证明「能用」，证明不了「坏了会换」。
  // 这里强制 A 线路返回 403，看它会不会自动换到 B 出帧——覆盖死线秒切这条主路径。
  try {
    const env = { ...process.env, BASE, CHROME_PATH: CHROME, SCENARIOS: 'blocked', SHOTS }
    const out = execSync(`node "${join(REPO, 'scripts/audit/hard-fail-failover.mjs')}"`, {
      env,
      encoding: 'utf8',
      timeout: 90_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const frame = /首帧 (\d+)ms/.exec(out)?.[1] ?? ''
    check('failover-live', '死线 403 会自动换线并出帧', true, `firstFrameAt=${frame}ms`)
  } catch (error) {
    const out = `${error?.stdout ?? ''}${error?.stderr ?? ''}`.replace(/\s+/g, ' ').slice(-260)
    check('failover-live', '死线 403 会自动换线并出帧', false, out || '脚本异常')
  }

  // 断网感知（依赖 navigator.onLine，可在生产直接模拟）
  if (DEEP) {
    await ctx.setOffline(true)
    let bar = ''
    for (let i = 0; i < 12; i++) {
      await sleep(500)
      bar = await P.evaluate(() => (document.querySelector('.link-bar')?.innerText ?? '').replace(/\s+/g, ' '))
      if (bar) break
    }
    check('offline-bar', '断网 6 秒内出现链路横幅', Boolean(bar), bar)
    await ctx.setOffline(false)
    let cleared = false
    for (let i = 0; i < 30; i++) {
      await sleep(500)
      const gone = await P.evaluate(() => !document.querySelector('.link-bar'))
      if (gone) { cleared = true; break }
    }
    check('offline-recover', '恢复网络后横幅消失', cleared)
    await P.screenshot({ path: join(SHOTS, 'offline-recover.png') }).catch(() => {})
  }

  // 深度：多部片轮换，验证换线不是只对某一条线路生效
  if (DEEP) {
    const hits = []
    for (let round = 1; round <= 3; round++) {
      const c2 = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
      const Q = await c2.newPage()
      try {
        const e = await enterRoom(Q)
        if (!e.entered) { hits.push({ round, swapped: false, why: 'CTA 不可用' }); continue }
        let hit = null
        for (let i = 0; i < 18; i++) {
          await sleep(1000)
          const s = await Q.evaluate(() => ({
            toast: (document.querySelector('.player-toast')?.innerText ?? '').replace(/\s+/g, ' '),
            rs: document.querySelector('video')?.readyState ?? -1,
          }))
          if (/自动换/.test(s.toast)) { hit = { t: i + 1, toast: s.toast }; break }
          if (s.rs >= 3) { hit = { t: i + 1, rs: s.rs }; break }
        }
        hits.push({ round, ...(hit ?? { why: '18s 无帧无换线' }) })
        await Q.screenshot({ path: join(SHOTS, `deep-${round}.png`) }).catch(() => {})
      } finally { await c2.close() }
    }
    info('deep-rounds', '多片轮换结果', JSON.stringify(hits))
    check('deep-any', '深度轮换至少 2/3 部片正常出帧或成功换线', hits.filter(h => h.rs >= 3 || h.toast).length >= 2, JSON.stringify(hits.map(h => h.toast ? 'swapped' : h.rs >= 3 ? 'ok' : 'dead')))
  }
  await ctx.close()
} catch (e) {
  fatal = String(e?.stack ?? e)
  console.error('FATAL', fatal)
} finally {
  await br.close()
}

console.log(`PERF  手机首屏（冷启动，先测） · ${formatPerf(perfSummary.mobile)}`)
console.log(`PERF  桌面首屏（冷启动，后测） · ${formatPerf(perfSummary.desktop)}`)
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
const payload = {
  at: new Date().toISOString(),
  base: BASE,
  deep: DEEP,
  commit: (() => { try { return execSync('git rev-parse --short HEAD', { cwd: REPO }).toString().trim() } catch { return null } })(),
  fatal,
  passed: res.filter(r => r.ok).length,
  total: res.length,
  failed: res.filter(r => !r.ok).map(r => `${r.id}: ${r.name}${r.detail ? ' · ' + r.detail : ''}`),
  results: res,
  perf: perfSummary,
}
writeFileSync(join(OUT, `${stamp}.json`), JSON.stringify(payload, null, 2))
writeFileSync(join(OUT, 'latest.json'), JSON.stringify(payload, null, 2))
console.log(`\n${payload.passed}/${payload.total} PASS · 报告 ${join(OUT, 'latest.json')}`)
if (fatal) process.exitCode = 2
else if (payload.failed.length) process.exitCode = 1
