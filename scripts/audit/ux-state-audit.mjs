/**
 * 首页状态巡检（1.7.0 固化）
 *
 * 每次发布前对桌面 1440×900 / 手机 390×844 各跑一遍，覆盖上一版只检查静止态漏掉的问题：
 * - 手机进房打开后不再和搜索栏重叠，所有控件 ≥44px；桌面进房与搜索栏同高且无外层胶囊
 * - 搜索无结果提示在首屏可见、位于热门上方，不再埋到页面底部
 * - 手机收起态只有一个「展开全部」，展开后标题行可「收起」
 * - 海报副标题对比度 ≥4.5:1，字号手机 ≥11.5px / 桌面 ≥12px
 * - 1.8.40 起：CMS 首页「高分可看」来自「今晚可看」可播池且按评分降序；无 CMS 时回退「高分精选」来自 /api/catalog/top-rated
 * - 1.8.6：首页卖点在桌面/手机/矮屏 390×667 可见且不遮挡；「换一部」有可见文字；进房说明可见且对比度 ≥4.5:1
 *
 * 用法：
 *   MOCK=1 BASE=http://127.0.0.1:4173 node scripts/audit/ux-state-audit.mjs
 *   BASE=https://only-us-lite.pages.dev node scripts/audit/ux-state-audit.mjs
 */
import { chromium } from 'playwright-core'
import { mkdirSync } from 'node:fs'

const BASE = process.env.BASE || 'http://127.0.0.1:4173'
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const MOCK = process.env.MOCK === '1'
const SHOTS = process.env.SHOTS || '/home/user/shots/1.7.0'
const TAG = process.env.TAG || (MOCK ? 'local' : 'prod')
mkdirSync(SHOTS, { recursive: true })

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
}

const genres = ['科幻', '动作', '剧情', '悬疑', '喜剧', '动画']
const makeFilms = (prefix, count, ratingStart, step) =>
  Array.from({ length: count }, (_, i) => ({
    id: `tmdb-movie-${prefix}${i + 1}`,
    provider: 'tmdb',
    mediaType: 'movie',
    tmdbId: 5000 + i,
    title: `${prefix}${i + 1}`,
    year: 2024 + (i % 3),
    voteAverage: Number((ratingStart - i * step).toFixed(1)),
    overview: `${prefix}${i + 1} 简介`,
    genres: [genres[i % genres.length], genres[(i + 2) % genres.length]],
  }))
const trendingFilms = makeFilms('热播片', 20, 7.2, 0.05)
const topRatedFilms = [
  { ...makeFilms('高分片', 12, 9.8, 0.1)[0], id: 'tmdb-movie-highrated-0', title: '高分片0' },
  ...makeFilms('高分片', 12, 9.6, 0.1).map((f, i) => ({ ...f, title: `高分片${i + 1}` })),
]
const topRatedPayload = { provider: 'tmdb', page: 1, totalPages: 1, results: topRatedFilms }
const trendingPayload = { provider: 'tmdb', page: 1, totalPages: 10, results: trendingFilms }

/* 2026-12 首页改版：CMS 候选必须经 TMDB/豆瓣识别后才进「今晚可看」「高分推荐」，未收录进下方模板。 */
const cmsFilm = (key, name, type, extra = {}) => ({
  key,
  name,
  year: '2024',
  type,
  remarks: '更新至01集',
  poster: '/icon-512.png',
  lineCount: 2,
  siteCount: 2,
  episodeCount: 1,
  ...extra,
})
const cmsMockUnrated = Array.from({ length: 12 }, (_, i) => cmsFilm(`ok${i + 1}`, `已核对剧集${i + 1}`, '国产剧', { episodeCount: 24, remarks: '更新至24集' }))
const cmsMockRated = [
  cmsFilm('hi1', '高分剧A', '欧美剧', { episodeCount: 8 }),
  cmsFilm('hi2', '高分剧B', '欧美剧', { episodeCount: 8 }),
  cmsFilm('hi3', '高分剧C', '欧美剧', { episodeCount: 8 }),
  cmsFilm('hi4', '低分剧D', '欧美剧', { episodeCount: 8 }),
  cmsFilm('hi5', '高分剧E', '欧美剧', { episodeCount: 8 }),
  cmsFilm('hi6', '高分剧F', '欧美剧', { episodeCount: 8 }),
  cmsFilm('hi7', '高分剧G', '欧美剧', { episodeCount: 8 }),
  cmsFilm('hi8', '高分剧H', '欧美剧', { episodeCount: 8 }),
  cmsFilm('hi9', '高分剧I', '欧美剧', { episodeCount: 8 }),
]
const cmsMockLive = [
  cmsFilm('live1', '足球录像 12月27日', '足球'),
  cmsFilm('live2', 'NBA 常规赛 湖人vs勇士', '篮球'),
]
const cmsMockFallback = [
  ...Array.from({ length: 4 }, (_, i) => cmsFilm(`fb${i + 1}`, `短剧未收录${i + 1}`, '短剧')),
  cmsFilm('fb-dup', '短剧未收录1国语', '短剧'),
  cmsFilm('fb-adult', '成人未收录', '伦理三级', { isAdult: true }),
  cmsFilm('fb-noposter', '无海报未收录', '电影', { poster: '' }),
]
const cmsMockHomePayload = {
  updatedAt: Date.now(),
  sources: [],
  films: [...cmsMockUnrated, ...cmsMockRated, ...cmsMockLive],
  fallbackFilms: cmsMockFallback,
  adultFilms: [],
}
const cmsMockRatings = { 高分剧A: 9.2, 高分剧B: 8.9, 高分剧C: 8.5, 低分剧D: 6.1, 高分剧E: 8.2, 高分剧F: 8.0, 高分剧G: 7.8, 高分剧H: 7.6, 高分剧I: 7.5 }
function cmsMockRecognize(items) {
  const matches = {}
  for (const item of items) {
    const name = String(item?.name ?? '')
    if (name.startsWith('已核对剧集')) {
      matches[item.key] = { source: 'tmdb', tmdbId: 9000 + Number(name.replace(/\D/g, '') || 0), tmdbMediaType: 'tv', title: name, year: 2024, poster: '/icon-512.png', genres: ['剧情'] }
    } else if (name in cmsMockRatings) {
      matches[item.key] = { source: 'tmdb', tmdbId: 9500 + Object.keys(cmsMockRatings).indexOf(name), tmdbMediaType: 'tv', title: name, year: 2024, poster: '/icon-512.png', genres: ['剧情'], region: '欧美', voteAverage: cmsMockRatings[name], voteCount: 2000 }
    }
  }
  return { matches, pending: [] }
}
const mockCmsApi = async route => {
  const path = new URL(route.request().url()).pathname
  const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  if (path === '/api/cms/home') return ok(cmsMockHomePayload)
  if (path === '/api/cms/recognize') {
    const body = route.request().postDataJSON?.() ?? {}
    return ok(cmsMockRecognize(Array.isArray(body.items) ? body.items : []))
  }
  return false
}

