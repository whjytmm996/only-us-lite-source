/**
 * 1.8.38 P0 回归：
 * 1) 搜索结果默认隐藏 18+ 区域与成人条目，只留一个「显示成人内容」按钮；点开才渲染成人专区，再点收起；
 *    普通详情候选里也不混入 18+。
 * 2) 全线路实测播不了时，详情主按钮与片源按钮禁用，不创建房间，并给出可替换条目。
 *
 * 用法：BASE=http://127.0.0.1:4173 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/p0-regression-1838.mjs
 */
import { chromium } from 'playwright-core'

const BASE = process.env.BASE || 'http://127.0.0.1:4173'
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}
const poster = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#2d6a4f"/></svg>')
const adultPoster = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#5b2333"/></svg>')
const normalFilm = (key, name, year = '2024') => ({
  key, name, year, type: '剧情片', remarks: 'HD', poster, lineCount: 1, siteCount: 1, episodeCount: 1,
})
const adultFilm = (key, name) => ({ ...normalFilm(key, name), poster: adultPoster, isAdult: true })
const compactNormal = [normalFilm('n1', 'JK与六法全书'), normalFilm('n2', '坠落JK与废人老师', '2023'), normalFilm('bad', '坏片')]
const compactAdult = [adultFilm('adult-1', 'JK成人测试条目1'), adultFilm('adult-2', 'JK成人测试条目2')]
const makeLine = (name, idx, url, direct = true) => ({
  id: `mock-${idx}:0:${name}`, sourceId: `mock-${idx}`, sourceName: name, from: name,
  episodes: [{ name: '正片', url, proxy: `/api/hls?url=mock-${idx}`, direct }],
})
const fullFilm = (meta, lines) => ({ ...meta, lines })
const allFull = {
  'JK与六法全书': fullFilm(compactNormal[0], [
    makeLine('金鹰资源', 0, 'https://good.example.com/jk.m3u8'),
    makeLine('速播资源', 1, 'https://good.example.com/jk2.m3u8'),
  ]),
  '坠落JK与废人老师': fullFilm(compactNormal[1], [makeLine('速播资源', 1, 'https://good.example.com/jk2.m3u8')]),
  '坏片': fullFilm(compactNormal[2], [
    makeLine('坏线甲', 2, 'https://bad.example.com/1.m3u8'),
    makeLine('坏线乙', 3, 'https://bad.example.com/2.m3u8'),
  ]),
  'JK成人测试条目1': fullFilm(compactAdult[0], [makeLine('成人源', 4, 'https://good.example.com/adult.m3u8')]),
}

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
const errors = []
page.on('pageerror', e => errors.push(`PAGE ${String(e?.message ?? e).slice(0, 160)}`))
page.on('console', m => { if (m.type() === 'error') errors.push(`CONSOLE ${m.text().slice(0, 160)}`) })

await page.route(/^https:\/\/good\.example\.com\//, route => route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/vnd.apple.mpegurl', body: '#EXTM3U\n#EXTINF:1,\nseg.ts\n' }))
await page.route(/^https:\/\/bad\.example\.com\//, route => route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: 'not found' }))

await page.route('**/api/**', route => {
  const url = new URL(route.request().url())
  const path = url.pathname
  const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  if (path === '/api/cms/home') return ok({ updatedAt: Date.now(), sources: [], films: compactNormal, adultFilms: compactAdult })
  if (path === '/api/catalog/trending' || path === '/api/catalog/top-rated' || path === '/api/catalog/discover') return ok({ provider: 'tmdb', page: 1, totalPages: 1, results: [] })
  if (path === '/api/catalog/search') return ok({ provider: 'tmdb', query: url.searchParams.get('q') || '', page: 1, totalPages: 0, totalResults: 0, results: [] })
  if (path === '/api/douban/suggest') return ok({ items: [] })
  if (path === '/api/cms/search') {
    const wd = url.searchParams.get('wd') || ''
    if (url.searchParams.get('compact') === '1') {
      if (wd === 'jk') return ok({ query: wd, sources: [], films: compactNormal.filter(f => f.name.includes('JK')), adultFilms: compactAdult })
      if (wd === '坏片') return ok({ query: wd, sources: [], films: [compactNormal[2]], adultFilms: [] })
      return ok({ query: wd, sources: [], films: [], adultFilms: [] })
    }
    if (wd === 'JK与六法全书') return ok({ query: wd, sources: [], films: [allFull['JK与六法全书'], allFull['坠落JK与废人老师'], allFull['JK成人测试条目1']] })
    if (allFull[wd]) return ok({ query: wd, sources: [], films: [allFull[wd]] })
    return ok({ query: wd, sources: [], films: [] })
  }
  if (path === '/api/hls') return route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: '#EXTM3U\n#EXTINF:1,\nseg.ts\n' })
  return ok({ ok: true })
})

