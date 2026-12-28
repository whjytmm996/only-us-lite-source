/**
 * 1.8.4 后台可视化 + 地区 + 基础防护 + 日志/快检回归（仅本地 dev server，不跑生产）：
 *   1) 先停掉 wrangler dev，铺样例数据（直接写本地 D1，避免与 dev server 抢写）：
 *      LOCAL_DB=.wrangler/state/v3/d1/miniflare-D1DatabaseObject/<id>.sqlite \
 *        node scripts/audit/admin-insights-ui.mjs --seed
 *   2) 启动 dev server 后跑回归：
 *      BASE=http://127.0.0.1:4174 ADMIN_TOKEN=localtest CHROME_PATH=/usr/local/bin/chromium \
 *        node scripts/audit/admin-insights-ui.mjs
 *
 * 覆盖：
 * - whoami 返回 IP + 地区；页面访问写入 visits 地区并进 visit_daily 聚合
 * - 后台令牌错误 5 次 / 15 分钟 → 第 6 次 429 admin_locked；同 IP 有效令牌仍 200
 * - 限流越界 → rate_limit 事件；阈值命中 → 自动临时封禁 + auto_block 事件；封禁页记 blocked_hit
 * - insights 返回趋势 / 地区 / 安全 / 提示；桌面与手机后台总览、安全页可视化、筛选、无横向溢出、无报错
 */
import { chromium } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const BASE = (process.env.BASE || 'http://127.0.0.1:4174').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'localtest'
const LOCAL_DB = process.env.LOCAL_DB || ''
const SHOTS = process.env.SHOTS || '/home/user/shots/1.8.4'
fs.mkdirSync(SHOTS, { recursive: true })

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function request(url, options = {}) {
  const res = await fetch(`${BASE}${url}`, { ...options, signal: AbortSignal.timeout(15000) })
  const text = await res.text()
  let body = null
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.status, body, text }
}
const adminGet = (url, ip = '198.51.100.20') => request(url, { headers: { 'x-admin-token': ADMIN_TOKEN, 'cf-connecting-ip': ip } })
const adminPut = (url, data, ip = '198.51.100.20') =>
  request(url, { method: 'PUT', headers: { 'x-admin-token': ADMIN_TOKEN, 'cf-connecting-ip': ip, 'content-type': 'application/json' }, body: JSON.stringify(data) })
const adminDelete = (url, ip = '198.51.100.20') =>
  request(url, { method: 'DELETE', headers: { 'x-admin-token': ADMIN_TOKEN, 'cf-connecting-ip': ip } })

