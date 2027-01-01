/**
 * 生产后台只读冒烟（每次部署后 + 每日生产体检）
 *
 * 目的：把 1.8.4 暴露出来的后台问题固化成发布门禁，避免下次又要用户先发现：
 * - 桌面 1440x1000 / 手机 390x844 全 tab 走查（总览 / 房间 / 片源 / 线路 / 安全 / 发布与体检 / 日志）
 * - 总览 KPI 与智能建议已加载、无横向溢出
 * - 安全页显示访客 IP 的「国家 · 省 · 市」地区（动态 IP 只做展示，不按地区封禁）
 * - 发布页版本信息已加载、生产体检报告已展示且全部通过
 * - 浏览器快检 3/3 PASS 且热门片库返回真实片数（抓 1.8.4 的 /api/catalog 错路径回归）
 * - 日志页服务端事件可读、可刷新，空态按钮可跳到安全页
 * - 全程无 JS/console 报错、无 4xx/5xx、无横向溢出
 *
 * 用法：
 *   ADMIN_TOKEN=xxx node scripts/audit/admin-prod-smoke.mjs
 *   node scripts/audit/admin-prod-smoke.mjs            # 自动读本机密钥文件
 *   AUDIT_BASE=http://127.0.0.1:8899 node scripts/audit/admin-prod-smoke.mjs
 *
 * 令牌读取顺序：ADMIN_TOKEN 环境变量 → ONLY_US_ADMIN_TOKEN_FILE → 本机默认密钥文件。
 * 令牌绝不写进日志、报告或命令行参数。只读：不会点开关、封禁、清空、保存等写操作。
 * 退出码：0 全过；1 有 FAIL；2 探测/环境失败（缺令牌、浏览器起不来、页面打不开）。
 */
import { chromium } from 'playwright-core'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const BASE = (process.env.AUDIT_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const argv = process.argv.slice(2)
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }
const OUT = argOf('--out', join(homedir(), 'audit-reports', 'admin-prod-smoke.json'))
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')

function tokenFileCandidates() {
  const list = []
  if (process.env.ONLY_US_ADMIN_TOKEN_FILE) list.push(process.env.ONLY_US_ADMIN_TOKEN_FILE)
  if (process.platform === 'win32') {
    list.push(join(process.env.USERPROFILE ?? homedir(), '.only-us', 'admin-token'))
  } else {
    list.push(join(homedir(), '.config', 'only-us', 'admin-token'))
  }
  return list
}

function readToken() {
  const env = (process.env.ADMIN_TOKEN ?? '').trim()
  if (env) return env
  for (const file of tokenFileCandidates()) {
    try {
      if (!existsSync(file)) continue
      const value = readFileSync(file, 'utf8').trim()
      if (value) return value
    } catch { /* 继续找下一个位置 */ }
  }
  return ''
}

const token = readToken()
if (!token) {
  console.error('缺少管理员令牌：请设置 ADMIN_TOKEN 或准备本机密钥文件（Linux ~/.config/only-us/admin-token；Windows %USERPROFILE%\\.only-us\\admin-token）。')
  process.exit(2)
}

