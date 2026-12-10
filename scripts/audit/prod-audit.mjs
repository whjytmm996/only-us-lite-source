/**
 * Only Us 生产体检（每日定时任务调用）
 *
 * 用法：
 *   node scripts/audit/prod-audit.mjs            # 核心项，约 60-80 秒
 *   node scripts/audit/prod-audit.mjs --deep     # 加深：4 部片换线轮换 + 断网感知，约 3-4 分钟
 *   node scripts/audit/prod-audit.mjs --out <json路径> --shots <截图目录>
 *
 * 检查：线上版本 / SW 代际是否与仓库一致、房码守门（错码 404、create 才建房）、
 *       手机首屏指标与海报、首页响应、进房 CTA、播放器、侧栏推进返回、慢源 12 秒自动换线。
 * 退出码：0 全过；1 有 FAIL；2 探测本身失败（打不开页面/代理挂了）。
 */
import { chromium } from 'playwright-core'
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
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
      const r = await fetch(BASE + path, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
      return { ok: r.ok, status: r.status, text: await r.text() }
    } catch (e) {
      if (i === 2) return { ok: false, status: 0, text: String(e?.message ?? e) }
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

// 进房：首页 → 查看 → CTA → 房间。返回 { ctaText, entered }
async function enterRoom(page) {
  await open(page, BASE + '/')
  const t0 = Date.now()
  let cards = 0
  for (let i = 0; i < 40; i++) {
    cards = await page.locator('.catalog-card').count().catch(() => 0)
    if (cards > 0) break
    await sleep(250)
  }
  const firstCardMs = cards > 0 ? Date.now() - t0 : -1

  const view = page.locator('button:has-text("查看")').first()
  for (let i = 0; i < 16; i++) { if (await view.isEnabled().catch(() => false)) break; await sleep(400) }
  await view.click().catch(() => {})
  await sleep(1600)
  const cta = page.locator('button:has-text("和 TA 一起看"), button:has-text("看预告片")').first()
  for (let i = 0; i < 20; i++) { if (await cta.isEnabled().catch(() => false)) break; await sleep(500) }
  const ctaText = (await cta.innerText().catch(() => '')).trim()
  const entered = await cta.isEnabled().catch(() => false)
  await cta.click().catch(() => {})
  await sleep(3200)
  return { cards, firstCardMs, ctaText, entered }
}

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
})
let fatal = null
try {
  // ---------- 1. 版本 / SW 一致性 ----------
  const ver = await httpGet('/version.json')
  let onlineVer = null
  try { onlineVer = JSON.parse(ver.text).version } catch {}
  const localVer = (readFileSync(join(REPO, 'src/version.ts'), 'utf8').match(/['"](1\.[0-9.]+)['"]/) ?? [])[1] ?? null
  check('version', `线上版本 ${onlineVer ?? '未取到'}`, Boolean(onlineVer), `仓库 ${localVer}`)
  if (onlineVer && localVer && onlineVer !== localVer) {
    check('version-sync', '线上版本与仓库一致', false, `线上 ${onlineVer} ≠ 仓库 ${localVer}（疑似忘记发布或回滚）`)
  }

  const sw = await httpGet('/sw.js')
  const onlineGen = (sw.text.match(/only-us-shell-([A-Za-z0-9_-]+)/) ?? [])[1] ?? null
  const distSw = join(REPO, 'dist/sw.js')
  const localRaw = readFileSync(existsSync(distSw) ? distSw : join(REPO, 'public/sw.js'), 'utf8')
  const localGen = (localRaw.match(/only-us-shell-([A-Za-z0-9_-]+)/) ?? [])[1] ?? null
  const localPlaceholder = localGen === '__REV__'
  check('sw', `SW 缓存 ${onlineGen ?? '?'}`, Boolean(onlineGen), localPlaceholder ? '仓库占位（未构建）' : `仓库 ${localGen}`)
  if (onlineGen && localGen && !localPlaceholder && onlineGen !== localGen) {
    check('sw-sync', 'SW 缓存代际与构建一致', false, `线上 ${onlineGen} ≠ 本地 ${localGen}（疑似部署了旧包）`)
  }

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
  const home0 = Date.now()
  const okHome = await open(M, BASE + '/')
  check('mobile-open', '手机首页可打开', okHome)
  let firstCard = -1
  for (let i = 0; i < 48; i++) {
    const n = await M.locator('.catalog-card').count().catch(() => 0)
    if (n > 0) { firstCard = Date.now() - home0; break }
    await sleep(250)
  }
  await sleep(5000) // 等分类/海报稳定
  const home = await M.evaluate(() => {
    const vh = innerHeight
    const cards = [...document.querySelectorAll('.catalog-card')].filter(e => {
      const r = e.getBoundingClientRect()
      return r.top < vh - 40 && r.bottom > 0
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
  check('m-ttfc', '首页首帧目录 ≤ 6 秒', firstCard > 0 && firstCard <= 6000, `${firstCard}ms`)
  await M.screenshot({ path: join(SHOTS, 'mobile-home.png') }).catch(() => {})
  await cm.close()

  // ---------- 3. 进房 + 侧栏推进 ----------
  const ctx = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  const P = await ctx.newPage()
  const entry = await enterRoom(P)
  check('entry', '详情页 CTA 可点', entry.entered, entry.ctaText)
  check('d-ttfc', '桌面首帧目录 ≤ 5 秒', entry.firstCardMs > 0 && entry.firstCardMs <= 5000, `${entry.firstCardMs}ms`)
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
  let toast = ''
  let rs = -1
  for (let i = 0; i < 16; i++) {
    await sleep(1000)
    const s = await P.evaluate(() => ({
      toast: (document.querySelector('.player-toast')?.innerText ?? '').replace(/\s+/g, ' '),
      rs: document.querySelector('video')?.readyState ?? -1,
    }))
    toast = s.toast; rs = s.rs
    if (/自动换/.test(toast)) break
    if (rs >= 3) break
  }
  check('slow-source', '慢源 12 秒自动换线（或已正常出帧）', /自动换/.test(toast) || rs >= 3, `toast="${toast}" readyState=${rs}`)
  await P.screenshot({ path: join(SHOTS, 'room-player.png') }).catch(() => {})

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
}
writeFileSync(join(OUT, `${stamp}.json`), JSON.stringify(payload, null, 2))
writeFileSync(join(OUT, 'latest.json'), JSON.stringify(payload, null, 2))
console.log(`\n${payload.passed}/${payload.total} PASS · 报告 ${join(OUT, 'latest.json')}`)
if (fatal) process.exitCode = 2
else if (payload.failed.length) process.exitCode = 1