// 0) --seed：只在 dev server 停止时直接写本地 D1，保证数据不被 dev 连接页缓存覆盖
const seedRows = [
  ['CN', 'Beijing', 'Beijing', 128, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', '/'],
  ['CN', 'Shanghai', 'Shanghai', 86, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126 Safari/537.36', '/'],
  ['JP', 'Tokyo', 'Shibuya', 42, 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126 Mobile', '/'],
  ['SG', 'Central Singapore', 'Singapore', 19, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edge/126', '/'],
  ['US', 'California', 'Los Angeles', 14, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15', '/'],
  ['DE', 'Hesse', 'Frankfurt', 11, 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126', '/'],
  ['CN', 'Zhejiang', 'Hangzhou', 9, 'curl/8.5.0', '/'],
]
const dayKey = ts => new Date(ts + 8 * 3600_000).toISOString().slice(0, 10)
if (process.argv.includes('--seed')) {
  if (!LOCAL_DB) throw new Error('--seed 需要 LOCAL_DB=<本地 D1 sqlite 绝对路径>')
  const abs = path.resolve(LOCAL_DB)
  if (!fs.existsSync(abs)) throw new Error(`LOCAL_DB 不存在: ${abs}`)
  const now = Date.now()
  const db = new DatabaseSync(abs)
  for (const table of ['visits', 'visit_daily', 'security_events', 'ip_blocklist', 'rate_limit']) db.exec(`DELETE FROM ${table}`)
  db.exec("DELETE FROM sqlite_sequence WHERE name = 'security_events'")
  const historyTotals = [31, 38, 42, 49, 52, 58, 27]
  for (let i = 0; i < historyTotals.length; i++) {
    const dayTs = now - (6 - i) * 86_400_000
    const day = dayKey(dayTs)
    const total = historyTotals[i]
    for (let idx = 0; idx < seedRows.length; idx++) {
      const [country, region, city, weight, ua, lastPath] = seedRows[idx]
      let hits = Math.round(total * weight / 309)
      if (idx < 6 && hits < 1) hits = 1
      if (idx === 6 && i === 6) hits = 0
      if (hits <= 0) continue
      const ip = `198.51.100.${21 + idx}`
      db.prepare('INSERT INTO visit_daily (day, ip, hits, country, region, city, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(day, ip, hits, country, region, city, dayTs - 3600_000, dayTs)
      if (i === 6) {
        db.prepare('INSERT INTO visits (ip, first_at, last_at, hits, ua, country, region, city, last_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(ip, now - 3 * 86_400_000, dayTs, hits, ua, country, region, city, lastPath)
      }
    }
  }
  // 自动访问 UA 样例 + 预置访问过、稍后会被自动封禁的 IP（供「已封禁」筛选验证）
  db.prepare("INSERT INTO visits (ip, first_at, last_at, hits, ua, country, region, city, last_path) VALUES ('203.0.113.200', ?, ?, 17, 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'US', 'Virginia', 'Ashburn', '/api/cms/search')")
    .run(now - 500_000, now - 60_000)
  db.prepare("INSERT INTO visits (ip, first_at, last_at, hits, ua, country, region, city, last_path) VALUES ('203.0.113.77', ?, ?, 6, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126', 'CN', 'Beijing', 'Beijing', '/api/catalog/search')")
    .run(now - 900_000, now - 400_000)
  db.close()
  console.log('已铺设本地可视化样例数据（7 天 / 6 地区 / 自动访问 / 待封禁 IP）')
  process.exit(0)
}

// 1) 版本
const version = await request('/version.json')
check('线上版本 1.8.4', version.body?.version === '1.8.4', JSON.stringify(version.body))
const swText = await request('/sw.js')
check('SW 代际包含新版资源指纹', /only-us-shell-[a-f0-9]{10}/.test(String(swText.text)), (String(swText.text).match(/only-us-shell-[a-f0-9]+/) || [''])[0])

// 3) whoami + 访客地区写入
const who = await adminGet('/api/admin/whoami', '198.51.100.90')
check('whoami 返回 IP 与地区字段', who.status === 200 && who.body?.ip === '198.51.100.90' && typeof who.body.country === 'string' && typeof who.body.region === 'string' && typeof who.body.city === 'string', JSON.stringify(who.body))

const visitIp = '198.51.100.91'
await request('/', { headers: { 'cf-connecting-ip': visitIp, 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148' } })
await sleep(350)
const visitsRes = await adminGet('/api/admin/visits')
const newVisit = (visitsRes.body?.visits || []).find(row => row.ip === visitIp)
check('页面访问写入访客记录', Boolean(newVisit), newVisit ? `${newVisit.country}/${newVisit.region}/${newVisit.city}` : 'missing')
check('访客记录带地区（国家 + 省/市）', Boolean(newVisit && newVisit.country && (newVisit.region || newVisit.city)), newVisit ? JSON.stringify({ country: newVisit.country, region: newVisit.region, city: newVisit.city }) : 'missing')

// 4) 基础防护：令牌错误 5 次锁定 & 有效令牌放行
const lockIp = '198.51.100.53'
const failCodes = []
for (let i = 0; i < 6; i++) {
  const bad = await request('/api/admin/whoami', { headers: { 'x-admin-token': 'wrong-token', 'cf-connecting-ip': lockIp } })
  failCodes.push({ status: bad.status, code: bad.body?.code })
}
check('错误令牌前 5 次 401 / 第 6 次 429 锁定', failCodes.slice(0, 5).every(x => x.status === 401 && x.code === 'unauthorized') && failCodes[5].status === 429 && failCodes[5].code === 'admin_locked', JSON.stringify(failCodes))
const validAfterLock = await adminGet('/api/admin/whoami', lockIp)
check('同 IP 有效令牌不受令牌锁定影响', validAfterLock.status === 200 && validAfterLock.body?.ip === lockIp, `${validAfterLock.status}`)

// 5) 基础防护：限流越界 → 自动临时封禁 → 封禁命中
const overview = await adminGet('/api/admin/overview')
const cfg = overview.body?.config || {}
const savedConfig = {
  rl_content_per_min: cfg.rl_content_per_min ?? '60',
  auto_block_enabled: cfg.auto_block_enabled ?? '1',
  auto_block_threshold: cfg.auto_block_threshold ?? '3',
  auto_block_minutes: cfg.auto_block_minutes ?? '10',
}
const restoreConfig = async () => {
  for (const [key, value] of Object.entries(savedConfig)) await adminPut('/api/admin/config', { key, value })
}
const blockIp = '203.0.113.77'
let rateOk = false
let autoBlockOk = false
let blockedPageOk = false
try {
  await adminPut('/api/admin/config', { key: 'rl_content_per_min', value: '1' })
  await adminPut('/api/admin/config', { key: 'auto_block_enabled', value: '1' })
  await adminPut('/api/admin/config', { key: 'auto_block_threshold', value: '1' })
  await adminPut('/api/admin/config', { key: 'auto_block_minutes', value: '10' })
  const first = await request('/api/catalog/search?q=audit', { headers: { 'cf-connecting-ip': blockIp } })
  const second = await request('/api/catalog/search?q=audit', { headers: { 'cf-connecting-ip': blockIp } })
  rateOk = first.status !== 429 && second.status === 429 && second.body?.code === 'rate_limited'
  await sleep(450)
  const blocks = await adminGet('/api/admin/blocklist')
  const blockedRow = (blocks.body?.blocked || []).find(row => row.ip === blockIp)
  autoBlockOk = Boolean(blockedRow && /自动临时封禁/.test(blockedRow.reason) && blockedRow.expires_at > Date.now())
  const blockedPage = await request('/', { headers: { 'cf-connecting-ip': blockIp } })
  blockedPageOk = blockedPage.status === 403
  await sleep(350)
} catch (error) {
  console.log('防护测试异常', error)
} finally {
  await restoreConfig().catch(() => undefined)
}

// 6) insights 汇总
await sleep(250)
const insightsRes = await adminGet('/api/admin/insights?days=7')
const insights = insightsRes.body || {}
const byKind = insights.security?.byKind || {}
const recent = insights.security?.recent || []
const days = insights.traffic?.days || []
const geo = insights.geo || []
check('insights 返回 7 天趋势', insightsRes.status === 200 && insights.days === 7 && days.length === 7 && days[6].day === dayKey(Date.now()) && insights.traffic?.todayHits > 0, `days=${days.length} today=${insights.traffic?.todayHits} total=${insights.traffic?.totalHits}`)
check('insights 地区分布多地区排序', geo.length >= 5 && geo[0].hits >= geo[1].hits && geo.some(g => g.country === 'JP') && geo.some(g => g.country === 'US'), geo.slice(0, 4).map(g => `${g.country}:${g.hits}`).join(' '))
check('insights 汇总安全事件与智能提示', (byKind.auth_locked || 0) >= 1 && (byKind.auth_fail || 0) >= 5 && Boolean(insights.status) && Array.isArray(insights.hints) && insights.hints.length > 0, JSON.stringify(byKind))
check('限流越界返回 429 rate_limited', rateOk, '')
check('自动临时封禁写入黑名单（到期自动解封）', autoBlockOk, (await adminGet('/api/admin/blocklist')).body?.blocked?.find(r => r.ip === blockIp)?.reason || 'no-row')
check('封禁 IP 访问页面返回 403', blockedPageOk, '')
check('insights 含 rate_limit / auto_block / blocked_hit 事件', ['rate_limit', 'auto_block', 'blocked_hit'].every(kind => recent.some(event => event.kind === kind)), recent.slice(0, 8).map(e => e.kind).join(','))

// 7) 浏览器 UI：桌面 / 手机
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const uiErrors = []
for (const [name, viewport] of [['desktop', { width: 1440, height: 1100 }], ['mobile', { width: 390, height: 844 }]]) {
  const ctx = await browser.newContext({ viewport })
  const page = await ctx.newPage()
  page.on('pageerror', error => uiErrors.push(`${name}: ${String(error?.message ?? error).slice(0, 180)}`))
  page.on('console', msg => { if (msg.type() === 'error') uiErrors.push(`${name}: console ${msg.text().slice(0, 160)}`) })
  await page.addInitScript(() => sessionStorage.setItem('only-us-admin-token', 'localtest'))
  await page.goto(`${BASE}/admin`, { waitUntil: 'networkidle' })
  await page.waitForSelector('.admin-hero-panel', { timeout: 15000 })
  await page.waitForSelector('.admin-chart-col', { timeout: 15000 })
  await page.waitForTimeout(500)
  const overviewState = await page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
    kpis: [...document.querySelectorAll('.admin-kpi')].map(n => n.innerText.replace(/\n/g, ' ')),
    status: document.querySelector('.admin-status-pill')?.innerText.trim(),
    chartCols: document.querySelectorAll('.admin-chart-col').length,
    nonZeroBars: [...document.querySelectorAll('.admin-chart-col')].filter(col => Number(col.querySelector('.admin-chart-val')?.textContent) > 0).length,
    hints: [...document.querySelectorAll('.admin-hint')].map(n => n.innerText.replace(/\n/g, ' ')),
    geo: [...document.querySelectorAll('.admin-geo-row')].map(n => n.innerText.replace(/\n/g, ' ')),
    events: document.querySelectorAll('.admin-event-list li').length,
    lights: document.querySelectorAll('.admin-light').length,
  }))
  const overviewPass = overviewState.scrollW <= overviewState.innerW + 1 && overviewState.kpis.length === 4 && overviewState.chartCols === 7 && overviewState.nonZeroBars >= 4 && overviewState.hints.length >= 1 && overviewState.geo.length >= 5 && overviewState.events >= 3 && overviewState.lights === 6
  check(`${name} 总览仪表盘（KPI/趋势/地区/建议/灯）无溢出`, overviewPass, JSON.stringify({ scrollW: overviewState.scrollW, innerW: overviewState.innerW, kpis: overviewState.kpis.length, bars: overviewState.nonZeroBars, hints: overviewState.hints.length, geo: overviewState.geo.length, events: overviewState.events }))
  check(`${name} 地区名称中文化`, overviewState.geo.some(text => /日本/.test(text)) && overviewState.geo.some(text => /东京|涩谷/.test(text)), overviewState.geo[0] || '')
  await page.screenshot({ path: path.join(SHOTS, `local-${name}-overview.png`), fullPage: true })

  // 智能建议点击可跳转：找到带「查看」的建议，跳到对应 tab 后再切回总览
  const hintButton = page.locator('.admin-hint button').first()
  if (await hintButton.count()) {
    await hintButton.click()
    await page.waitForTimeout(350)
    const jumped = await page.evaluate(() => !document.querySelector('.admin-hero-panel') && Boolean(document.querySelector('.admin-tabs button.active')))
    check(`${name} 智能建议「查看」能跳到对应页`, jumped, await page.locator('.admin-tabs button.active').innerText().catch(() => ''))
    await page.locator('.admin-tabs button', { hasText: '总览' }).click()
    await page.waitForSelector('.admin-hero-panel', { timeout: 10000 })
  } else {
    check(`${name} 智能建议「查看」能跳到对应页`, false, '无按钮')
  }

  await page.locator('.admin-tabs button', { hasText: '安全' }).click()
  await page.waitForSelector('.admin-security-hero', { timeout: 10000 })
  await page.waitForSelector('.admin-visit-item', { timeout: 10000 })
  await page.waitForTimeout(450)
  const securityState = await page.evaluate(() => {
    const msgBtn = [...document.querySelectorAll('.admin-inline button')].find(btn => btn.textContent?.trim() === '保存')
    const rect = msgBtn?.getBoundingClientRect()
    return {
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      hero: document.querySelector('.admin-security-ip')?.innerText.replace(/\n/g, ' | '),
      filters: [...document.querySelectorAll('.admin-visit-filters button')].map(n => n.innerText.trim()),
      visits: document.querySelectorAll('.admin-visit-item').length,
      geoBadges: [...document.querySelectorAll('.admin-geo-badge')].map(n => n.textContent?.trim() || ''),
      botBadges: document.querySelectorAll('.admin-badge.is-bot').length,
      autoToggle: [...document.querySelectorAll('.admin-row strong')].some(n => n.textContent?.includes('自动临时封禁')),
      autoInputs: [...document.querySelectorAll('.admin-rl-grid-2 input')].map(n => n.value),
      msgBtn: rect ? { w: Math.round(rect.width), h: Math.round(rect.height) } : null,
    }
  })
  const securityPass = securityState.scrollW <= securityState.innerW + 1 && /当前后台 IP/.test(securityState.hero || '') && securityState.filters.length === 4 && securityState.visits >= 6 && securityState.geoBadges.some(text => text.includes('日本')) && securityState.botBadges >= 1 && securityState.autoToggle && securityState.autoInputs.join(',') === '3,10' && securityState.msgBtn && securityState.msgBtn.w >= securityState.msgBtn.h
  check(`${name} 安全页（当前 IP 地区/筛选/徽章/自动防护参数）`, securityPass, JSON.stringify({ scrollW: securityState.scrollW, innerW: securityState.innerW, filters: securityState.filters, visits: securityState.visits, autoInputs: securityState.autoInputs, msgBtn: securityState.msgBtn }))

  await page.locator('.admin-visit-filters button', { hasText: '自动访问' }).click()
  await page.waitForTimeout(250)
  const botFiltered = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.admin-visit-item')]
    return { count: rows.length, allBot: rows.length > 0 && rows.every(row => row.querySelector('.admin-badge.is-bot')) }
  })
  check(`${name} 访客「自动访问」筛选准确`, botFiltered.allBot && botFiltered.count >= 1, JSON.stringify(botFiltered))
  await page.locator('.admin-visit-filters button', { hasText: '全部' }).click()
  await page.locator('.admin-visit-filters button', { hasText: '已封禁' }).click()
  await page.waitForTimeout(250)
  const blockedFiltered = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.admin-visit-item')]
    return { count: rows.length, allBlocked: rows.length > 0 && rows.every(row => row.querySelector('.admin-badge.is-blocked')), hasTestIp: rows.some(row => row.innerText.includes('203.0.113.77')) }
  })
  check(`${name} 访客「已封禁」筛选准确`, blockedFiltered.allBlocked && blockedFiltered.hasTestIp, JSON.stringify(blockedFiltered))
  await page.locator('.admin-visit-filters button', { hasText: '全部' }).click()
  await page.fill('.admin-visit-tools input', '东京')
  await page.waitForTimeout(250)
  const searchRows = await page.locator('.admin-visit-item').count()
  check(`${name} 访客按地区搜索（东京）`, searchRows >= 1, `rows=${searchRows}`)
  await page.fill('.admin-visit-tools input', '')
  await page.screenshot({ path: path.join(SHOTS, `local-${name}-security.png`), fullPage: true })

  // 发布与体检：浏览器快检必须 3/3 PASS，且目录探测打到现行热门片库接口
  await page.locator('.admin-tabs button', { hasText: '发布与体检' }).click()
  await page.waitForSelector('.admin-probe-all', { timeout: 10000 })
  await page.locator('.admin-probe-all', { hasText: '浏览器快检' }).click()
  await page.waitForSelector('.admin-table tbody tr', { timeout: 15000 })
  await page.waitForTimeout(400)
  const quickState = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.admin-table tbody tr')].map(tr => [...tr.querySelectorAll('td')].map(td => td.innerText.trim()))
    return {
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      rows,
      hint: [...document.querySelectorAll('.admin-probe-bar')]
        .find(bar => [...bar.querySelectorAll('button')].some(btn => (btn.textContent || '').includes('浏览器快检')))
        ?.querySelector('.admin-probe-hint')?.innerText || '',
    }
  })
  const catalogRow = quickState.rows.find(row => row[0] === '热门片库')
  check(`${name} 浏览器快检全部 PASS（不再打错接口）`, quickState.rows.length === 3 && quickState.rows.every(row => row[1] === 'PASS') && Boolean(catalogRow) && /[1-9]\d* 部/.test(catalogRow[3] || '') && quickState.scrollW <= quickState.innerW + 1, JSON.stringify({ rows: quickState.rows, scrollW: quickState.scrollW, innerW: quickState.innerW }))
  check(`${name} 发布页文案指向现行流程（无写死 18 项）`, /热门片库/.test(quickState.hint) && /push-report\.mjs/.test(quickState.hint) && !/18 项/.test(quickState.hint), quickState.hint)

  // 日志：本机诊断日志（先塞一条样例记录）+ 服务端事件区
  await page.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('onlyus.lite.v2', 1)
      req.onupgradeneeded = () => {
        const db = req.result
        for (const storeName of ['films', 'sources', 'progress', 'diagnostics', 'settings']) {
          if (!db.objectStoreNames.contains(storeName)) {
            const store = db.createObjectStore(storeName, { keyPath: storeName === 'sources' ? 'id' : storeName === 'progress' ? 'filmId' : storeName === 'settings' ? 'key' : 'id' })
            if (storeName === 'sources') store.createIndex('filmId', 'filmId', { unique: false })
          }
        }
      }
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction('diagnostics', 'readwrite')
        tx.objectStore('diagnostics').put({ id: 'audit-ui-seed-1', at: Date.now() - 1500, scope: 'player', filmTitle: '本地回归样例', stage: 'fragment', reason: '本地模拟分片失败', version: '1.8.4' })
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      }
      req.onerror = () => reject(req.error)
    })
  })
  await page.locator('.admin-tabs button', { hasText: '日志' }).click()
  await page.waitForSelector('.diag-row', { timeout: 10000 })
  await page.waitForTimeout(350)
  const logsState = await page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
    panels: [...document.querySelectorAll('.admin-panel-head h2')].map(n => n.textContent?.trim() || ''),
    rows: [...document.querySelectorAll('.diag-row')].map(n => n.innerText.replace(/\n/g, ' ')),
    foot: document.querySelector('.diag-foot')?.innerText || '',
    serverEvents: document.querySelectorAll('.admin-event-list li').length,
    refreshBtn: [...document.querySelectorAll('button')].some(btn => btn.textContent?.trim() === '刷新事件'),
  }))
  check(`${name} 日志页：服务端事件区 + 本机诊断 500 条上限正常`, logsState.scrollW <= logsState.innerW + 1 && logsState.panels.includes('服务端事件') && logsState.panels.includes('诊断日志') && logsState.serverEvents >= 1 && logsState.refreshBtn && logsState.rows.length === 1 && /本地回归样例/.test(logsState.rows[0]) && /最多保留 500 条/.test(logsState.foot), JSON.stringify({ panels: logsState.panels, rows: logsState.rows.length, serverEvents: logsState.serverEvents, foot: logsState.foot, scrollW: logsState.scrollW, innerW: logsState.innerW }))
  await page.locator('.diag-row').first().click()
  await page.waitForTimeout(200)
  const detailShown = await page.evaluate(() => (document.querySelector('.diag-detail')?.innerText || '').includes('本地模拟分片失败'))
  check(`${name} 诊断日志单条可展开查看`, detailShown, '')
  await page.screenshot({ path: path.join(SHOTS, `local-${name}-logs.png`), fullPage: true })
  await page.evaluate(async () => {
    await new Promise(resolve => {
      const req = indexedDB.open('onlyus.lite.v2', 1)
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction('diagnostics', 'readwrite')
        tx.objectStore('diagnostics').delete('audit-ui-seed-1')
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => { db.close(); resolve() }
      }
      req.onerror = () => resolve()
    })
  })
  await ctx.close()
}
await browser.close()
check('后台页面无控制台错误 / 未捕获异常', uiErrors.length === 0, uiErrors.slice(0, 5).join(' | '))

// 8) 清理测试痕迹：恢复配置 + 解封测试 IP
try {
  await restoreConfig()
  await adminDelete(`/api/admin/blocklist?ip=${encodeURIComponent(blockIp)}`)
} catch (error) {
  console.log('清理测试痕迹失败（不影响本轮断言，但本地库可能残留）', String(error))
}

const failed = results.filter(item => !item.ok)
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`)
fs.writeFileSync(path.join(SHOTS, 'admin-insights-audit.json'), JSON.stringify({ commit: process.env.GIT_COMMIT || '', at: new Date().toISOString(), results }, null, 2))
if (failed.length) {
  console.error(`FAILED: ${failed.map(item => item.name).join(' ; ')}`)
  process.exitCode = 1
}