function rgbLuminance(color) {
  const m = color.match(/rgba?\(([^)]+)\)/)
  if (!m) return 0
  const [r, g, b] = m[1].split(',').map(v => Number(v.trim())).slice(0, 3)
  const f = v => {
    const x = v / 255
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}
const contrast = (a, b) => {
  const la = rgbLuminance(a)
  const lb = rgbLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}
const compositeContrast = (fg, bg) => {
  const fm = fg.match(/rgba?\(([^)]+)\)/)
  const bm = bg.match(/rgba?\(([^)]+)\)/)
  if (!fm || !bm) return 0
  const f = fm[1].split(',').map(v => Number(v.trim()))
  const b = bm[1].split(',').map(v => Number(v.trim()))
  const alpha = f.length > 3 ? f[3] : 1
  const mixed = [0, 1, 2].map(i => Math.round(f[i] * alpha + b[i] * (1 - alpha)))
  return contrast(`rgb(${mixed.join(',')})`, bg)
}

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const snapshot = {}

for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []
  const toleratedConsoleErrors = []
  const imageServerErrors = []
  const otherServerErrors = []
  page.on('pageerror', e => pageErrors.push(String(e?.message ?? e).slice(0, 200)))
  page.on('response', res => {
    if (res.status() < 500) return
    const entry = { status: res.status(), url: res.url().slice(0, 180) }
    if (res.request().resourceType() === 'image') imageServerErrors.push(entry)
    else otherServerErrors.push(entry)
  })
  page.on('console', m => {
    if (m.type() !== 'error') return
    const text = m.text().slice(0, 200)
    // 部署切换边缘瞬间偶发 HTTP2 资源协议错误（多为外部海报/图片连接被重置），不计为页面逻辑错误；
    // 其他 console error（脚本异常、接口报错等）仍然照常判定失败。
    if (/Failed to load resource: net::ERR_HTTP2_PROTOCOL_ERROR/.test(text)) {
      toleratedConsoleErrors.push(text)
      return
    }
    consoleErrors.push(text)
  })
  const classifyConsoleErrors = () => {
    const real = []
    const tolerated = [...toleratedConsoleErrors]
    for (const text of consoleErrors) {
      const match = text.match(/Failed to load resource: the server responded with a status of (\d+)/)
      if (match) {
        const code = Number(match[1])
        const apiHit = otherServerErrors.find(item => item.status === code)
        const imageHit = imageServerErrors.find(item => item.status === code)
        // 只容忍纯图片资源的 5xx（外部图床/海报偶发 502，页面有兜底）；任何接口 5xx 仍判失败。
        if (!apiHit && imageHit) {
          tolerated.push(`${text} @ ${imageHit.url}`)
          continue
        }
      }
      real.push(text)
    }
    return { real, tolerated }
  }

  if (MOCK) {
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname
      const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (path === '/api/catalog/trending') return ok(trendingPayload)
      if (path === '/api/catalog/top-rated') return ok(topRatedPayload)
      if (path === '/api/catalog/discover') return ok({ provider: 'tmdb', page: 1, totalPages: 0, results: [] })
      if (path === '/api/catalog/search') return ok({ provider: 'tmdb', query: '', page: 1, totalPages: 0, totalResults: 0, results: [] })
      if (path === '/api/douban/suggest') return ok({ items: [] })
      if (path === '/api/cms/home' || path === '/api/cms/recognize') return await mockCmsApi(route)
      if (path === '/api/cms/search') return ok({ query: '', sources: [], films: [] })
      return ok({ provider: 'tmdb', page: 1, totalPages: 0, results: [], items: [] })
    })
  }

  const topRatedResponsePromise = page
    .waitForResponse(r => r.url().includes('/api/catalog/top-rated'), { timeout: 15000 })
    .catch(() => null)
  const cmsHomeResponsePromise = page
    .waitForResponse(r => new URL(r.url()).pathname === '/api/cms/home', { timeout: 15000 })
    .catch(() => null)
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 })
  // 1.9.12 起冷启动先渲染同版式骨架（也用 .catalog-card 占位），必须等真实三轨卡片出现后再巡检。
  await page.waitForSelector('.home-rails:not(.home-rails-skeleton) .catalog-card', { timeout: 45000 })
  const topRatedResponse = await topRatedResponsePromise
  const cmsHomeResponse = await cmsHomeResponsePromise
  await page.waitForSelector('.home-rails:not(.home-rails-skeleton) .home-cms-grid', { timeout: 60000 }).catch(() => {})
  // 1.9.26：首包快照会让 .home-cms-grid 立即可见，但后台 /cms/home + recognize 刷新尚未结束时
  // 本巡检验证的是「刷新后的完整片单」，需等应用写出当日缓存再取样，避免用首包半成品误判排序。
  await page
    .waitForFunction(
      () => {
        try {
          const cached = JSON.parse(localStorage.getItem('only-us-cms-home-v12') || 'null')?.value
          return Array.isArray(cached?.films) && cached.films.length > 0 && Boolean(cached.recognizedAt)
        } catch {
          return false
        }
      },
      null,
      { timeout: 20000 },
    )
    .catch(() => {})
  await page.waitForTimeout(800)

  console.log(`\n=== ${label} ${viewport.width}×${viewport.height} ===`)
  const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }))
  check(`${label} 首页无横向溢出`, overflow.sw <= overflow.iw + 1, `${overflow.sw}/${overflow.iw}`)
  const heroState = await page.evaluate(() => {
    const bgs = [...document.querySelectorAll('.hero-bg')]
    const bg = bgs[0]
    const cs = bg ? getComputedStyle(bg) : null
    const poster = document.querySelector('.hero-poster-frame img')
    return {
      bgCount: bgs.length,
      bgOpacity: cs?.opacity ?? '',
      bgTransition: cs?.transitionDuration ?? '',
      hasPoster: Boolean(poster && poster.getBoundingClientRect().width > 0),
      posterDomCount: document.querySelectorAll('.hero-poster, .hero-poster-frame').length,
      sameMedia: Boolean(poster && bg && bg.getAttribute('src') === poster.getAttribute('src')),
    }
  })
  // 1.9.19：Hero 只保留单层背景，不再渲染右侧海报；仍要求单背景、无叠层淡入。
  check(`${label} Hero 同帧单背景无叠层淡入（无残影）`, !heroState.hasPoster && heroState.posterDomCount === 0 && !heroState.sameMedia && heroState.bgCount === 1 && heroState.bgOpacity === '1' && heroState.bgTransition.split(',').every(v => v.trim() === '0s'), JSON.stringify(heroState))

  /* ---------- 高分轨道数据源（1.8.40 起 CMS 模式走可播池，异常时回退 TMDB） ---------- */
  const topRatedData = topRatedResponse ? await topRatedResponse.json().catch(() => null) : null
  check(`${label} 请求 /api/catalog/top-rated`, Boolean(topRatedResponse && topRatedResponse.status() === 200 && topRatedData?.results?.length), topRatedResponse ? `HTTP ${topRatedResponse.status()} · ${topRatedData?.results?.length ?? 0} 部` : '无响应')

  const rails = await page.evaluate(() =>
    [...document.querySelectorAll('.home-rail')].map(rail => ({
      heading: rail.querySelector('h3')?.innerText?.trim() || '',
      titles: [...rail.querySelectorAll('.catalog-title')].map(el => el.innerText.trim()),
      ratings: [...rail.querySelectorAll('.catalog-rating')].map(el => Number((el.innerText.match(/[\d.]+/) || [])[0] || 0)),
      empty: Boolean(rail.querySelector('.home-high-empty')),
    })),
  )
  const expectedCount = viewport.width <= 640 ? 8 : 10
  const expectCmsHome = rails.some(r => r.heading === '今晚可看')
  if (expectCmsHome) {
    const running = rails.find(r => r.heading === '今晚可看')
    const highRated = rails.find(r => r.heading === '高分推荐')
    const unknown = rails.find(r => r.heading.includes('未收录'))
    const runningTitles = new Set(running?.titles ?? [])
    const liveRe = /(足球|篮球|NBA|CBA|英超|西甲|意甲|德甲|欧冠|中超|世界杯|联赛|赛事|录像)/i
    const cached = await page.evaluate(() => {
      try { return JSON.parse(window.localStorage.getItem('only-us-cms-home-v12') || 'null')?.value ?? null } catch { return null }
    })
    const recognized = Array.isArray(cached?.films) ? cached.films : []
    // 1.9.18：Hero 5 部与三轨全去重，高分轨不再包含 Hero 已占用的片目；
    // 期望列表 = 评分 ≥7.0 已核对片目减去 Hero 5 部，顺延补位后仍按分降序。
    // 1.9.24：Hero 去掉圆点指示器后，不再从圆点读片名；用「换一部」逐张切完 5 部，从真实渲染的
    // .hero-title 收集片名（以实际页面为准，避免与缓存推导口径不一致造成误报）。
    const heroTitles = []
    for (let i = 0; i < 5; i++) {
      const title = (await page.locator('.hero-title').innerText()).trim()
      if (title && !heroTitles.includes(title)) heroTitles.push(title)
      if (i < 4) {
        await page.locator('.hero-round').click()
        await page
          .waitForFunction(
            prev => (document.querySelector('.hero-title')?.textContent || '').trim() !== prev,
            title,
            { timeout: 4500 },
          )
          .catch(() => {})
        await page.waitForTimeout(150)
      }
    }
    const heroTitleSet = new Set(heroTitles)
    const ratedNames = recognized
      .filter(f => typeof f.voteAverage === 'number' && f.voteAverage >= 7.0 && (f.verifiedBy === 'tmdb' || f.verifiedBy === 'douban'))
      .sort((a, b) => (Number(b.voteAverage) || 0) - (Number(a.voteAverage) || 0) || String(a.name ?? '').localeCompare(String(b.name ?? ''), 'zh-CN'))
      .map(f => String(f.name ?? '').trim())
      .filter(name => Boolean(name) && !heroTitleSet.has(name))
    // 1.9.13：高分推荐与另两轨同一模板，默认 12（手机 6）+ 展开全部；只取已核对且真实评分 ≥ 7.0，按分降序。
    const highPreview = viewport.width <= 640 ? 6 : 12
    const expectedFull = ratedNames
    const expected = ratedNames.slice(0, highPreview)
    if (highRated) snapshot[`${label}-topRated`] = { expected, actual: highRated.titles, heroTitles }
    check(
      `${label} Hero 5 部与高分推荐去重：重复 0`,
      Boolean(highRated && heroTitles.length === 5 && highRated.titles.every(title => !heroTitleSet.has(title))),
      highRated ? `Hero ${heroTitles.length} 部（${heroTitles.join('/')}）· 高分 ${highRated.titles.length} 部 · 重复 ${highRated.titles.filter(title => heroTitleSet.has(title)).join('/') || '0'}` : '无高分轨道',
    )
    check(`${label} 今晚可看只展示 TMDB/豆瓣已核对影视剧`, Boolean(running && running.titles.length > 0 && running.titles.every(title => !liveRe.test(title))), running ? `${running.titles.length} 部 · ${running.titles.slice(0, 3).join('/')}` : `rails=${rails.map(r => r.heading).join(',')}`)
    check(`${label} 未收录条目分流到下方模板且无评分`, Boolean(unknown && unknown.titles.length > 0 && unknown.titles.every(title => !runningTitles.has(title)) && unknown.ratings.every(v => !v)), unknown ? `${unknown.titles.length} 部 · 评分 ${unknown.ratings.length}` : '无未收录分区')
    check(
      `${label} 三轨去重：今晚可看与高分推荐不重复占位`,
      Boolean(!highRated || highRated.titles.every(title => !runningTitles.has(title))),
      highRated ? `今晚 ${runningTitles.size} / 高分 ${highRated.titles.length} · 重复 ${[...highRated.titles].filter(title => runningTitles.has(title)).join('/') || '0'}` : '无高分轨道',
    )
    const ratedOk = expected.length === 0
      ? !highRated || (highRated.titles.length === 0 && highRated.empty)
      : Boolean(highRated && JSON.stringify(highRated.titles) === JSON.stringify(expected) && highRated.ratings.every((v, i, arr) => v > 0 && (i === 0 || arr[i - 1] >= v)))
    check(`${label} 高分推荐按 TMDB/豆瓣评分降序且顺序正确`, ratedOk, highRated ? `默认期望 ${expected.length}/${expectedFull.length} 部（${expected.slice(0, 3).join('/')}…），实际 ${highRated.titles.length} 部（${highRated.titles.slice(0, 3).join('/')}…）· ${highRated.ratings.join(',')}${highRated.empty ? ' · 空态' : ''}` : `无高分推荐轨道 · expected=${expected.length}/${expectedFull.length}`)
    check(`${label} 高分推荐门槛 ≥7.0，不拿 6.x 凑数`, !highRated || (highRated.titles.length === 0 || (highRated.ratings.every(v => v >= 7.0) && !highRated.titles.includes('低分剧D'))), highRated ? `评分 ${highRated.ratings.join(',')} · 标题 ${highRated.titles.join('/')}` : '无轨道')
    check(`${label} 高分推荐不混入未收录条目`, !highRated || highRated.titles.every(title => !unknown?.titles.includes(title)), highRated ? highRated.titles.slice(0, 4).join('/') : '无轨道')
    const unknownTitles = unknown?.titles ?? []
    const unknownCards = await page.evaluate(() =>
      [...document.querySelectorAll('.home-unknown-grid .catalog-card')].map(card => ({
        title: (card.querySelector('.catalog-title')?.innerText || '').trim(),
        sub: (card.querySelector('.catalog-sub')?.innerText || '').trim(),
        poster: Boolean(card.querySelector('img')?.getAttribute('src')),
        adult: card.classList.contains('is-adult') || Boolean(card.querySelector('.cms-adult-badge')),
      })),
    )
    const unknownPosters = {
      cards: unknownCards.length,
      withPoster: unknownCards.filter(card => card.poster).length,
      subs: unknownCards.map(card => card.sub),
    }
    const forbidden = /成人|SWAG|国模|私拍|足交|嫩穴|骚穴|偷情|做爱|高潮|屁股|送炮|肛塞|下流|巨屌|口活|吞精|精液|私处|轮奸|调教|SM|性虐|贩黄|18\+|三级片|情色|色情|足球|篮球|NBA|CBA|英超|西甲|意甲|德甲|欧冠|中超|世界杯|联赛|赛事|录像|直播|歌谣大战|演唱会|颁奖|盛典|晚会|无海报|国语/
    // 影视剧标题本身可能包含「直播」等词（如《快乐老家2之直播聚会》）；类型误放行由副标题（年份 · 类型）兜底校验。
    const forbiddenTitle = /成人|SWAG|国模|私拍|偷情|做爱|高潮|屁股|送炮|肛塞|下流|巨屌|口活|吞精|精液|私处|轮奸|调教|性虐|贩黄|18\+|三级片|情色|色情|无海报/
    const ordinaryCards = unknownCards.filter(card => !card.adult)
    const adultCards = unknownCards.filter(card => card.adult)
    const titleOk = ordinaryCards.every(card => !forbiddenTitle.test(card.title) && !/直播(?:回放|录像)/.test(card.title))
    const subOk = ordinaryCards.every(card => !forbidden.test(card.sub))
    const adultSunk =
      (adultCards.length === 0 && !MOCK) ||
      (adultCards.length > 0 &&
        adultCards.every((_, index) => unknownCards[unknownCards.length - adultCards.length + index]?.adult))
    const first36Ordinary = unknownCards.slice(0, Math.min(36, ordinaryCards.length)).every(card => !card.adult)
    const unknownOk = MOCK
      ? unknownCards.length === 5 &&
        adultCards.length === 1 &&
        unknownCards.at(-1)?.adult === true &&
        ordinaryCards.length === 4 &&
        new Set(unknownTitles).size === unknownTitles.length &&
        titleOk &&
        subOk &&
        adultSunk &&
        first36Ordinary
      : unknownTitles.length > 0 &&
        new Set(unknownTitles).size === unknownTitles.length &&
        titleOk &&
        subOk &&
        adultSunk &&
        first36Ordinary &&
        unknownPosters.cards === unknownTitles.length &&
        unknownPosters.withPoster === unknownPosters.cards
    check(
      `${label} 未收录区：普通条目过滤体育/直播/无海报，成人保留沉底`,
      unknownOk,
      `${unknownTitles.length} 部（成人 ${adultCards.length} 尾部）· 海报 ${unknownPosters.withPoster}/${unknownPosters.cards} · ${unknownTitles.join('/')}`,
    )
  } else if (topRatedData?.results?.length) {
    const running = rails.find(r => r.heading === '正在热播')
    const highRated = rails.find(r => r.heading === '高分精选')
    if (running && highRated) {
      const runningTitles = new Set(running.titles)
      const expected = [...topRatedData.results]
        .filter(f => !runningTitles.has(f.title) && Number(f.voteAverage) > 0)
        .sort((a, b) => Number(b.voteAverage) - Number(a.voteAverage))
        .slice(0, expectedCount)
        .map(f => f.title)
      snapshot[`${label}-topRated`] = { expected, actual: highRated.titles }
      check(`${label} 高分精选来自全库高分片单且数量正确`, JSON.stringify(highRated.titles) === JSON.stringify(expected), `期望 ${expected.length} 部（${expected.slice(0, 3).join('/')}…），实际 ${highRated.titles.length} 部（${highRated.titles.slice(0, 3).join('/')}…）`)
      check(`${label} 高分精选按评分降序`, highRated.ratings.every((v, i, arr) => i === 0 || arr[i - 1] >= v), highRated.ratings.join(','))
      check(`${label} 高分精选不与正在热播重复`, highRated.titles.every(t => !runningTitles.has(t)), `${running.titles.length} vs ${highRated.titles.length}`)
    } else {
      check(`${label} 高分精选独立数据源生效`, false, `rails=${rails.map(r => r.heading).join(',')}`)
    }
  } else {
    check(`${label} 高分精选独立数据源生效`, false, `rails=${rails.map(r => r.heading).join(',')}`)
  }

  /* ---------- 副标题可读性 ---------- */
  const subtitle = await page.evaluate(() => {
    const el = document.querySelector('.home-rail .catalog-card .catalog-sub')
    const cs = getComputedStyle(el)
    const bodyBg = getComputedStyle(document.body).backgroundColor
    return { color: cs.color, fontSize: parseFloat(cs.fontSize), bodyBg }
  })
  const ratio = contrast(subtitle.color, subtitle.bodyBg)
  check(`${label} 海报副标题对比度 ≥ 4.5:1`, ratio >= 4.5, `${ratio.toFixed(2)}:1 · ${subtitle.color} on ${subtitle.bodyBg}`)
  check(`${label} 海报副标题字号可读`, subtitle.fontSize >= (viewport.width <= 640 ? 11.5 : 12), `${subtitle.fontSize}px`)

  /* ---------- 设计 token：辅助文字在浮层纯色底上的可读性（1.8.11 / A6） ---------- */
  const tokenProbe = await page.evaluate(() => {
    const probe = document.createElement('span')
    probe.style.cssText = 'position:absolute;left:-9999px;top:-9999px;color:var(--muted-2);background-color:var(--color-surface-solid)'
    document.body.appendChild(probe)
    const cs = getComputedStyle(probe)
    const out = { color: cs.color, bg: cs.backgroundColor }
    probe.remove()
    return out
  })
  const tokenRatio = contrast(tokenProbe.color, tokenProbe.bg)
  check(`${label} 辅助文字 token 对比度 ≥ 4.5:1`, tokenRatio >= 4.5, `${tokenRatio.toFixed(2)}:1 · ${tokenProbe.color} on ${tokenProbe.bg}`)

  /* ---------- 首页卖点与「换一部」可见性（1.8.6） ---------- */
  const hero = await page.evaluate(() => {
    const promise = document.querySelector('.hero-promise')
    const promiseWrap = document.querySelector('.hero')
    const actions = document.querySelector('.hero-actions')
    const round = document.querySelector('.hero-round')
    if (!promise || !promiseWrap || !actions) return null
    const pr = promise.getBoundingClientRect()
    const hr = promiseWrap.getBoundingClientRect()
    const ar = actions.getBoundingClientRect()
    const cs = getComputedStyle(promise)
    const rr = round?.getBoundingClientRect()
    const rcs = round ? getComputedStyle(round) : null
    return {
      visible: cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.9 && pr.width > 0 && pr.height > 0,
      fontSize: parseFloat(cs.fontSize),
      color: cs.color,
      withinHero: pr.top >= hr.top - 1 && pr.bottom <= hr.bottom + 1,
      notOverlap: pr.bottom <= ar.top + 1,
      text: promise.innerText.trim(),
      roundText: round?.innerText.trim() || '',
      roundVisible: Boolean(round && rr && rcs && rcs.display !== 'none' && rr.width > 0 && rr.height > 0),
      roundH: rr ? Math.round(rr.height) : 0,
    }
  })
  check(
    `${label} 首页卖点可见且不遮挡操作按钮`,
    Boolean(hero && hero.visible && hero.withinHero && hero.notOverlap && hero.text.includes('一个房码，两台设备，同一部片') && hero.fontSize >= (viewport.width <= 640 ? 12 : 13.5)),
    hero ? `${hero.fontSize}px · ${hero.color} · within=${hero.withinHero} · noOverlap=${hero.notOverlap}` : '未找到 .hero-promise',
  )
  check(
    `${label} 「换一部」按钮有可见文字且可点`,
    Boolean(hero && hero.roundVisible && hero.roundText === '换一部' && hero.roundH >= (viewport.width <= 640 ? 40 : 48)),
    hero ? `text="${hero.roundText}" · h=${hero.roundH}` : '未找到 .hero-round',
  )

  /* ---------- 展开全部去重：三段式首页每段最多一个，不允许同一轨道重复 ---------- */
  const expandButtons = await page.evaluate(() =>
    [...document.querySelectorAll('button')].filter(el => {
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && el.innerText.trim() === '展开全部'
    }).map(el => ({
      cls: el.className,
      h: Math.round(el.getBoundingClientRect().height),
      rail: el.closest('.home-rail')?.querySelector('h3')?.innerText?.trim() || 'page',
    })),
  )
  const expandRails = expandButtons.map(item => item.rail)
  check(
    `${label} 收起态每条轨道最多一个「展开全部」`,
    expandButtons.length > 0 && expandButtons.every(item => item.h >= 44) && new Set(expandRails).size === expandRails.length,
    JSON.stringify(expandButtons),
  )
  const highExpand = page.locator('.home-rail:has(.home-high-grid) .rail-more:visible')
  const hasHighExpand = (await highExpand.count()) > 0
  const expandVisible = hasHighExpand
    ? highExpand.first()
    : viewport.width <= 640
      ? page.locator('.catalog-more-btn:visible').first()
      : page.locator('.rail-more:visible').first()
  const highBefore = await page.evaluate(() => [...document.querySelectorAll('.home-high-grid .catalog-title')].map(el => el.innerText.trim()))
  if (await expandVisible.count()) {
    await expandVisible.click()
    await page.waitForTimeout(350)
    const afterExpand = await page.evaluate(() => ({
      highVisible: Boolean(document.querySelector('.home-high-grid')),
      highEmpty: Boolean(document.querySelector('.home-high-empty')),
      highTitles: [...document.querySelectorAll('.home-high-grid .catalog-title')].map(el => el.innerText.trim()),
      highRatings: [...document.querySelectorAll('.home-high-grid .catalog-rating')].map(el => Number((el.innerText.match(/[\d.]+/) || [])[0] || 0)),
      runningCards: document.querySelectorAll('.home-rail .rail-grid .catalog-card').length,
    }))
    const ratedDescending = afterExpand.highRatings.every((v, i, arr) => v >= 7.0 && (i === 0 || arr[i - 1] >= v))
    const expandOk = hasHighExpand
      ? afterExpand.highVisible && afterExpand.highTitles.length > highBefore.length && ratedDescending && !afterExpand.highTitles.includes('低分剧D')
      : MOCK
        ? afterExpand.highVisible && afterExpand.highTitles.length === 3 && ratedDescending && !afterExpand.highTitles.includes('低分剧D') &&
          await page.evaluate(() => {
            return document.querySelectorAll('.hero-dots, .hero-dot').length === 0
          })
        : highBefore.length === 0
          ? !afterExpand.highVisible && afterExpand.highEmpty
          : afterExpand.highVisible && afterExpand.highTitles.length === highBefore.length && JSON.stringify(afterExpand.highTitles) === JSON.stringify(highBefore) && ratedDescending && !afterExpand.highTitles.includes('低分剧D')
    check(`${label} ${hasHighExpand ? '高分推荐展开全部后仍按评分降序且不漏高分' : '展开后高分推荐仍保留且不漏高分'}`, expandOk, JSON.stringify({ hasHighExpand, before: highBefore.length, ...afterExpand }))
    if (hasHighExpand) {
      const highCollapse = page.locator('.home-rail:has(.home-high-grid) .rail-more:visible').first()
      if (await highCollapse.isVisible().catch(() => false)) await highCollapse.click()
    } else {
      const collapse = page.getByRole('button', { name: '收起' }).first()
      if (await collapse.isVisible().catch(() => false)) await collapse.click()
      else await expandVisible.click()
    }
    await page.waitForTimeout(250)
  }
  if (viewport.width <= 640) {
    await page.locator('.catalog-more-btn').first().click()
    await page.waitForTimeout(350)
    const expanded = await page.evaluate(() =>
      [...document.querySelectorAll('button')].filter(el => {
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && el.innerText.trim() === '收起'
      }).map(el => ({ h: Math.round(el.getBoundingClientRect().height) })),
    )
    check('手机展开后标题行出现唯一「收起」且触控 ≥44px', expanded.length === 1 && expanded[0].h >= 44, JSON.stringify(expanded))
    await page.getByRole('button', { name: '收起' }).click()
    await page.waitForTimeout(300)
  }
  await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-home.png`, fullPage: viewport.width <= 640 })

  /* ---------- 进房表单 ---------- */
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(120)
  await page.getByRole('button', { name: /直接进房/ }).first().click()
  await page.waitForTimeout(350)
  const join = await page.evaluate(() => {
    const rect = el => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), display: cs.display, border: cs.borderTopWidth, bg: cs.backgroundColor }
    }
    const form = document.querySelector('.join-form')
    const search = document.querySelector('.discover-form')
    const controls = [...document.querySelectorAll('.join-form input, .join-form button')].map(el => {
      const r = el.getBoundingClientRect()
      return { tag: el.tagName, text: (el.innerText || el.placeholder || '').trim(), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), right: Math.round(r.right) }
    })
    const toolbar = document.querySelector('.discover-toolbar')
    const tr = toolbar.getBoundingClientRect()
    const helpEl = document.querySelector('.join-help')
    const hr = helpEl?.getBoundingClientRect()
    const hcs = helpEl ? getComputedStyle(helpEl) : null
    return {
      toolbar: { x: Math.round(tr.x), right: Math.round(tr.right), w: Math.round(tr.width), sw: document.documentElement.scrollWidth, iw: window.innerWidth },
      form: rect(form), search: rect(search), controls,
      formContains: controls.every(c => c.x >= tr.x - 1 && c.right <= tr.right + 1),
      help: helpEl && hr && hcs
        ? {
            text: helpEl.innerText.trim(),
            visible: hcs.display !== 'none' && hcs.visibility !== 'hidden' && hr.width > 0 && hr.height > 0 && parseFloat(hcs.opacity) > 0.5,
            fontSize: parseFloat(hcs.fontSize),
            color: hcs.color,
            bodyBg: getComputedStyle(document.body).backgroundColor,
            inToolbar: hr.left >= tr.left - 1 && hr.right <= tr.right + 1,
          }
        : null,
      overlap: (() => {
        const s = search?.getBoundingClientRect()
        const j = form?.getBoundingClientRect()
        if (!s || !j || s.width === 0 || j.width === 0) return false
        return !(s.right <= j.left + 0.5 || j.right <= s.left + 0.5 || s.bottom <= j.top + 0.5 || j.bottom <= s.top + 0.5)
      })(),
    }
  })
  check(`${label} 进房与搜索栏不重叠`, !join.overlap, JSON.stringify({ search: join.search, join: join.form }))
  check(`${label} 进房表单无横向溢出且控件在工具栏内`, join.toolbar.sw <= join.toolbar.iw + 1 && join.formContains, JSON.stringify(join.controls))
  check(`${label} 进房控件触控高度 ≥44px`, join.controls.every(c => c.h >= 44), join.controls.map(c => `${c.text}:${c.h}`).join(' · '))
  check(`${label} 进房为深色 18px 卡片（1px hairline + #18181b）`, join.form && join.form.border === '1px' && join.form.bg === 'rgb(24, 24, 27)', JSON.stringify({ border: join.form?.border, bg: join.form?.bg }))
  const joinHelpRatio = join.help ? compositeContrast(join.help.color, join.help.bodyBg) : 0
  check(
    `${label} 进房输入说明可见且对比度 ≥ 4.5:1`,
    Boolean(join.help && join.help.visible && join.help.inToolbar && join.help.text.includes('6 位字母数字') && join.help.text.includes('房间过期') && joinHelpRatio >= 4.5),
    join.help ? `ratio=${joinHelpRatio.toFixed(2)}:1 · ${join.help.fontSize}px · ${join.help.text}` : '未找到 .join-help',
  )
  if (viewport.width <= 640) {
    check('手机进房打开时搜索栏让位', join.search?.display === 'none' || join.search?.w === 0, JSON.stringify(join.search))
  }
  await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-join.png` })
  await page.getByRole('button', { name: '取消' }).click()
  await page.waitForTimeout(250)

  /* ---------- 搜索无结果反馈 ---------- */
  await page.evaluate(() => window.scrollTo(0, 0))
  const input = page.locator('.discover-form input')
  await input.fill('zzzz不存在zzzz')
  await input.press('Enter')
  await page.waitForSelector('.discover-empty', { state: 'visible', timeout: 15000 })
  await page.waitForTimeout(900)
  const empty = await page.evaluate(() => {
    const el = document.querySelector('.discover-empty')
    const r = el.getBoundingClientRect()
    const railsEl = document.querySelector('.home-rails')
    const rr = railsEl?.getBoundingClientRect()
    return {
      top: Math.round(r.top),
      bottom: Math.round(r.bottom),
      viewportH: window.innerHeight,
      scrollY: Math.round(window.scrollY),
      text: el.innerText.replace(/\n+/g, ' | '),
      railsTop: rr ? Math.round(rr.top) : null,
      railsBelow: rr ? r.bottom <= rr.top + 1 : false,
    }
  })
  check(`${label} 无结果提示首屏可见`, empty.top >= 0 && empty.bottom <= empty.viewportH, JSON.stringify({ top: empty.top, bottom: empty.bottom, viewportH: empty.viewportH, scrollY: empty.scrollY }))
  check(`${label} 无结果提示位于热门上方且文案指向下方`, empty.railsBelow && empty.text.includes('没有找到「zzzz不存在zzzz」') && empty.text.includes('下面'), `${empty.top} < ${empty.railsTop} · ${empty.text}`)
  await page.screenshot({ path: `${SHOTS}/${TAG}-${label}-noresult.png` })

  const classifiedConsole = classifyConsoleErrors()
  check(`${label} 无页面 JS 报错`, pageErrors.length === 0, pageErrors.join(' / '))
  check(
    `${label} 无 console error`,
    classifiedConsole.real.length === 0,
    classifiedConsole.real.join(' / ') ||
      (classifiedConsole.tolerated.length ? `容忍图片/HTTP2 资源偶发错误 ${classifiedConsole.tolerated.length} 条` : ''),
  )
  await context.close()
}

/* 桌面与手机高分精选前 8 必须完全一致 */
if (snapshot['desktop-topRated'] && snapshot['mobile-topRated']) {
  const dAll = snapshot['desktop-topRated'].actual
  const mAll = snapshot['mobile-topRated'].actual
  const pairLen = Math.min(dAll.length, mAll.length, 8)
  const d8 = dAll.slice(0, pairLen)
  const m8 = mAll.slice(0, pairLen)
  check('桌面与手机高分推荐前 8 一致', pairLen > 0 && JSON.stringify(d8) === JSON.stringify(m8), `桌面 ${dAll.length} 部取前 ${pairLen}：${d8.join(',')} / 手机 ${mAll.length} 部：${m8.join(',')}`)
}

/* 矮屏手机：iPhone SE 一档，1.8.6 起卖点不再被隐藏 */
{
  const viewport = { width: 390, height: 667 }
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  if (MOCK) {
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname
      const ok = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (path === '/api/catalog/trending') return ok(trendingPayload)
      if (path === '/api/catalog/top-rated') return ok(topRatedPayload)
      if (path === '/api/catalog/discover') return ok({ provider: 'tmdb', page: 1, totalPages: 0, results: [] })
      if (path === '/api/catalog/search') return ok({ provider: 'tmdb', query: '', page: 1, totalPages: 0, totalResults: 0, results: [] })
      if (path === '/api/douban/suggest') return ok({ items: [] })
      if (path === '/api/cms/home' || path === '/api/cms/recognize') return await mockCmsApi(route)
      if (path === '/api/cms/search') return ok({ query: '', sources: [], films: [] })
      return ok({ provider: 'tmdb', page: 1, totalPages: 0, results: [], items: [] })
    })
  }
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.hero-promise', { state: 'visible', timeout: 20000 })
  await page.waitForTimeout(800)
  const short = await page.evaluate(() => {
    const promise = document.querySelector('.hero-promise')
    const wrap = document.querySelector('.hero')
    const actions = document.querySelector('.hero-actions')
    const round = document.querySelector('.hero-round')
    const pr = promise.getBoundingClientRect()
    const hr = wrap.getBoundingClientRect()
    const ar = actions.getBoundingClientRect()
    const cs = getComputedStyle(promise)
    const rr = round?.getBoundingClientRect()
    const dotsShown = document.querySelectorAll('.hero-dots, .hero-dot').length > 0
    return {
      visible: cs.display !== 'none' && cs.visibility !== 'hidden' && pr.width > 0 && pr.height > 0,
      fontSize: parseFloat(cs.fontSize),
      withinHero: pr.top >= hr.top - 1 && pr.bottom <= hr.bottom + 1,
      notOverlap: pr.bottom <= ar.top + 1,
      roundText: round?.innerText.trim() || '',
      roundH: rr ? Math.round(rr.height) : 0,
      dotsHidden: !dotsShown,
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
    }
  })
  check(
    '矮屏手机 390×667 首页卖点可见且不遮挡操作',
    short.visible && short.withinHero && short.notOverlap && short.fontSize >= 12,
    JSON.stringify(short),
  )
  check(
    '矮屏手机 390×667 「换一部」可见、无圆点指示器且无横向溢出',
    short.roundText === '换一部' &&
      short.roundH >= 36 &&
      short.dotsHidden &&
      short.sw <= short.iw + 1,
    JSON.stringify(short),
  )
  await page.screenshot({ path: `${SHOTS}/${TAG}-short-home.png` })
  await context.close()
}

await browser.close()
const failed = results.filter(r => !r.ok)
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS${failed.length ? ` · FAILED ${failed.length}` : ''}`)
process.exit(failed.length ? 1 : 0)