await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 })
await page.waitForSelector('.discover-form input', { timeout: 15000 })
const homeHidden = await page.evaluate(() => ({
  adultRail: document.querySelectorAll('#home-adult-rail').length,
  adultCards: document.querySelectorAll('.cms-adult-badge').length,
  adultTitles: (document.body.innerText.match(/JK成人测试条目/g) || []).length,
  gate: document.querySelectorAll('.home-adult-optin .adult-optin-btn').length,
  gateText: document.querySelector('.home-adult-optin .adult-optin-btn')?.textContent?.replace(/\s+/g, ' ').trim() || '',
}))
check('首页默认隐藏成人轨道与成人卡片', homeHidden.adultRail === 0 && homeHidden.adultCards === 0 && homeHidden.adultTitles === 0 && homeHidden.gate === 1 && homeHidden.gateText.includes('显示成人内容（2 部）'), JSON.stringify(homeHidden))
await page.locator('.home-adult-optin .adult-optin-btn').click()
await page.waitForSelector('#home-adult-rail .cms-result-card', { timeout: 10000 })
const homeOpen = await page.evaluate(() => ({
  cards: document.querySelectorAll('#home-adult-rail .cms-result-card').length,
  badges: document.querySelectorAll('#home-adult-rail .cms-adult-badge').length,
  titles: (document.body.innerText.match(/JK成人测试条目/g) || []).length,
}))
check('首页点开成人入口后显示成人轨道', homeOpen.cards === 2 && homeOpen.badges === 2 && homeOpen.titles === 2, JSON.stringify(homeOpen))
await page.locator('.home-adult-optin .adult-optin-btn').click()
await page.waitForTimeout(200)
const homeClosed = await page.evaluate(() => ({
  adultRail: document.querySelectorAll('#home-adult-rail').length,
  adultCards: document.querySelectorAll('.cms-adult-badge').length,
  adultTitles: (document.body.innerText.match(/JK成人测试条目/g) || []).length,
}))
check('首页再次点击成人入口后收起并移除', homeClosed.adultRail === 0 && homeClosed.adultCards === 0 && homeClosed.adultTitles === 0, JSON.stringify(homeClosed))
const input = page.locator('.discover-form input')
await input.fill('jk')
await input.press('Enter')
await page.waitForSelector('.search-cms-section:not(.is-adult) .cms-result-card', { timeout: 25000 })
await page.waitForTimeout(500)
const hidden = await page.evaluate(() => ({
  adultSections: document.querySelectorAll('.search-cms-section.is-adult').length,
  adultCards: document.querySelectorAll('.cms-adult-badge').length,
  adultTitles: (document.body.innerText.match(/JK成人测试条目/g) || []).length,
  adultWords: (document.body.innerText.match(/成人专区|仅限成人/g) || []),
  gateCount: document.querySelectorAll('.adult-optin-btn').length,
  gateText: document.querySelector('.adult-optin-btn')?.textContent?.replace(/\s+/g, ' ').trim() || '',
  normalCards: document.querySelectorAll('.search-cms-section:not(.is-adult) .cms-result-card').length,
}))
check('搜索结果默认不渲染 18+ 专区/成人卡片/成人标题', hidden.adultSections === 0 && hidden.adultCards === 0 && hidden.adultTitles === 0 && hidden.adultWords.length === 0, JSON.stringify(hidden))
check('默认只露出「显示成人内容」入口', hidden.gateCount === 1 && hidden.gateText.includes('显示成人内容（2 部）'), JSON.stringify(hidden))
check('普通在线片源仍正常显示', hidden.normalCards === 2, `cards=${hidden.normalCards}`)

