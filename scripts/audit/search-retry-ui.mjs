/**
 * 搜索抗弱网回归（1.3.44）：
 * 1) 第一次 /api/catalog/search 直接断网，第二次放行 mock → 断言自动重试生效（请求数=2、结果卡出现）
 * 2) 刷新后同词再搜，网络全断 → 断言命中本地缓存，结果仍然铺屏，并提示「上次的结果」
 * 用法：BASE=http://127.0.0.1:8788 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/search-retry-ui.mjs
 */
import { chromium } from 'playwright-core'

const BASE = process.env.BASE || 'http://127.0.0.1:8788'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const QUERY = '测试片名'

const payload = {
  provider: 'tmdb',
  query: QUERY,
  page: 1,
  totalPages: 1,
  totalResults: 1,
  results: [
    {
      id: 'tmdb-movie-603',
      provider: 'tmdb',
      mediaType: 'movie',
      tmdbId: 603,
      title: `${QUERY}·重试成功`,
      year: 2024,
      poster: null,
      overview: '回归用假条目',
    },
  ],
}

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 430, height: 932 } })
const errors = []
page.on('pageerror', error => errors.push(String(error?.message ?? error).slice(0, 160)))

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}

let searchHits = 0
let failAll = false
await page.route('**/api/catalog/search**', route => {
  searchHits += 1
  if (failAll || searchHits === 1) return route.abort('connectionreset')
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) })
})
// 趋势/发现走本地接口会 503，这里一并给空，避免干扰
await page.route('**/api/catalog/trending**', route =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ provider: 'tmdb', page: 1, totalPages: 0, results: [] }) }),
)

await page.goto(BASE, { waitUntil: 'domcontentloaded' })
const input = page.locator('.discover-form input')
await input.fill(QUERY)
await input.press('Enter')

try {
  await page.waitForSelector('.catalog-card', { timeout: 20000 })
  check('首次断网后自动重试成功', searchHits === 2, `searchHits=${searchHits}`)
  const text = await page.locator('.catalog-card').first().innerText()
  check('重试结果显示正确', text.includes('重试成功'), text.replace(/\n/g, ' ').slice(0, 60))
} catch {
  check('首次断网后自动重试成功', false, `searchHits=${searchHits}，20s 内没有结果卡`)
}

// 第二次：刷新页面（localStorage 保留），同词搜索 + 网络全断 → 应该走缓存
await page.reload({ waitUntil: 'domcontentloaded' })
failAll = true
const input2 = page.locator('.discover-form input')
await input2.fill(QUERY)
await input2.press('Enter')
try {
  await page.waitForSelector('.catalog-card', { timeout: 20000 })
  const cachedText = await page.locator('.catalog-card').first().innerText()
  check('断网时命中本地缓存', cachedText.includes('重试成功'), cachedText.replace(/\n/g, ' ').slice(0, 60))
  // 缓存是瞬时的，网络失败要等两次超时/断连之后才落提示
  await page.waitForSelector('.discover-error', { timeout: 20000 }).catch(() => {})
  const notice = (await page.locator('.discover-error').count()) ? await page.locator('.discover-error').innerText() : ''
  check('提示是上次结果', notice.includes('上次'), notice.trim().slice(0, 40))
} catch {
  check('断网时命中本地缓存', false, '20s 内没有结果卡')
  check('提示是上次结果', false, '没有出现结果')
}

check('无页面 JS 报错', errors.length === 0, errors.slice(0, 2).join(' / '))
await page.screenshot({ path: '/home/user/shots/daily/search-retry.png' })
await browser.close()

const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
process.exit(failed.length ? 1 : 0)
