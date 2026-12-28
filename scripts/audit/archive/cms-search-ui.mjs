/**
 * 1.8.1 全网片源搜索巡检
 *
 * 覆盖：
 * - 搜索结果顺序：影视资料 → 在线片源 → 18+ 成人专区（18+ 独立收在最下方）
 * - /api/cms/search?compact=1 返回 films（普通）与 adultFilms（18+）；普通区不混入 18+ 卡片
 * - 在线片源 / 18+ 专区默认露出数量、各自独立的展开按钮、18+ 卡片角标与成人详情标识
 * - 点开普通片源直达「在线片源 · 全网聚合」详情；点开 18+ 片源直达「18+ 专区 · 在线片源」详情
 * - 桌面/手机无横向溢出、无 JS/console 报错
 *
 * 用法：
 *   MOCK=1 BASE=http://127.0.0.1:4173 node scripts/audit/cms-search-ui.mjs
 *   MOCK=0 BASE=https://only-us-lite.pages.dev node scripts/audit/cms-search-ui.mjs
 */
import { chromium } from 'playwright-core'

const BASE = process.env.BASE || 'http://127.0.0.1:4173'
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const SHOTS = process.env.SHOTS || '/home/user/shots/1.8.1'
const MOCK = process.env.MOCK !== '0'
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}