// 主动点开后才渲染成人专区，再点收起
await page.locator('.adult-optin-btn').click()
await page.waitForSelector('.search-cms-section.is-adult .cms-result-card', { timeout: 10000 })
const opened = await page.evaluate(() => ({
  sections: document.querySelectorAll('.search-cms-section.is-adult').length,
  cards: document.querySelectorAll('.search-cms-section.is-adult .cms-result-card').length,
  badges: document.querySelectorAll('.search-cms-section.is-adult .cms-adult-badge').length,
  titles: (document.body.innerText.match(/JK成人测试条目/g) || []).length,
  head: document.querySelector('.search-cms-section.is-adult .search-cms-head')?.textContent?.replace(/\s+/g, ' ').trim() || '',
  btn: document.querySelector('.adult-optin-btn')?.textContent?.replace(/\s+/g, ' ').trim() || '',
}))
check('点开后才显示成人专区与全部成人卡片', opened.sections === 1 && opened.cards === 2 && opened.badges === 2 && opened.titles === 2 && opened.head.includes('成人专区') && opened.head.includes('仅限成人') && opened.btn.includes('收起成人内容'), JSON.stringify(opened))
await page.locator('.adult-optin-btn').click()
await page.waitForTimeout(200)
const recollapsed = await page.evaluate(() => ({
  sections: document.querySelectorAll('.search-cms-section.is-adult').length,
  cards: document.querySelectorAll('.cms-adult-badge').length,
  titles: (document.body.innerText.match(/JK成人测试条目/g) || []).length,
}))
check('再次点击后成人专区收起并从页面移除', recollapsed.sections === 0 && recollapsed.cards === 0 && recollapsed.titles === 0, JSON.stringify(recollapsed))

// 普通详情：「更多候选」里也不能混入成人条目
await page.locator('.search-cms-section:not(.is-adult) .cms-result-card .catalog-open').first().click()
await page.waitForSelector('.dt-title', { timeout: 15000 })
await page.waitForSelector('.cms-entries-more', { timeout: 25000 })
await page.locator('.cms-entries-more').click()
await page.waitForTimeout(200)
const entryText = await page.evaluate(() => [...document.querySelectorAll('.cms-film-select option')].map(o => o.textContent?.trim() || ''))
check('普通详情条目候选不混入 18+ 条目', entryText.join('|').includes('坠落JK与废人老师') && !entryText.join('|').includes('JK成人测试条目'), entryText.join(' / '))