const results = []
const check = (name, ok, detail = '') => {
  const row = { name, ok: Boolean(ok), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }
  results.push(row)
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${name}${row.detail ? '  ·  ' + row.detail : ''}`)
}
const compact = value => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return String(text).replaceAll(token, '***').slice(0, 500)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let browser
try {
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
  const profiles = [
    { id: 'desktop', width: 1440, height: 1000, mobile: false },
    { id: 'mobile', width: 390, height: 844, mobile: true },
  ]

  for (const profile of profiles) {
    const p = profile.id
    const context = await browser.newContext({
      viewport: { width: profile.width, height: profile.height },
      isMobile: profile.mobile,
      hasTouch: profile.mobile,
      deviceScaleFactor: profile.mobile ? 2 : 1,
    })
    const page = await context.newPage()
    const jsErrors = []
    const badResponses = []
    page.on('pageerror', error => jsErrors.push(`pageerror: ${String(error?.message ?? error)}`))
    page.on('console', msg => {
      if (msg.type() === 'error') jsErrors.push(`console: ${msg.text()}`)
    })
    page.on('response', response => {
      const url = response.url()
      if (!url.startsWith(BASE)) return
      if (response.status() >= 400) badResponses.push(`${response.status()} ${url.slice(BASE.length) || '/'}`)
    })

    const goto = async path => {
      let lastError
      for (let i = 0; i < 3; i++) {
        try {
          await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 30000 })
          return
        } catch (error) {
          lastError = error
          await sleep(1500)
        }
      }
      throw lastError
    }

    const waitIdle = async () => page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {})

    const openTab = async (label, heading) => {
      await page.locator('.admin-tabs button').filter({ hasText: label }).first().click()
      await page.getByRole('heading', { name: heading, exact: true }).first().waitFor({ state: 'visible', timeout: 12000 })
      await page.waitForFunction(
        expected => document.querySelector('.admin-tabs button.active')?.textContent?.trim() === expected,
        label,
        { timeout: 5000 },
      ).catch(() => {})
    }

    const layout = async () => page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    }))
    const noOverflow = async () => {
      const { scrollW, innerW } = await layout()
      return { ok: scrollW <= innerW + 1, scrollW, innerW }
    }

    // 1) 登录页 → 后台控制台（验证令牌 gate 真能进，且只存 sessionStorage）
    await goto('/admin')
    const gate = page.locator('.admin-gate input[type="password"]')
    await Promise.race([
      gate.waitFor({ state: 'visible', timeout: 15000 }),
      page.locator('.admin-tabs').waitFor({ state: 'visible', timeout: 15000 }),
    ]).catch(() => {})
    if (await gate.isVisible().catch(() => false)) {
      await gate.fill(token)
      await page.locator('.admin-gate button[type="submit"]').click()
    }
    await page.locator('.admin-tabs').waitFor({ state: 'visible', timeout: 20000 })

    // 2) 总览：等真实数据加载，不允许停留在「读取中…」
    await page.getByRole('heading', { name: '运行态势', exact: true }).waitFor({ state: 'visible', timeout: 12000 })
    await page.waitForFunction(() => {
      const pill = document.querySelector('.admin-status-pill')?.textContent?.trim() ?? ''
      const kpis = [...document.querySelectorAll('.admin-kpi strong')].map(el => el.textContent?.trim() ?? '')
      return pill && !pill.includes('读取中') && kpis.length === 4 && kpis.every(value => value && value !== '—')
    }, null, { timeout: 20000 })
    const overview = await page.evaluate(() => ({
      kpis: [...document.querySelectorAll('.admin-kpi strong')].map(el => el.textContent?.trim() ?? ''),
      hints: document.querySelectorAll('.admin-hint-list .admin-hint').length,
      geoRows: document.querySelectorAll('.admin-geo-list .admin-geo-row').length,
      lights: document.querySelectorAll('.admin-lights .admin-light').length,
      status: document.querySelector('.admin-status-pill')?.textContent?.trim() ?? '',
    }))
    const ovLayout = await noOverflow()
    check(
      `${p} 总览加载 + 仅提示不报错`,
      overview.kpis.length === 4 && overview.geoRows >= 1 && overview.lights >= 4 && ovLayout.ok,
      compact({ ...overview, ...ovLayout }),
    )

    // 3) 房间
    await openTab('房间', '活跃房间')
    const rooms = await page.evaluate(() => ({
      active: document.querySelector('.admin-tabs button.active')?.textContent?.trim() ?? '',
      headings: [...document.querySelectorAll('.admin-panel h2')].map(el => el.textContent?.trim()),
    }))
    const roomsLayout = await noOverflow()
    check(`${p} 房间页正常`, rooms.active === '房间' && rooms.headings.includes('活跃房间') && roomsLayout.ok, compact({ ...rooms, ...roomsLayout }))

    // 4) 片源
    await openTab('片源', '片源采集站')
    await page.waitForFunction(() => document.querySelectorAll('.admin-panel .admin-sources > li').length > 0, null, { timeout: 10000 })
    const sources = await page.evaluate(() => ({
      headings: [...document.querySelectorAll('.admin-panel h2')].map(el => el.textContent?.trim()),
      listCount: document.querySelectorAll('.admin-panel .admin-sources > li').length,
    }))
    const sourcesLayout = await noOverflow()
    check(`${p} 片源页列表正常`, sources.headings.includes('片源采集站') && sources.listCount > 0 && sourcesLayout.ok, compact({ ...sources, ...sourcesLayout }))

    // 5) 线路
    await openTab('线路', '线路质量')
    const lines = await page.evaluate(() => ({
      active: document.querySelector('.admin-tabs button.active')?.textContent?.trim() ?? '',
      headings: [...document.querySelectorAll('.admin-panel h2')].map(el => el.textContent?.trim()),
    }))
    const linesLayout = await noOverflow()
    check(`${p} 线路页正常`, lines.active === '线路' && lines.headings.includes('线路质量') && linesLayout.ok, compact({ ...lines, ...linesLayout }))

    // 6) 安全：等访客/地区加载完成，验证 IP 地区展示
    // 1.9.26：切到安全页的首帧尚未触发 effect 时 visitsLoading 还是 false、列表短暂为空态，
    // 先等本轮 /api/admin/visits 200 返回并等「刷新」按钮离开读取中，避免空态占位被当成已加载完成。
    const visitsResponse = page.waitForResponse(res => res.url().includes('/api/admin/visits') && res.request().method() === 'GET' && res.status() === 200, { timeout: 15000 }).catch(() => null)
    await openTab('安全', '最近访客')
    await visitsResponse
    await page.waitForFunction(() => {
      const btn = document.querySelector('.admin-visit-tools .admin-probe-all')
      return btn && !btn.disabled && !btn.textContent?.includes('读取中')
    }, null, { timeout: 15000 })
    await page.waitForFunction(() => {
      const count = document.querySelectorAll('.admin-visit-item').length
      const empty = document.querySelector('.admin-sources > li.admin-empty')
      const emptyReady = Boolean(empty && /还没有访客记录|没有匹配的访客/.test(empty.textContent || ''))
      return count > 0 || emptyReady
    }, null, { timeout: 15000 })
    const security = await page.evaluate(() => {
      const badges = [...document.querySelectorAll('.admin-geo-badge')].map(el => el.textContent?.trim() ?? '')
      const selfRow = document.querySelector('.admin-badge.is-self')?.closest('.admin-visit-item')
      const selfIp = selfRow?.querySelector('.admin-source-title strong')?.textContent?.trim() ?? ''
      return {
        active: document.querySelector('.admin-tabs button.active')?.textContent?.trim() ?? '',
        visits: document.querySelectorAll('.admin-visit-item').length,
        geoBadges: badges.length,
        geoText: badges.find(text => text && !text.includes('地区未记录')) ?? '',
        selfIp,
        events: document.querySelectorAll('.admin-event-list li').length,
      }
    })
    const securityLayout = await noOverflow()
    check(
      `${p} 安全页正常（IP 显示地区）`,
      security.active === '安全' && security.visits > 0 && security.geoBadges > 0 && Boolean(security.geoText) && securityLayout.ok,
      compact({ ...security, selfIp: security.selfIp ? security.selfIp.replace(/\d+$/,'*') : '', ...securityLayout }),
    )

    // 7) 发布与体检：等版本/体检数据加载，验证快检 3/3 与文案
    const auditResponse = page.waitForResponse(res => res.url().includes('/api/admin/audit') && res.status() === 200, { timeout: 15000 }).catch(() => null)
    await openTab('发布与体检', '版本与发布')
    await page.getByRole('heading', { name: '生产体检', exact: true }).waitFor({ state: 'visible', timeout: 10000 })
    await auditResponse
    await page.waitForFunction(() => {
      const vals = [...document.querySelectorAll('.admin-kv b')].map(el => el.textContent?.trim() ?? '')
      return vals.length >= 4 && vals[0] && vals[0] !== '读取失败' && vals[2] && vals[2] !== '—'
    }, null, { timeout: 15000 })
    await page.locator('.admin-stats').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {})
    const release = await page.evaluate(() => {
      const stats = [...document.querySelectorAll('.admin-stats .admin-stat strong')].map(el => el.textContent?.trim() ?? '')
      const panelText = [...document.querySelectorAll('.admin-panel')].map(el => el.textContent ?? '').join('\n')
      return {
        stats,
        hasReport: Boolean(document.querySelector('.admin-stats')),
        copyUpdated: panelText.includes('快检只验首页 / 健康 / 热门片库') && panelText.includes('push-report.mjs'),
      }
    })
    const passedMatch = /^(\d+)\/(\d+)$/.exec(release.stats[0] ?? '')
    const reportOk = release.hasReport && Boolean(passedMatch) && passedMatch[1] === passedMatch[2] && Number(passedMatch[2]) > 0
    check(`${p} 生产体检报告已展示且全过`, reportOk, compact({ stats: release.stats, hasReport: release.hasReport }))

    const quickButton = page.getByRole('button', { name: '浏览器快检' })
    await quickButton.click()
    await page.waitForFunction(() => {
      const btn = [...document.querySelectorAll('button')].find(el => {
        const text = el.textContent?.trim() ?? ''
        return text === '浏览器快检' || text === '快检中…'
      })
      const rows = [...document.querySelectorAll('.admin-panel table.admin-table tbody tr')]
      return Boolean(btn) && !btn.disabled && !btn.textContent?.includes('快检中') && rows.length === 3
    }, null, { timeout: 30000 })
    const quick = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.admin-panel table.admin-table tbody tr')].map(tr =>
        [...tr.querySelectorAll('td')].map(td => td.textContent?.trim() ?? ''),
      )
      return { rows }
    })
    const quickOk = quick.rows.length === 3
      && quick.rows.every(row => row[1] === 'PASS')
      && quick.rows.some(row => row[0] === '热门片库' && /(\d+)\s*部/.test(row[3] ?? '') && Number(/(\d+)\s*部/.exec(row[3] ?? '')?.[1] ?? 0) > 0)
      && release.copyUpdated
    const releaseLayout = await noOverflow()
    check(`${p} 浏览器快检 3/3 PASS 且热门片库有数据`, quickOk, compact({ rows: quick.rows }))
    check(`${p} 发布页文案已更新`, release.copyUpdated && releaseLayout.ok, compact({ copyUpdated: release.copyUpdated, ...releaseLayout }))

    // 8) 日志：服务端事件 + 刷新 + 空态跳安全页
    // 切换 tab 的 useEffect 会立刻触发 loadInsights：先挂响应等待再点 tab，
    // 避免在「按钮已恢复但 loading 尚未置 true」的那一帧拿到快照误报 refreshBtn=false。
    const logsInsightsResponse = page.waitForResponse(
      res => res.url().includes('/api/admin/insights') && res.status() === 200,
      { timeout: 15000 },
    ).catch(() => null)
    await openTab('日志', '服务端事件')
    await page.getByRole('heading', { name: '诊断日志', exact: true }).waitFor({ state: 'visible', timeout: 10000 })
    await logsInsightsResponse
    await page.waitForFunction(() => {
      const btn = [...document.querySelectorAll('.admin-panel button')].find(el => el.textContent?.includes('刷新事件') || el.textContent?.includes('刷新中'))
      const rows = document.querySelectorAll('.admin-panel .admin-event-list li').length
      return Boolean(btn) && !btn.disabled && btn.textContent?.includes('刷新事件') && rows > 0
    }, null, { timeout: 15000 })
    const logs = await page.evaluate(() => ({
      headings: [...document.querySelectorAll('.admin-panel h2')].map(el => el.textContent?.trim()),
      serverEvents: document.querySelectorAll('.admin-panel .admin-event-list li').length,
      refreshBtn: [...document.querySelectorAll('button')].some(el => el.textContent?.includes('刷新事件')),
      emptyJumpBtn: [...document.querySelectorAll('button')].some(el => el.textContent?.includes('查看服务端安全事件')),
    }))
    check(
      `${p} 日志页含服务端事件 + 本机诊断说明`,
      logs.headings.includes('服务端事件') && logs.headings.includes('诊断日志') && logs.serverEvents > 0 && logs.refreshBtn && logs.emptyJumpBtn,
      compact(logs),
    )

    const refreshBtn = page.getByRole('button', { name: '刷新事件' }).first()
    const refreshResponse = page.waitForResponse(res => res.url().includes('/api/admin/insights') && res.status() === 200, { timeout: 15000 }).catch(() => null)
    await refreshBtn.click()
    await refreshResponse
    await page.waitForFunction(() => {
      const btn = [...document.querySelectorAll('.admin-panel button')].find(el => el.textContent?.includes('刷新事件') || el.textContent?.includes('刷新中'))
      return Boolean(btn) && !btn.disabled && btn.textContent?.includes('刷新事件')
    }, null, { timeout: 15000 })
    const serverEventsAfter = await page.locator('.admin-panel .admin-event-list li').count()
    check(`${p} 日志页「刷新事件」可用`, serverEventsAfter > 0, `serverEvents=${serverEventsAfter}`)

    const emptyJump = page.getByRole('button', { name: /查看服务端安全事件/ }).first()
    await emptyJump.waitFor({ state: 'visible', timeout: 8000 })
    await emptyJump.click()
    await page.getByRole('heading', { name: '最近访客', exact: true }).waitFor({ state: 'visible', timeout: 10000 })
    const afterJump = await page.locator('.admin-tabs button.active').textContent().catch(() => '')
    check(`${p} 日志空态按钮跳到安全页`, (afterJump ?? '').trim() === '安全', compact({ active: (afterJump ?? '').trim() }))

    // 9) 全程错误面
    check(`${p} 后台无 JS/console 报错`, jsErrors.length === 0, compact(jsErrors.slice(0, 3)))
    check(`${p} 后台无 4xx/5xx 接口`, badResponses.length === 0, compact(badResponses.slice(0, 5)))

    await context.close()
  }
} catch (error) {
  console.error(`FATAL: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  if (browser) await browser.close().catch(() => {})
  process.exit(2)
}

await browser.close().catch(() => {})
try {
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify({
    at: new Date().toISOString(),
    base: BASE,
    total: results.length,
    passed: results.filter(row => row.ok).length,
    failed: results.filter(row => !row.ok).map(row => row.name),
    results,
  }, null, 2))
  console.log(`结果：${results.filter(row => row.ok).length}/${results.length} · ${OUT}`)
} catch (error) {
  console.error(`写结果失败：${error instanceof Error ? error.message : error}`)
}
process.exit(results.every(row => row.ok) ? 0 : 1)