const posterData = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#2d6a4f"/><text x="20" y="160" fill="#fff" font-size="28">JK</text></svg>')
const adultPosterData = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#5b2333"/><text x="20" y="160" fill="#fff" font-size="28">18+</text></svg>')
const compactFilms = [
  { key: 'a1', name: 'JK与六法全书', year: '2024', type: '日剧', remarks: '全8集', poster: posterData, lineCount: 9, siteCount: 9, episodeCount: 8 },
  { key: 'a2', name: '坠落JK与废人老师', year: '2023', type: '日剧', remarks: '', poster: '', lineCount: 3, siteCount: 3, episodeCount: 9 },
  { key: 'a3', name: 'JK忍者女孩', year: '2017', type: '喜剧片', remarks: 'HD', poster: '', lineCount: 1, siteCount: 1, episodeCount: 1 },
  ...Array.from({ length: 11 }, (_, i) => ({
    key: `b${i + 1}`,
    name: `JK片源测试${i + 1}`,
    year: String(2010 + i),
    type: '日剧',
    remarks: '',
    poster: '',
    lineCount: 1,
    siteCount: 1,
    episodeCount: 1,
  })),
]
const adultFilms = Array.from({ length: 8 }, (_, i) => ({
  key: `adult-${i + 1}`,
  name: `JK成人测试条目${i + 1}`,
  year: '2024',
  type: '伦理片',
  remarks: 'HD',
  poster: adultPosterData,
  lineCount: 3,
  siteCount: 2,
  episodeCount: 1,
  isAdult: true,
}))
const tmdbResults = [
  { id: 'tmdb-tv-9001', provider: 'tmdb', tmdbId: 9001, mediaType: 'tv', title: 'JK与六法全书', year: 2024, overview: '资料库条目', genres: ['剧情'] },
  { id: 'tmdb-movie-9002', provider: 'tmdb', tmdbId: 9002, mediaType: 'movie', title: 'JK忍者女孩', year: 2017, overview: '', genres: ['喜剧'] },
]
const allFilms = [...compactFilms, ...adultFilms]
const sourceNames = ['非凡资源', '量子资源', '速播资源站', '魔都资源站', '红牛资源站', '索尼资源', '无尽资源站', '天涯影视资源站', '金鹰资源']
const makeFull = (query) => {
  const film = allFilms.find(item => item.name === query) || compactFilms[0]
  return {
    query,
    sources: [{ id: 'mock', name: 'Mock', ok: true, count: 1 }],
    films: [{
      key: film.key,
      name: film.name,
      year: film.year,
      type: film.type,
      remarks: film.remarks,
      poster: film.poster,
      ...(film.isAdult ? { isAdult: true } : {}),
      lines: sourceNames.slice(0, film.lineCount).map((name, index) => ({
        id: `mock:${index}:${name}`,
        sourceId: `mock-${index}`,
        sourceName: name,
        from: name,
        ...(film.isAdult ? { isAdult: true } : {}),
        episodes: Array.from({ length: Math.max(1, Math.min(film.episodeCount, 2)) }, (_, ep) => ({
          name: `第${ep + 1}集`,
          url: `https://cdn${index}.example.com/${film.key}-${ep}.m3u8`,
          proxy: `/api/hls?url=mock-${index}-${ep}.m3u8`,
          direct: true,
        })),
      })),
    }],
  }
}

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  const errors = []
  const apiCalls = []
  page.on('pageerror', e => errors.push(`PAGE ${String(e?.message ?? e).slice(0, 160)}`))
  page.on('console', m => { if (m.type() === 'error') errors.push(`CONSOLE ${m.text().slice(0, 160)}`) })

  if (MOCK) {
    // 线路探测现在按真实播放路径先直连 https 源站；假域名必须本地拦下，不能真去外网。
    await page.route(/^https:\/\/cdn\d+\.example\.com\//, route => {
      const cors = { 'access-control-allow-origin': '*' }
      if (route.request().url().endsWith('.m3u8')) {
        return route.fulfill({ status: 200, headers: cors, contentType: 'application/vnd.apple.mpegurl', body: '#EXTM3U\n#EXTINF:1,\nseg.ts\n' })
      }
      return route.fulfill({ status: 200, headers: cors, contentType: 'video/mp2t', body: Buffer.alloc(64 * 1024, 1) })
    })
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url())
      const path = url.pathname
      apiCalls.push(url.pathname + url.search)
      const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (path === '/api/catalog/trending') return ok({ provider: 'tmdb', page: 1, totalPages: 1, results: [] })
      if (path === '/api/catalog/top-rated') return ok({ provider: 'tmdb', page: 1, totalPages: 1, results: [] })
      if (path === '/api/catalog/discover') return ok({ provider: 'tmdb', page: 1, totalPages: 0, results: [] })
      if (path === '/api/catalog/search') {
        const q = url.searchParams.get('q') || ''
        const list = q === 'jk' ? tmdbResults : []
        return ok({ provider: 'tmdb', query: q, page: 1, totalPages: list.length ? 1 : 0, totalResults: list.length, results: list })
      }
      if (path === '/api/douban/suggest') return ok({ items: [] })
      if (path === '/api/cms/search') {
        const wd = url.searchParams.get('wd') || ''
        if (url.searchParams.get('compact') === '1') {
          if (wd === 'jk') return ok({ query: wd, sources: [], films: compactFilms, adultFilms })
          return ok({ query: wd, sources: [], films: [], adultFilms: [] })
        }
        return ok(makeFull(wd))
      }
      if (path === '/api/hls') {
        const target = url.searchParams.get('url') || ''
        if (target.startsWith('mock-')) return route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: '#EXTM3U\n#EXTINF:1,\nseg.ts\n' })
        return route.fulfill({ status: 200, body: 'x' })
      }
      return ok({ ok: true })
    })
  }

  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.discover-form input', { timeout: 15000 })
  const input = page.locator('.discover-form input')
  await input.fill('jk')
  await input.press('Enter')
  await page.waitForSelector('.search-cms-section:not(.is-adult) .cms-result-card', { timeout: 25000 })
  await page.waitForSelector('.search-cms-section.is-adult .cms-result-card', { timeout: 25000 })
  await page.waitForTimeout(800)

  const layout = await page.evaluate(() => {
    const tmdbHead = [...document.querySelectorAll('.discover-panel .search-result-head')]
      .find(head => head.querySelector('strong')?.textContent?.trim() === '影视资料')
    const normal = document.querySelector('.search-cms-section:not(.is-adult)')
    const adult = document.querySelector('.search-cms-section.is-adult')
    const follows = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING))
    const normalSection = document.querySelector('.search-cms-section:not(.is-adult)')
    const normalCards = [...(normalSection?.querySelectorAll('.cms-result-card') || [])]
    const first = normalCards[0]
    return {
      orderOk: follows(tmdbHead, normal) && follows(normal, adult),
      heads: [...document.querySelectorAll('.discover-panel .search-result-head strong')].map(node => node.textContent?.trim()),
      normalCards: normalCards.length,
      normalTitles: normalCards.map(card => card.querySelector('.catalog-title')?.textContent?.trim()),
      normalSub: first?.querySelector('.catalog-sub')?.textContent?.trim() || '',
      normalImg: first?.querySelector('img')?.getAttribute('src')?.slice(0, 30) || '',
      normalBadge: first?.querySelector('.cms-lines-badge')?.textContent?.trim() || '',
      normalAdultBadges: normalSection?.querySelectorAll('.cms-adult-badge').length || 0,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }
  })
  const previewCount = viewport.width <= 640 ? 6 : 12
  check(`${label} 首页搜索请求 compact 摘要接口`, apiCalls.some(call => call.startsWith('/api/cms/search?') && call.includes('compact=1')), apiCalls.find(call => call.includes('/api/cms/search')) || '无')
  check(`${label} 搜索结果顺序为 影视资料 → 在线片源 → 18+ 专区`, layout.orderOk, (layout.heads || []).join(' / '))
  check(`${label} 在线片源海报墙默认露出 ${previewCount} 张`, layout.normalCards === previewCount && layout.normalTitles.slice(0, 3).join(',') === compactFilms.slice(0, 3).map(f => f.name).join(','), `${layout.normalCards} · ${layout.normalTitles.slice(0, 3).join(' / ')}`)
  check(`${label} 普通片源卡片显示类型/站点/线路数且不混入 18+`, layout.normalSub.includes('2024') && layout.normalSub.includes('日剧') && layout.normalSub.includes('9 个站点') && layout.normalBadge === '9 条线路' && layout.normalAdultBadges === 0, `${layout.normalSub} | ${layout.normalBadge} | adultBadges=${layout.normalAdultBadges}`)
  check(`${label} 搜索页无横向溢出`, layout.overflow <= 1, `${layout.overflow}px`)
  await page.screenshot({ path: `${SHOTS}/${MOCK ? 'local' : 'prod'}-${label}-cms-search.png`, fullPage: true })

  const normalExpand = page.locator('.search-cms-section:not(.is-adult) .cms-expand-btn')
  check(`${label} 普通片源超出默认数量时提供整行展开按钮`, (await normalExpand.count()) === 1 && (await normalExpand.innerText()).includes(`展开全部 ${compactFilms.length} 部`), `${await normalExpand.count()} · ${(await normalExpand.count()) ? await normalExpand.innerText() : ''}`)
  await normalExpand.click()
  await page.waitForTimeout(150)
  check(`${label} 点展开后显示全部 ${compactFilms.length} 部普通片源`, (await page.locator('.search-cms-section:not(.is-adult) .cms-result-card').count()) === compactFilms.length, await page.locator('.search-cms-section:not(.is-adult) .cms-result-card').count())

  const adult = await page.evaluate(() => {
    const section = document.querySelector('.search-cms-section.is-adult')
    const cards = [...(section?.querySelectorAll('.cms-result-card') || [])]
    return {
      head: section?.querySelector('.search-cms-head')?.innerText.replace(/\n+/g, ' | ') || '',
      cards: cards.length,
      titles: cards.map(card => card.querySelector('.catalog-title')?.textContent?.trim()),
      badges: cards.map(card => card.querySelector('.cms-adult-badge')?.textContent?.trim()),
      sub: cards[0]?.querySelector('.catalog-sub')?.textContent?.trim() || '',
    }
  })
  const adultPreview = Math.min(adultFilms.length, viewport.width <= 640 ? 6 : 12)
  check(`${label} 18+ 专区独立成区并标注仅限成人`, adult.head.includes('18+') && adult.head.includes('成人专区') && adult.head.includes('仅限成人'), adult.head)
  check(`${label} 18+ 专区默认露出 ${adultPreview} 张且每张带 18+ 角标`, adult.cards === adultPreview && adult.titles.join(',') === adultFilms.slice(0, adultPreview).map(f => f.name).join(',') && adult.badges.every(badge => badge === '18+'), `${adult.cards} · badge=${[...new Set(adult.badges)].join(',')}`)
  check(`${label} 18+ 卡片副标题正常`, adult.sub.includes('2024') && adult.sub.includes('伦理片') && adult.sub.includes('2 个站点'), adult.sub)

  const adultExpand = page.locator('.search-cms-section.is-adult .cms-expand-btn')
  if (viewport.width <= 640) {
    check(`${label} 18+ 超出默认数量时提供独立展开按钮`, (await adultExpand.count()) === 1 && (await adultExpand.innerText()).includes(`展开全部 ${adultFilms.length} 部 18+ 内容`), `${await adultExpand.count()} · ${(await adultExpand.count()) ? await adultExpand.innerText() : ''}`)
    await adultExpand.click()
    await page.waitForTimeout(150)
    check(`${label} 点展开后显示全部 ${adultFilms.length} 部 18+ 片源`, (await page.locator('.search-cms-section.is-adult .cms-result-card').count()) === adultFilms.length, await page.locator('.search-cms-section.is-adult .cms-result-card').count())
  } else {
    check(`${label} 桌面端 18+ 不超过 12 部时不出现展开按钮`, (await adultExpand.count()) === 0 && adult.cards === adultFilms.length, `${await adultExpand.count()} · ${adult.cards}`)
  }

  await page.locator('.search-cms-section:not(.is-adult) .cms-result-card .catalog-open').first().click()
  await page.waitForSelector('.dt-page', { timeout: 10000 })
  await page.waitForFunction(() => document.querySelectorAll('.cms-src-group').length > 0, null, { timeout: 15000 }).catch(() => {})
  await page.waitForTimeout(400)
  const detail = await page.evaluate(() => {
    const tech = document.querySelector('.cms-line-tech')
    const more = document.querySelector('.cms-src-more')
    return {
      kicker: document.querySelector('.dt-kicker')?.textContent?.trim() || '',
      title: document.querySelector('.dt-title')?.textContent?.trim() || '',
      meta: document.querySelector('.cms-auto-meta')?.innerText.replace(/\n+/g, ' | ') || '',
      lineLabel: document.querySelector('.cms-line-field > span')?.innerText.replace(/\n+/g, ' ').trim() || '',
      techSummary: tech?.querySelector('summary')?.textContent?.trim() || '',
      techOpen: Boolean(tech?.open),
      techText: tech?.textContent?.replace(/\s+/g, ' ').trim() || '',
      groups: document.querySelectorAll('.cms-src-group').length,
      activeChip: Boolean(document.querySelector('.cms-line-chip.is-active')),
      more: more?.textContent?.trim() || '',
      moreExpanded: more?.getAttribute('aria-expanded') || '',
      moreCount: document.querySelectorAll('.cms-src-more').length,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }
  })
  check(`${label} 点开普通片源卡片直达在线片源详情`, detail.kicker === '在线片源 · 全网聚合' && detail.title === 'JK与六法全书', `${detail.kicker} / ${detail.title}`)
  check(`${label} 详情主视图不堆站点/线路计数，刷新入口保留`, !detail.meta.includes('个站点') && !detail.meta.includes('条线路') && detail.meta.includes('重新获取'), detail.meta)
  check(`${label} 线路主标签只留「播放线路」与测速状态`, detail.lineLabel.startsWith('播放线路') && !detail.lineLabel.includes('按实测'), detail.lineLabel)
  check(`${label} 工程统计折叠进「线路信息」且内容完整`, detail.techSummary === '线路信息' && !detail.techOpen && detail.techText.includes('9 个站点') && detail.techText.includes('9 条线路') && /\d+ 条可以播/.test(detail.techText) && detail.techText.includes('按本机实测速度排序'), `${detail.techSummary} | ${detail.techText}`)
  check(`${label} 线路默认只露前 5 个站点且当前选中可见`, detail.groups >= 5 && detail.groups <= 6 && detail.activeChip && detail.moreCount === 1 && detail.more === '展开全部 9 个站点' && detail.moreExpanded === 'false', `${detail.groups} 组 | ${detail.more} | active=${detail.activeChip}`)
  await page.screenshot({ path: `${SHOTS}/${MOCK ? 'local' : 'prod'}-${label}-cms-detail.png` })
  await page.locator('.cms-src-more').click()
  await page.waitForTimeout(200)
  const expanded = await page.evaluate(() => ({
    groups: document.querySelectorAll('.cms-src-group').length,
    more: document.querySelector('.cms-src-more')?.textContent?.trim() || '',
    aria: document.querySelector('.cms-src-more')?.getAttribute('aria-expanded') || '',
  }))
  check(`${label} 点展开显示全部 9 个站点且按钮变收起`, expanded.groups === 9 && expanded.more === '收起线路' && expanded.aria === 'true', JSON.stringify(expanded))
  await page.locator('.cms-src-more').click()
  await page.waitForTimeout(200)
  const collapsed = await page.evaluate(() => ({
    groups: document.querySelectorAll('.cms-src-group').length,
    more: document.querySelector('.cms-src-more')?.textContent?.trim() || '',
    aria: document.querySelector('.cms-src-more')?.getAttribute('aria-expanded') || '',
  }))
  check(`${label} 再点收起恢复前 5 个站点`, collapsed.groups === detail.groups && collapsed.more === '展开全部 9 个站点' && collapsed.aria === 'false', JSON.stringify(collapsed))
  await page.locator('.cms-line-tech summary').click()
  check(`${label} 点「线路信息」可展开查看统计`, await page.locator('.cms-line-tech').evaluate(el => el.open), await page.locator('.cms-line-tech').innerText())
  await page.locator('.cms-line-tech summary').click()
  check(`${label} 再点「线路信息」可收起恢复主视图`, !(await page.locator('.cms-line-tech').evaluate(el => el.open)))
  check(`${label} 普通详情无横向溢出`, detail.overflow <= 1, `${detail.overflow}px`)

  // 返回搜索页，再点 18+ 卡片验证成人详情标识与线路
  await page.locator('.dt-back').click()
  await page.waitForSelector('.dt-page', { state: 'detached', timeout: 10000 })
  await page.locator('.search-cms-section.is-adult .cms-result-card .catalog-open').first().click()
  await page.waitForSelector('.dt-page', { timeout: 10000 })
  await page.waitForFunction(() => document.querySelectorAll('.cms-src-group').length > 0, null, { timeout: 15000 }).catch(() => {})
  await page.waitForTimeout(400)
  const adultDetail = await page.evaluate(() => ({
    kicker: document.querySelector('.dt-kicker')?.textContent?.trim() || '',
    kickerAdult: document.querySelector('.dt-kicker')?.classList.contains('is-adult') || false,
    title: document.querySelector('.dt-title')?.textContent?.trim() || '',
    autoTitle: document.querySelector('.cms-auto-head h3')?.innerText.replace(/\n+/g, ' | ') || '',
    headBadge: document.querySelector('.cms-auto-adult')?.textContent?.trim() || '',
    groups: document.querySelectorAll('.cms-src-group').length,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
  }))
  check(`${label} 点开 18+ 卡片直达成人专区详情并明确标识`, adultDetail.kicker === '18+ 专区 · 在线片源' && adultDetail.kickerAdult && adultDetail.title === adultFilms[0].name && adultDetail.headBadge === '18+', `${adultDetail.kicker} / ${adultDetail.title} / ${adultDetail.autoTitle}`)
  check(`${label} 18+ 详情线路正常且无横向溢出`, adultDetail.groups === 3 && adultDetail.overflow <= 1, `${adultDetail.groups} 组 | ${adultDetail.overflow}px`)
  await page.screenshot({ path: `${SHOTS}/${MOCK ? 'local' : 'prod'}-${label}-cms-adult-detail.png` })

  check(`${label} 无页面 JS 报错`, errors.filter(item => item.startsWith('PAGE')).length === 0, errors.filter(item => item.startsWith('PAGE')).join(' / '))
  check(`${label} 无 console error`, errors.filter(item => item.startsWith('CONSOLE')).length === 0, errors.filter(item => item.startsWith('CONSOLE')).join(' / '))
  await context.close()
}
await browser.close()
const failed = results.filter(item => !item.ok)
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS`)
if (failed.length) process.exit(1)