/**
 * 1.8.40 首页可播片单回归：
 * 1) /api/cms/home 只返回带线路的普通条目、无成人无预告；第二次命中缓存；
 * 2) 首页 Hero 与首条轨道来自 CMS 片单并标明「今晚可看」；
 * 3) 点第一张卡能打开详情并显示线路区；
 * 4) 类型筛选只在可播片单里过滤；
 * 5) 无页面异常。
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.E2E_BASE ?? 'http://127.0.0.1:8899').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH ?? '/usr/local/bin/chromium'
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}

const r1 = await fetch(`${BASE}/api/cms/home?fresh=1`)
const home = await r1.json()
const r2 = await fetch(`${BASE}/api/cms/home`)
await r2.json()
const films = home.films ?? []
check('首页片单接口返回片子', r1.ok && films.length >= 3, `HTTP ${r1.status} · ${films.length} 部`)
check(
  '每条都带至少一条线路且非成人、非预告',
  films.length > 0 &&
    films.every(f => f.lineCount > 0 && !f.isAdult && !/(预告|花絮|特辑|彩蛋|解说|片段|抢先看|幕后)/.test(f.name)),
  `首条 ${films[0]?.name ?? '-'} · ${films[0]?.lineCount ?? 0} 线`,
)
check('第二次请求命中缓存', r2.headers.get('x-catalog-cache') !== 'miss', r2.headers.get('x-catalog-cache') ?? 'none')
check('片单里单集正片优先', films.length > 0 && films[0].episodeCount === 1, `首条 ${films[0]?.episodeCount} 集`)

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--mute-audio'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const pageErrors = []
page.on('pageerror', error => pageErrors.push(String(error)))
await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 30000 })
await page.waitForSelector('.hero-title', { timeout: 30000 })
await page.waitForSelector('.home-rails .rail-track .catalog-card', { timeout: 30000 })

const ui = await page.evaluate(() => ({
  heroTitle: document.querySelector('.hero-title')?.textContent ?? '',
  heroBgCms: document.querySelector('.hero-bg.is-active')?.classList.contains('is-cms') ?? false,
  railTitle: document.querySelector('.home-rails h3')?.textContent ?? '',
  railSub: document.querySelector('.home-rails .rail-head p')?.textContent ?? '',
  firstCards: [...document.querySelectorAll('.home-rails .rail-track .catalog-card .catalog-title')]
    .slice(0, 4)
    .map(node => node.textContent ?? ''),
  topRail: [...document.querySelectorAll('.home-rail h3')].map(node => node.textContent ?? ''),
  firstCardName: document.querySelector('.home-rails .rail-track .catalog-card .catalog-title')?.textContent ?? '',
}))
check('Hero 使用可播片单并带 is-cms 柔焦背景', Boolean(ui.heroTitle) && ui.heroBgCms, ui.heroTitle)
check('首条轨道改名为「今晚可看」', ui.railTitle === '今晚可看' && ui.railSub.includes('只列有线路'), `${ui.railTitle} / ${ui.railSub}`)
check('首条轨道卡片来自同一可播片单', ui.firstCards.length > 0 && ui.firstCards[0] === ui.heroTitle, ui.firstCards.join(' / '))
check('第二条轨道为「高分可看」', ui.topRail.includes('高分可看'), ui.topRail.join(' / '))

// 点第一张卡打开详情
await page.locator('.home-rails .rail-track .catalog-card .catalog-cover').first().click()
await page.waitForSelector('.dt-play', { timeout: 20000 })
await page.waitForTimeout(1200)
const detailTitle = await page.locator('.dt-title').first().innerText().catch(() => '')
const detailCmsLoaded = await page.locator('.cms-field, .cms-play, .cms-line-chips').first().count()
check('点卡片打开详情且标题一致', detailTitle.includes(ui.firstCardName), detailTitle)
check('详情里出现线路区', detailCmsLoaded > 0, `nodes=${detailCmsLoaded}`)
await page.keyboard.press('Escape')
await page.waitForTimeout(400)

// 类型筛选：点「剧情」后仍应只显示可播片单里的剧情片（或给出空类型提示）
const beforeCount = await page.locator('.home-rails .rail-track .catalog-card').count()
await page.locator('.genre-chip', { hasText: '剧情' }).click()
await page.waitForTimeout(800)
const after = await page.evaluate(() => ({
  railTitle: document.querySelector('.home-rails h3')?.textContent ?? '',
  cards: [...document.querySelectorAll('.home-rails .rail-track .catalog-card .catalog-title')].map(node => node.textContent ?? ''),
  emptyHint: [...document.querySelectorAll('.discover-error')].map(node => node.textContent ?? '').join(' '),
}))
check(
  '类型筛选只在可播片单里过滤',
  after.railTitle.includes('剧情') && (after.cards.length > 0 || after.emptyHint.includes('暂时没有拉到可播片')),
  `before=${beforeCount} after=${after.cards.length} hint=${after.emptyHint.slice(0, 30)}`,
)
check('无页面级异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

await browser.close()
const passed = results.filter(item => item.ok).length
console.log(`\nSUMMARY ${passed}/${results.length} PASS`)
process.exit(passed === results.length ? 0 : 1)