// 水印线路：标记当前线后自动切到干净线，脏线默认折叠进展开区；撤销后恢复
await page.waitForSelector('.cms-line-watermark', { timeout: 15000 })
const beforeMark = await page.locator('.cms-src-row').count()
await page.locator('.cms-line-watermark').first().click()
await page.waitForTimeout(300)
const filtered = await page.evaluate(() => ({
  rows: document.querySelectorAll('.cms-src-row').length,
  moreText: document.querySelector('.cms-src-more')?.textContent?.trim() || '',
  currentChip: document.querySelector('.cms-line-chip.is-active strong')?.textContent?.trim() || '',
  feedback: document.querySelector('.cms-line-watermark')?.textContent?.trim() || '',
}))
check('标记水印后自动切到干净线，脏线收进展开区', beforeMark === 2 && filtered.rows === 1 && filtered.moreText === '展开全部 2 条线路' && filtered.currentChip === '速播资源' && filtered.feedback === '当前线路有水印', JSON.stringify(filtered))
await page.locator('.cms-src-more').click()
await page.waitForTimeout(200)
const revealed = await page.evaluate(() => ({
  rows: document.querySelectorAll('.cms-src-row').length,
  markedChips: document.querySelectorAll('.cms-line-chip.is-watermarked').length,
  dirtyLabels: [...document.querySelectorAll('.cms-line-chip.is-watermarked .cms-line-dirty')].map(n => n.textContent?.trim()),
  feedbackOnCount: document.querySelectorAll('.cms-line-watermark.is-on').length,
}))
check('展开后能看到已标水印线路与脏线标记', revealed.rows === 2 && revealed.markedChips === 1 && revealed.dirtyLabels[0] === '可能有推广水印' && revealed.feedbackOnCount === 0, JSON.stringify(revealed))
await page.locator('.cms-line-chip.is-watermarked').click()
await page.waitForTimeout(200)
const dirtyCurrent = await page.evaluate(() => document.querySelector('.cms-line-watermark.is-on')?.textContent?.trim() || '')
check('选中已标线路时反馈按钮显示已标状态', dirtyCurrent === '当前线路已标水印', dirtyCurrent)
await page.locator('.cms-line-watermark.is-on').click()
await page.waitForTimeout(200)
const restored = await page.evaluate(() => ({
  rows: document.querySelectorAll('.cms-src-row').length,
  markedChips: document.querySelectorAll('.cms-line-chip.is-watermarked').length,
  more: document.querySelectorAll('.cms-src-more').length,
}))
check('撤销水印标记后恢复干净状态', restored.rows === 2 && restored.markedChips === 0 && restored.more === 0, JSON.stringify(restored))
await page.keyboard.press('Escape').catch(() => {})
await page.locator('.dt-close, .dt-back').first().click({ timeout: 3000 }).catch(() => page.goto(BASE, { waitUntil: 'domcontentloaded' }))

// 全线路不可播：按钮禁用、顶部不承诺一起看、点击不建房
await page.waitForSelector('.discover-form input', { timeout: 15000 })
const input2 = page.locator('.discover-form input')
await input2.fill('坏片')
await input2.press('Enter')
await page.waitForSelector('.search-cms-section:not(.is-adult) .cms-result-card', { timeout: 25000 })
await page.locator('.search-cms-section:not(.is-adult) .cms-result-card .catalog-open').first().click()
await page.waitForSelector('.dt-title', { timeout: 15000 })
await page.waitForFunction(() => {
  const btn = document.querySelector('.cms-play-go:not(.is-solo)')
  return btn && /线路都播不了/.test(btn.textContent || '')
}, null, { timeout: 30000 }).catch(() => {})
const failed = await page.evaluate(() => {
  const btn = document.querySelector('.cms-play-go:not(.is-solo)')
  const solo = document.querySelector('.cms-play-go.is-solo')
  const hero = document.querySelector('.dt-play')
  const warn = document.querySelector('.cms-note.is-warn')?.textContent?.replace(/\s+/g, ' ').trim() || ''
  return {
    btnDisabled: Boolean(btn?.disabled), btnText: btn?.textContent?.trim() || '',
    soloDisabled: Boolean(solo?.disabled), heroText: hero?.textContent?.trim() || '',
    warn, states: [...document.querySelectorAll('.cms-line-state')].map(n => n.textContent?.trim() || ''),
  }
})
check('全线路实测失败后主按钮禁用并显示「线路都播不了」', failed.btnDisabled && failed.btnText.includes('线路都播不了') && failed.soloDisabled, JSON.stringify(failed))
check('顶部主按钮明确告知本片线路都播不了', failed.heroText.includes('本片线路都播不了'), failed.heroText)
check('提示出现替代路线或换片建议', failed.warn.includes('实测都播不了') && failed.warn.includes('换一部片'), failed.warn)
await page.locator('.dt-play:not(.is-solo)').click()
await page.waitForTimeout(800)
const roomOpened = await page.evaluate(() => Boolean(document.querySelector('.room-page')) || /[?&]room=/.test(location.search) || location.pathname.startsWith('/room'))
check('点击顶部按钮不会创建房间', !roomOpened, `roomOpened=${roomOpened}`)
check('无页面报错/接口错误', errors.filter(e => !/404|Failed to load resource/.test(e)).length === 0, errors.slice(0, 3).join(' | ') || 'clean')

await browser.close()
const passed = results.filter(r => r.ok).length
console.log(`\nSUMMARY ${passed}/${results.length} PASS`)
process.exit(passed === results.length ? 0 : 1)
