/**
 * 首页质感与克制动效回归（1.8.17）
 *
 * 参考 elayadesign/ai-design-skills：
 * - Hero 文案按阅读顺序逐项 6px 上浮 + 2px 模糊到清晰，总时长 ≤ 1.2s，不再整块 18px/10px 重位移；
 * - 首页双轨道进入视口才错峰揭示一次，回到顶部再滚回来不重播；
 * - 手机 390px 圆点进度不再压住「换一部」按钮，且无横向溢出；
 * - 等待房间房码就绪后显示一次入场与中心氛围光；
 * - prefers-reduced-motion: reduce 下所有新动效直接落到最终态；
 * - 1.8.26 首页轨道整卡轮播：桌面 6 张/手机 2 张整卡、无右缘裁切。
 * - 1.8.27 对齐影牛翻页：不自动走字，点一次桌面翻 5 张/手机翻 2 张，两端禁用不回卷。
 *
 * 用法：
 *   BASE=https://only-us-lite.pages.dev node scripts/audit/home-motion-audit.mjs
 *   本地 preview（API 走生产）：
 *   BASE=http://127.0.0.1:4173 API_BASE=https://only-us-lite.pages.dev node scripts/audit/home-motion-audit.mjs
 */
import { chromium } from 'playwright-core'
import { mkdirSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const argOf = (k, d) => {
  const i = argv.indexOf(k)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const BASE = (process.env.BASE || argOf('--base', 'https://only-us-lite.pages.dev')).replace(/\/$/, '')
const API_BASE = (process.env.API_BASE || BASE).replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'
const SHOTS = process.env.SHOTS || 'shots/home-motion'
const TAG = process.env.TAG || 'prod'
const OUT = process.env.OUT || argOf('--out', '')
mkdirSync(SHOTS, { recursive: true })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const check = (id, name, ok, detail = '') => {
  results.push({ id, name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${id} · ${name}${detail ? ` · ${detail}` : ''}`)
}
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  return Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('')
}

async function attachApi(page) {
  await page.route(/\/api\//, async route => {
    const incoming = new URL(route.request().url())
    if (API_BASE === BASE) {
      await route.continue().catch(() => {})
      return
    }
    try {
      const response = await route.fetch({ url: `${API_BASE}${incoming.pathname}${incoming.search}` })
      await route.fulfill({ response })
    } catch {
      await route.abort().catch(() => {})
    }
  })
}

async function openHome(context) {
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(String(error?.message ?? error).slice(0, 180)))
  await attachApi(page)
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForSelector('.hero-copy', { timeout: 30000 })
  await page.waitForSelector('.home-rails:not(.home-rails-skeleton) .catalog-card', { timeout: 30000 })
  await page.waitForSelector('.home-rail h3', { timeout: 15000 })
  // CMS 首页先等 TMDB/豆瓣识别完成；第二个轨道无论新旧文案都等它出现再断言，避免拿半加载页面误判。
  await page.waitForSelector('.home-cms-grid', { timeout: 25000 }).catch(() => {})
  await page
    .waitForFunction(
      () => [...document.querySelectorAll('.home-rail h3')].some(el => /高分(精选|推荐)/.test(el.textContent || '')),
      null,
      { timeout: 15000 },
    )
    .catch(() => {})
  return { page, pageErrors }
}

const HERO_STATE = () =>
  (() => {
    const copy = document.querySelector('.hero-copy')
    const wrap = copy ? getComputedStyle(copy) : null
    const children = copy
      ? [...copy.children].map(el => {
          const cs = getComputedStyle(el)
          return {
            cls: el.className,
            name: cs.animationName,
            duration: parseFloat(cs.animationDuration) || 0,
            delay: parseFloat(cs.animationDelay) || 0,
            opacity: parseFloat(cs.opacity),
            filter: cs.filter,
            transform: cs.transform,
          }
        })
      : []
    let keyframes = []
    for (const sheet of document.styleSheets) {
      let rules
      try {
        rules = sheet.cssRules
      } catch {
        continue
      }
      for (const rule of rules) {
        if (rule.type === 7 && rule.name === 'ou-step-in') {
          keyframes = [...rule.cssRules].map(frame => ({
            key: frame.keyText,
            transform: frame.style.transform,
            filter: frame.style.filter,
            opacity: frame.style.opacity,
          }))
        }
      }
    }
    const isSettled = el =>
      el.opacity >= 0.99 &&
      (el.filter === 'none' || el.filter === 'blur(0px)') &&
      (el.transform === 'none' || el.transform === 'matrix(1, 0, 0, 1, 0, 0)')
    return {
      wrapperAnimation: wrap?.animationName ?? '',
      wrapperFilter: wrap?.filter ?? '',
      children,
      keyframes,
      settled: children.length >= 5 && children.every(isSettled),
    }
  })()

const RAIL_STATE = () => {
  const rails = [...document.querySelectorAll('.home-rail')]
  const describe = rail => {
    if (!rail) return null
    const head = rail.querySelector('.rail-head')
    const cards = [...rail.querySelectorAll('.rail-track .catalog-card, .home-cms-grid .catalog-card')]
    const first = cards[0]
    const rect = rail.getBoundingClientRect()
    const cs = el => (el ? getComputedStyle(el) : null)
    const headCs = cs(head)
    const firstCs = cs(first)
    const visible = Math.max(0, Math.min(window.innerHeight, rect.bottom) - Math.max(0, rect.top))
    return {
      revealed: rail.classList.contains('is-revealed'),
      revealClass: rail.classList.contains('rail-reveal'),
      cardCount: cards.length,
      empty: Boolean(rail.querySelector('.home-high-empty')),
      visibleRatio: rect.height > 0 ? visible / rect.height : 0,
      headOpacity: headCs ? parseFloat(headCs.opacity) : null,
      headTransform: headCs?.transform ?? null,
      headDuration: headCs?.transitionDuration ?? '',
      firstOpacity: firstCs ? parseFloat(firstCs.opacity) : null,
      firstTransform: firstCs?.transform ?? null,
      firstDuration: firstCs?.transitionDuration ?? '',
      delays: cards.slice(0, 4).map(card => parseFloat(getComputedStyle(card).transitionDelay) || 0),
      activeTransitions:
        (head ? head.getAnimations().length : 0) + cards.reduce((sum, card) => sum + card.getAnimations().length, 0),
      rect: { top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(rect.height) },
    }
  }
  return { count: rails.length, first: describe(rails[0]), second: describe(rails[1]) }
}

const NAV_STATE = () => {
  const nav = document.querySelector('.shell-wide .nav')
  if (!nav) return null
  const cs = getComputedStyle(nav)
  const r = nav.getBoundingClientRect()
  return {
    cls: nav.className,
    top: cs.top,
    left: Math.round(r.left),
    width: Math.round(r.width),
    height: Math.round(r.height),
    bg: cs.backgroundColor,
    bgImage: cs.backgroundImage,
    radius: cs.borderRadius,
    backdrop: cs.backdropFilter,
    transitionDuration: cs.transitionDuration,
    transitionTimingFunction: cs.transitionTimingFunction,
  }
}

/* 1.8.18 首页设计系统口径（landing-page-design：B1 字号阶梯 / B2 间距 / B3 圆角 / B4 平面背景 / B5 渐变标题 / B7 缓动） */
const DESIGN_STATE = () => {
  const q = s => document.querySelector(s)
  const prop = (s, p) => {
    const el = q(s)
    return el ? getComputedStyle(el)[p] : null
  }
  const fs = s => {
    const v = prop(s, 'fontSize')
    return v == null ? null : parseFloat(v)
  }
  const root = getComputedStyle(document.documentElement)
  const fontSizes = {
    brand: fs('.shell-wide .nav .brand'),
    brandEn: fs('.shell-wide .nav .brand-en'),
    navSettings: fs('.nav-settings'),
    heroKicker: fs('.hero-kicker'),
    heroTitle: fs('.hero-title'),
    heroMeta: fs('.hero-meta'),
    heroOverview: fs('.hero-overview'),
    heroPromise: fs('.hero-promise'),
    heroPlay: fs('.hero-play'),
    heroRound: fs('.hero-round'),
    searchInput: fs('.discover-form input'),
    searchButton: fs('.discover-form button'),
    joinEntry: fs('.join-entry'),
    genreChip: fs('.genre-chip'),
    railHeading: fs('.rail-head h3'),
    railNote: fs('.rail-head p'),
    railCount: fs('.rail-count'),
    railMore: fs('.rail-more'),
    catalogTitle: fs('.catalog-title'),
    catalogSub: fs('.catalog-sub'),
    catalogRating: fs('.catalog-rating'),
  }
  const weights = Object.fromEntries(
    ['.hero-title', '.rail-head h3', '.hero-play', '.hero-round', '.join-entry', '.catalog-rating'].map(s => [
      s,
      Number(prop(s, 'fontWeight')),
    ]),
  )
  const radii = {
    searchField: prop('.search-field', 'borderRadius'),
    searchInput: prop('.discover-form input', 'borderRadius'),
    searchButton: prop('.discover-form button', 'borderRadius'),
    joinEntry: prop('.join-entry', 'borderRadius'),
    cover: prop('.catalog-card .catalog-cover.catalog-open', 'borderRadius'),
  }
  const chip = q('.genre-chip.is-active')
  const chipCs = chip ? getComputedStyle(chip) : null
  const hero = q('.hero')
  const heroAfter = hero ? getComputedStyle(hero, '::after') : null
  const box = el => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      left: Math.round(r.left),
      top: Math.round(r.top),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      width: Math.round(r.width),
      height: Math.round(r.height),
    }
  }
  const heroPlay = q('.hero-play')
  const heroRound = q('.hero-round')
  const heroActions = q('.hero-actions')
  const heroDots = q('.hero-dots')
  const dotsBox = box(heroDots)
  const dotBoxes = heroDots ? [...heroDots.querySelectorAll('.hero-dot')].map(box).filter(Boolean) : []
  // 视觉圆点的真实包围盒：.hero-dots 容器的全宽盒子会横跨左侧按钮，但圆点本身居中，不能拿容器盒子误判压按钮。
  const dotsContent = dotBoxes.length
    ? {
        left: Math.min(...dotBoxes.map(item => item.left)),
        top: Math.min(...dotBoxes.map(item => item.top)),
        right: Math.max(...dotBoxes.map(item => item.right)),
        bottom: Math.max(...dotBoxes.map(item => item.bottom)),
        width: Math.max(...dotBoxes.map(item => item.right)) - Math.min(...dotBoxes.map(item => item.left)),
        height: Math.max(...dotBoxes.map(item => item.bottom)) - Math.min(...dotBoxes.map(item => item.top)),
      }
    : null
  const heroLayout = {
    play: box(heroPlay),
    round: box(heroRound),
    actions: box(heroActions),
    dots: box(heroDots),
    dotsContent,
    roundScrollWidth: heroRound?.scrollWidth ?? 0,
    roundClientWidth: heroRound?.clientWidth ?? 0,
    roundScrollHeight: heroRound?.scrollHeight ?? 0,
    roundClientHeight: heroRound?.clientHeight ?? 0,
    dotsCenter: dotsBox ? (dotsBox.left + dotsBox.right) / 2 : 0,
    dotsContentCenter: dotBoxes.length ? (dotBoxes[0].left + dotBoxes[dotBoxes.length - 1].right) / 2 : 0,
    dotsMaxHeight: dotBoxes.length ? Math.max(...dotBoxes.map(item => item.height)) : 999,
    dotsMaxWidth: dotBoxes.length ? Math.max(...dotBoxes.map(item => item.width)) : 999,
    viewportWidth: window.innerWidth,
  }
  return {
    root: {
      type: ['xs', 'sm', 'base', 'lg', 'xl', '2xl', '3xl', '4xl', '5xl', '6xl'].map(k =>
        root.getPropertyValue(`--text-${k}`).trim(),
      ),
      radii: ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl', 'full'].map(k =>
        root.getPropertyValue(`--r-${k}`).trim(),
      ),
      motion: ['--dur-fast', '--dur-base', '--enter-step'].map(k => {
        const value = root.getPropertyValue(k).trim()
        const n = parseFloat(value)
        return /ms$/.test(value) ? Math.round(n) : Math.round(n * 1000)
      }),
      ease: root.getPropertyValue('--ease-out').trim().replace(/\s+/g, ''),
      colors: {
        bg: root.getPropertyValue('--bg-0').trim(),
        text: root.getPropertyValue('--ink-1').trim(),
      },
    },
    fontSizes,
    weights,
    radii,
    spacing: {
      heroTitleMt: prop('.hero-title', 'marginTop'),
      heroActionsMt: prop('.hero-actions', 'marginTop'),
      heroActionsGap: prop('.hero-actions', 'gap'),
      formGap: prop('.discover-form', 'gap'),
      railTrackGap: prop('.rail-track', 'gap') || prop('.home-cms-grid', 'gap'),
      homeRailsMt: prop('.home-rails', 'marginTop'),
      railBetweenMt: prop('.home-rail + .home-rail', 'marginTop'),
      railBetweenPadTop: prop('.home-rail + .home-rail', 'paddingTop'),
      railFirstPadBottom: prop('.home-rail:first-child', 'paddingBottom'),
    },
    hero: {
      bgImage: prop('.hero', 'backgroundImage'),
      afterDisplay: heroAfter?.display ?? '',
      copyMaxWidth: prop('.hero-copy', 'maxWidth'),
      titleMaxWidth: prop('.hero-title', 'maxWidth'),
      titleBgImage: prop('.hero-title', 'backgroundImage'),
      titleFill: prop('.hero-title', 'webkitTextFillColor'),
      titleTiming: prop('.hero-title', 'animationTimingFunction'),
    },
    chip: { bgImage: chipCs?.backgroundImage ?? '', bgColor: chipCs?.backgroundColor ?? '' },
    heroLayout,
    transitions: Object.fromEntries(
      ['.hero-play', '.hero-round', '.join-entry', '.rail-more', '.genre-chip', '.catalog-card .catalog-cover.catalog-open'].map(
        s => [s, { duration: prop(s, 'transitionDuration'), timing: prop(s, 'transitionTimingFunction') }],
      ),
    ),
  }
}

const WAITING_STATE = () =>
  (() => {
    const waiting = document.querySelector('.room-stage.is-waiting .waiting') || document.querySelector('.waiting')
    const inner = document.querySelector('.waiting-inner')
    const codeEl = document.querySelector('.waiting-code')
    const kicker = document.querySelector('.waiting-kicker')
    const items = inner
      ? [...inner.children]
          .filter(el => /waiting-(kicker|code|steps|sub|actions|hint)/.test(el.className))
          .map(el => {
            const cs = getComputedStyle(el)
            return {
              cls: el.className,
              name: cs.animationName,
              duration: parseFloat(cs.animationDuration) || 0,
              delay: parseFloat(cs.animationDelay) || 0,
              opacity: parseFloat(cs.opacity),
              filter: cs.filter,
              transform: cs.transform,
            }
          })
      : []
    const activeDot = document.querySelector('.waiting-step.is-active i')
    return {
      kicker: (kicker?.textContent ?? '').trim(),
      code: (codeEl?.textContent ?? '').trim(),
      codeVisible: codeEl ? codeEl.getBoundingClientRect().height > 0 : false,
      glow: waiting ? getComputedStyle(waiting, '::before').backgroundImage : 'none',
      items,
      activeDotAnimation: activeDot ? getComputedStyle(activeDot).animationName : '',
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }
  })()

const br = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

const code = randCode()
const hostId = `probe-motion-1817-${'h'.repeat(8)}`
let normalContext = null

try {
  /* ================= A. 首页桌面 1440×700 ================= */
  {
    const context = await br.newContext({ viewport: { width: 1440, height: 700 }, serviceWorkers: 'block' })
    const { page, pageErrors } = await openHome(context)
    await sleep(1300)

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    check('desktop-no-overflow', '桌面首页无横向溢出', overflow <= 1, `${overflow}px`)

    const hero = await page.evaluate(HERO_STATE)
    const cardAnim = hero.children.filter(item => item.name === 'ou-step-in')
    check(
      'hero-wrapper-static',
      'Hero 外层不再整块做位移动画',
      hero.wrapperAnimation === 'none' && hero.wrapperFilter === 'none',
      `animation=${hero.wrapperAnimation} filter=${hero.wrapperFilter}`,
    )
    check(
      'hero-stagger-config',
      'Hero 子元素逐项入场且延迟按阅读顺序递增',
      cardAnim.length >= 5 &&
        cardAnim.every((item, index) => index === 0 || item.delay > cardAnim[index - 1].delay) &&
        cardAnim.every(item => item.duration > 0.149 && item.duration <= 0.301),
      cardAnim.map(item => `${item.cls}:${item.delay}s`).join(' → '),
    )
    const fromFrame = hero.keyframes.find(frame => frame.key === '0%' || frame.key === 'from') || {}
    check(
      'hero-keyframe-soft',
      'Hero 入场关键帧为 6px 上浮 + 2px 模糊（不再 18px/10px 重位移）',
      /6px/.test(fromFrame.transform || '') && /blur\(2px\)/.test(fromFrame.filter || ''),
      JSON.stringify(fromFrame),
    )
    const totalMs = Math.max(...cardAnim.map(item => (item.delay + item.duration) * 1000), 0)
    check('hero-total-duration', 'Hero 整组入场在 1.2 秒内完成', totalMs > 0 && totalMs <= 1200, `${Math.round(totalMs)}ms`)
    check('hero-settled', 'Hero 入场结束后全部子元素落在最终态', hero.settled, `children=${hero.children.length}`)

    const wrap = await page.evaluate(() => {
      const read = sel => {
        const el = document.querySelector(sel)
        if (!el) return ''
        const cs = getComputedStyle(el)
        return cs.textWrap || cs.getPropertyValue('text-wrap') || ''
      }
      return { title: read('.hero-title'), overview: read('.hero-overview'), rail: read('.rail-head h3') }
    })
    check(
      'typography-wrap',
      '标题/正文启用平衡换行，避免孤词与尾行孤字',
      wrap.title === 'balance' && wrap.rail === 'balance' && (wrap.overview === '' || wrap.overview === 'pretty'),
      JSON.stringify(wrap),
    )

    /* ---- 1.8.18 首页设计系统：字号阶梯 / 间距 / 圆角 / 平面背景 / 渐变标题 / 缓动 / 顶栏胶囊 ---- */
    const navTop = await page.evaluate(NAV_STATE)
    const design = await page.evaluate(DESIGN_STATE)
    const allowedScale = [12, 14, 16, 18, 20, 24, 30, 36, 48, 60]
    const toPx = value => {
      const n = parseFloat(value)
      return /rem$/.test(value) ? Math.round(n * 16) : Math.round(n)
    }
    const hasRatingCard = (await page.locator('.catalog-rating').count()) > 0
    const presentFontSizes = Object.entries(design.fontSizes).filter(([, v]) => v != null)
    const badSizes = presentFontSizes.filter(([, v]) => !allowedScale.includes(v))
    check(
      'type-scale-tailwind',
      `${presentFontSizes.length} 个首页字号全部落在 12/14/16/18/20/24/30/36/48/60 阶梯`,
      presentFontSizes.length >= (hasRatingCard ? 20 : 19) && badSizes.length === 0 && (hasRatingCard ? design.fontSizes.catalogRating != null : design.fontSizes.catalogRating == null),
      badSizes.length ? JSON.stringify(badSizes) : JSON.stringify(Object.fromEntries(presentFontSizes)),
    )
    const presentWeights = Object.entries(design.weights).filter(([, w]) => typeof w === 'number' && w > 0)
    check(
      'type-weights-cap',
      '首页标题/按钮/评分字重不超过 700（无 800/900 重字重）',
      presentWeights.length >= (hasRatingCard ? 6 : 5) && presentWeights.every(([, w]) => w >= 400 && w <= 700),
      JSON.stringify(design.weights),
    )
    check(
      'type-tokens',
      '根 token 定义完整 10 级字号、8 级圆角（4/8/12/16/24）与 3 档动效时长（150/220ms + 60ms 步进）',
      JSON.stringify(design.root.type.map(toPx)) === JSON.stringify(allowedScale) &&
        JSON.stringify(design.root.radii.map(parseFloat)) === JSON.stringify([4, 4, 8, 8, 12, 16, 24, 9999]) &&
        JSON.stringify(design.root.motion) === JSON.stringify([150, 220, 60]),
      JSON.stringify({ type: design.root.type, radii: design.root.radii, motion: design.root.motion }),
    )
    const sp = design.spacing
    check(
      'spacing-rhythm',
      '首页间距落到 4/8/12/16/24/32 网格（标题 8、按钮组 16/12、搜索 4、轨道 16、深灰瓷砖 48 内边距）',
      sp.heroTitleMt === '8px' &&
        sp.heroActionsMt === '16px' &&
        sp.heroActionsGap === '12px' &&
        sp.formGap === '4px' &&
        sp.railTrackGap === '16px' &&
        sp.homeRailsMt === '24px' &&
        sp.railBetweenMt === '0px' &&
        sp.railFirstPadBottom === '48px' &&
        sp.railBetweenPadTop === '48px',
      JSON.stringify(sp),
    )
    const rd = design.radii
    check(
      'radius-system',
      '搜索控件与进房入口统一胶囊，影片封面全站 12px 圆角（唯一圆角刻度 4/8/12/16/24）',
      [rd.searchField, rd.searchInput, rd.searchButton, rd.joinEntry].every(v => v === '9999px') && rd.cover === '12px',
      JSON.stringify(rd),
    )
    const hd = design.hero
    check(
      'hero-title-solid',
      'Hero 标题与副文案限宽 680px，标题纯白无渐变（Apple Gallery）',
      hd.copyMaxWidth === '680px' &&
        hd.titleMaxWidth === '680px' &&
        hd.titleBgImage === 'none' &&
        hd.titleFill === 'rgb(255, 255, 255)',
      JSON.stringify({ copy: hd.copyMaxWidth, title: hd.titleMaxWidth, bg: hd.titleBgImage, fill: hd.titleFill }),
    )
    const hl = design.heroLayout
    const heroHit = (a, b) => Boolean(a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
    const parseColor = value => {
      const raw = String(value || '').trim()
      const hex = raw.match(/^#([0-9a-f]{6})$/i)
      if (hex) return [0, 2, 4].map(index => parseInt(hex[1].slice(index, index + 2), 16))
      const rgb = raw.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/)
      return rgb ? rgb.slice(1, 4).map(Number) : null
    }
    const colorNear = (a, b, tolerance = 2) => {
      const left = parseColor(a)
      const right = parseColor(b)
      return Boolean(left && right && left.every((value, index) => Math.abs(value - right[index]) <= tolerance))
    }
    check(
      'hero-actions-fit',
      '桌面「换一部」文字与箭头完整落在胶囊内，与主按钮同高，圆点不压按钮（2px 几何容差）',
      Boolean(
        hl &&
          hl.play &&
          hl.round &&
          hl.actions &&
          hl.dotsContent &&
          hl.roundScrollWidth <= hl.roundClientWidth + 2 &&
          hl.roundScrollHeight <= hl.roundClientHeight + 2 &&
          hl.round.width >= 90 &&
          Math.abs(hl.round.height - hl.play.height) <= 2 &&
          hl.round.left >= 0 &&
          hl.round.right <= hl.viewportWidth + 1 &&
          !heroHit(hl.dotsContent, hl.play) &&
          !heroHit(hl.dotsContent, hl.round) &&
          Math.abs(hl.dotsContentCenter - hl.dotsCenter) <= 2 &&
          hl.dotsMaxHeight <= 12 &&
          hl.dotsMaxWidth <= 12
      ),
      JSON.stringify(hl),
    )
    check(
      'home-surfaces-flat',
      '首页 Hero 去装饰径向渐变/紫光，激活 chip 为深色平面',
      hd.bgImage === 'none' &&
        hd.afterDisplay === 'none' &&
        design.chip.bgImage === 'none' &&
        design.chip.bgColor === 'rgb(24, 24, 27)',
      JSON.stringify({ heroBg: hd.bgImage, heroAfter: hd.afterDisplay, chip: design.chip }),
    )
    const norm = s => (s || '').replace(/\s+/g, '')
    const easeOk = design.root.ease.replace(/0\./g, '.') === 'cubic-bezier(.22,1,.36,1)'
    const tr = design.transitions
    const durInRange = value =>
      String(value || '')
        .split(',')
        .map(part => parseFloat(part))
        .every(n => Number.isFinite(n) && n > 0 && n <= 0.301)
    check(
      'motion-easing-budget',
      '缓动统一 cubic-bezier(.22,1,.36,1)，交互与状态动效统一 150–300ms',
      easeOk &&
        /cubic-bezier\(0\.22,1,0\.36,1\)/.test(norm(hd.titleTiming)) &&
        durInRange(tr['.hero-play']?.duration) &&
        norm(tr['.hero-play']?.timing).includes('cubic-bezier(0.22,1,0.36,1)') &&
        durInRange(tr['.join-entry']?.duration) &&
        durInRange(tr['.catalog-card .catalog-cover.catalog-open']?.duration),
      JSON.stringify({ ease: design.root.ease, titleTiming: hd.titleTiming, play: tr['.hero-play'], join: tr['.join-entry'], cover: tr['.catalog-card .catalog-cover.catalog-open'] }),
    )
    check(
      'nav-top-bar',
      '滚动前顶栏为 44px 全幅通栏（对齐 1160 内容栏，背景统一跟随 --bg-0 设计 token，±2 容差）',
      Boolean(
        navTop &&
          !/is-solid/.test(navTop.cls) &&
          Math.abs(parseFloat(navTop.top)) <= 1 &&
          navTop.left === 0 &&
          Math.abs(navTop.width - 1440) <= 1 &&
          Math.abs(navTop.height - 44) <= 1 &&
          colorNear(navTop.bg, design.root.colors.bg, 2) &&
          navTop.bgImage === 'none' &&
          parseFloat(navTop.radius) <= 4,
      ),
      JSON.stringify({ ...navTop, tokenBg: design.root.colors.bg }),
    )
    await page.locator('.hero-play').focus()
    const focusState = await page.evaluate(() => {
      const el = document.activeElement
      const cs = el ? getComputedStyle(el) : null
      return {
        cls: el?.className ?? '',
        focusVisible: Boolean(el?.matches?.(':focus-visible')),
        outlineWidth: cs?.outlineWidth ?? '',
        outlineStyle: cs?.outlineStyle ?? '',
        outlineOffset: cs?.outlineOffset ?? '',
      }
    })
    await page.evaluate(() => document.activeElement?.blur())
    check(
      'focus-ring',
      '键盘聚焦控件显示 2px 可见焦点环，不靠鼠标悬停',
      focusState.focusVisible &&
        focusState.outlineWidth === '2px' &&
        focusState.outlineStyle === 'solid' &&
        focusState.outlineOffset === '2px',
      JSON.stringify(focusState),
    )

    const rails = await page.evaluate(RAIL_STATE)
    check(
      'rail-reveal-32px-280ms',
      '屏外轨道揭示采用 32px 上移 + 280ms 过渡（30% 视口阈值，位于 150–300ms 统一刻度）',
      Boolean(
        rails.second?.headTransform?.includes('32)') &&
          rails.second?.headDuration &&
          durInRange(rails.second.headDuration) &&
          (!(rails.second?.cardCount > 0) ||
            (rails.second?.firstTransform?.includes('32)') && rails.second?.firstDuration && durInRange(rails.second.firstDuration))),
      ),
      JSON.stringify({
        headTransform: rails.second?.headTransform,
        headDuration: rails.second?.headDuration,
        firstTransform: rails.second?.firstTransform,
        firstDuration: rails.second?.firstDuration,
      }),
    )
    const firstVisibleEnough = Boolean(rails.first && rails.first.visibleRatio >= 0.3)
    check(
      'first-rail-revealed',
      firstVisibleEnough
        ? '首屏「正在热播」轨道已露出 ≥30% 并揭示'
        : '首屏「正在热播」未露出 30% 时保持待揭示（滚入后再揭示）',
      firstVisibleEnough
        ? Boolean(
            rails.first?.revealClass &&
              rails.first.revealed &&
              rails.first.headOpacity === 1 &&
              rails.first.firstOpacity === 1,
          )
        : Boolean(
            rails.first?.revealClass &&
              !rails.first.revealed &&
              rails.first.headOpacity === 0 &&
              rails.first.firstOpacity === 0,
          ),
      JSON.stringify({ ...rails.first, firstVisibleEnough }),
    )
    check(
      'rail-card-stagger',
      '轨道海报按 --i 错峰过渡（延迟递增）',
      Boolean(rails.first && rails.first.delays.length >= 3 && rails.first.delays.every((d, i, arr) => i === 0 || d > arr[i - 1])),
      JSON.stringify(rails.first?.delays),
    )
    check(
      'second-rail-pending',
      '屏外「高分精选」在进入视口前保持待揭示（不提前播完）',
      Boolean(
        rails.second?.revealClass &&
          !rails.second.revealed &&
          rails.second.rect.top > 700 &&
          rails.second.headOpacity === 0 &&
          (!(rails.second.cardCount > 0) || rails.second.firstOpacity === 0),
      ),
      JSON.stringify(rails.second),
    )

    await page.evaluate(() => document.querySelectorAll('.home-rail')[1]?.scrollIntoView({ block: 'center' }))
    await sleep(1300)
    const afterScroll = await page.evaluate(RAIL_STATE)
    const navScrolled = await page.evaluate(NAV_STATE)
    check(
      'nav-scroll-bar',
      '滚动后顶栏维持 44px 全幅通栏（不收缩、不跳位，背景跟随 --bg-0 设计 token，±2 容差）',
      Boolean(
        navScrolled &&
          /is-solid/.test(navScrolled.cls) &&
          Math.abs(parseFloat(navScrolled.top)) <= 1 &&
          navScrolled.left === 0 &&
          Math.abs(navScrolled.width - 1440) <= 1 &&
          Math.abs(navScrolled.height - 44) <= 1 &&
          parseFloat(navScrolled.radius) <= 4 &&
          colorNear(navScrolled.bg, design.root.colors.bg, 2) &&
          navScrolled.transitionDuration.includes('0.22s'),
      ),
      JSON.stringify({ ...navScrolled, tokenBg: design.root.colors.bg }),
    )
    check(
      'second-rail-reveal-scroll',
      '滚到「高分精选」后揭示为最终态',
      Boolean(
        afterScroll.second?.revealed &&
          afterScroll.second.headOpacity === 1 &&
          (!(afterScroll.second.cardCount > 0) ||
            (afterScroll.second.firstOpacity === 1 && afterScroll.second.firstTransform === 'none')),
      ),
      JSON.stringify(afterScroll.second),
    )
    await page.screenshot({ path: `${SHOTS}/${TAG}-desktop-rails.png` })

    await page.evaluate(() => window.scrollTo(0, 0))
    await sleep(250)
    await page.evaluate(() => document.querySelectorAll('.home-rail')[1]?.scrollIntoView({ block: 'center' }))
    await sleep(300)
    const replays = await page.evaluate(RAIL_STATE)
    check(
      'reveal-once-no-replay',
      '回到顶部再滚回来不重播轨道揭示动画',
      Boolean(
        replays.second?.revealed &&
          replays.second.headOpacity === 1 &&
          (!(replays.second.cardCount > 0) || replays.second.firstOpacity === 1) &&
          replays.second.activeTransitions === 0,
      ),
      JSON.stringify({
        revealed: replays.second?.revealed,
        activeTransitions: replays.second?.activeTransitions,
      }),
    )
    // 1.8.19：桌面进房整行替换搜索，641-1440 均不得出现搜索按钮被房码输入叠压
    const joinFailures = []
    for (const width of [1440, 1280, 1024, 900, 720, 641]) {
      await page.setViewportSize({ width, height: 700 })
      await page.evaluate(() => window.scrollTo(0, 0))
      await sleep(120)
      await page.evaluate(() => document.querySelector('.join-entry')?.click())
      await sleep(160)
      const geo = await page.evaluate(() => {
        const box = el => {
          const r = el?.getBoundingClientRect()
          return r ? { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom } : null
        }
        const visible = el => {
          if (!el) return false
          const cs = getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0
        }
        const overlap = (a, b) => Boolean(a && b && !(a.right <= b.x + 1 || b.right <= a.x + 1 || a.bottom <= b.y + 1 || b.bottom <= a.y + 1))
        const search = document.querySelector('.discover-form')
        const join = document.querySelector('.join-form')
        const input = join?.querySelector('input')
        const submit = join?.querySelector('.join-submit')
        const cancel = join?.querySelector('.join-cancel')
        const toolbar = document.querySelector('.discover-toolbar')
        const g = { searchVisible: visible(search), join: box(join), input: box(input), submit: box(submit), cancel: box(cancel), toolbar: box(toolbar) }
        g.ok =
          !g.searchVisible &&
          g.join && g.input && g.submit && g.cancel && g.toolbar &&
          g.input.w > 120 &&
          !overlap(g.input, g.submit) &&
          !overlap(g.input, g.cancel) &&
          !overlap(g.submit, g.cancel) &&
          g.join.x >= g.toolbar.x - 1 &&
          g.join.right <= g.toolbar.right + 1 &&
          g.input.right <= g.toolbar.right + 1 &&
          g.submit.right <= g.toolbar.right + 1 &&
          g.cancel.right <= g.toolbar.right + 1
        return g
      })
      if (!geo.ok) joinFailures.push({ width, ...geo })
      await page.evaluate(() => document.querySelector('.join-cancel')?.click())
      await sleep(100)
    }
    await page.setViewportSize({ width: 1440, height: 700 })
    await page.evaluate(() => window.scrollTo(0, 0))
    await sleep(160)
    check(
      'desktop-join-no-overlap',
      '桌面 641-1440 打开进房时隐藏搜索、房码输入与按钮不叠压且不越界',
      joinFailures.length === 0,
      joinFailures.length ? JSON.stringify(joinFailures.slice(0, 2)) : '1440/1280/1024/900/720/641 clean',
    )

    check('desktop-no-js-errors', '桌面首页无页面 JS 报错', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | ') || 'clean')
    await page.screenshot({ path: `${SHOTS}/${TAG}-desktop-hero.png` })
    await context.close()
  }

  /* ================= B. 首页手机 390×844 ================= */
  {
    const context = await br.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
    })
    const { page, pageErrors } = await openHome(context)
    await sleep(1300)

    const mobile = await page.evaluate(() => {
      const rect = el => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
      }
      const intersects = (a, b, gap = 0) =>
        Boolean(a && b && a.left < b.right + gap && a.right + gap > b.left && a.top < b.bottom + gap && a.bottom + gap > b.top)
      const dots = document.querySelector('.hero-dots')
      const dotsCs = dots ? getComputedStyle(dots) : null
      const dotsBox = rect(dots)
      const dotBoxes = dots ? [...dots.querySelectorAll('.hero-dot')].map(el => rect(el)) : []
      const dotsContentCenter = dotBoxes.length ? (dotBoxes[0].left + dotBoxes[dotBoxes.length - 1].right) / 2 : 0
      const dotsCenter = dotsBox ? (dotsBox.left + dotsBox.right) / 2 : 0
      const dotsMaxHeight = dotBoxes.length ? Math.max(...dotBoxes.map(item => item.height)) : 999
      const round = document.querySelector('.hero-round')
      const roundOverflow = round
        ? round.scrollWidth > round.clientWidth + 1 || round.scrollHeight > round.clientHeight + 1
        : true
      const actions = document.querySelector('.hero-actions')
      const title = document.querySelector('.hero-title')
      const kicker = document.querySelector('.hero-kicker')
      const copy = document.querySelector('.hero-copy')
      const heroKids = copy ? [...copy.children].map(el => getComputedStyle(el)) : []
      const rails = [...document.querySelectorAll('.home-rail')].map(rail => ({
        cls: rail.className,
        revealed: rail.classList.contains('is-revealed'),
        headOpacity: parseFloat(getComputedStyle(rail.querySelector('.rail-head')).opacity),
        firstOpacity: parseFloat(getComputedStyle(rail.querySelector('.rail-track .catalog-card, .home-cms-grid .catalog-card')).opacity),
        top: Math.round(rail.getBoundingClientRect().top),
      }))
      const typeOf = sel => {
        const el = document.querySelector(sel)
        return el ? parseFloat(getComputedStyle(el).fontSize) : null
      }
      const heightOf = sel => {
        const el = [...document.querySelectorAll(sel)].find(node => node.getBoundingClientRect().height > 0)
        return el ? Math.round(el.getBoundingClientRect().height) : null
      }
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        typeSizes: {
          heroTitle: typeOf('.hero-title'),
          heroPromise: typeOf('.hero-promise'),
          heroPlay: typeOf('.hero-play'),
          heroRound: typeOf('.hero-round'),
          searchInput: typeOf('.discover-form input'),
          searchButton: typeOf('.discover-form button'),
          joinEntry: typeOf('.join-entry'),
          genreChip: typeOf('.genre-chip'),
          railHeading: typeOf('.rail-head h3'),
          catalogTitle: typeOf('.catalog-title'),
          catalogSub: typeOf('.catalog-sub'),
          catalogRating: typeOf('.catalog-rating'),
        },
        controls: {
          heroPlay: heightOf('.hero-play'),
          heroRound: heightOf('.hero-round'),
          searchInput: heightOf('.discover-form input'),
          searchButton: heightOf('.discover-form button'),
          joinEntry: heightOf('.join-entry'),
          genreChip: heightOf('.genre-chip'),
        },
        dots: rect(dots),
        dotsCentered: dotsBox ? Math.abs(dotsContentCenter - dotsCenter) <= 2 : false,
        dotsMaxHeight,
        dotsDisplay: dotsCs?.display ?? 'none',
        dotsRect: dots ? { top: parseFloat(dotsCs.top), bottom: parseFloat(dotsCs.bottom), right: parseFloat(dotsCs.right) } : null,
        round: rect(round),
        roundOverflow,
        actions: rect(actions),
        title: rect(title),
        kicker: rect(kicker),
        dotsOverRound: intersects(rect(dots), rect(round), 2),
        dotsOverActions: intersects(rect(dots), rect(actions), 2),
        dotsOverTitle: intersects(rect(dots), rect(title), 2),
        dotsOverKicker: intersects(rect(dots), rect(kicker), 2),
        dotsInViewport: Boolean(
          dots && rect(dots).width > 0 && rect(dots).left >= 0 && rect(dots).right <= window.innerWidth && rect(dots).top >= 0,
        ),
        heroSettled:
          heroKids.length >= 5 &&
          heroKids.every(cs => parseFloat(cs.opacity) >= 0.99 && (cs.filter === 'none' || cs.filter === 'blur(0px)')),
        rails,
      }
    })
    check('mobile-no-overflow', '手机 390px 首页无横向溢出', mobile.overflow <= 1, `${mobile.overflow}px`)
    check(
      'mobile-hero-settled',
      '手机 Hero 入场结束全部子元素可见',
      mobile.heroSettled && mobile.actions.width > 0 && mobile.actions.height > 0,
      `heroSettled=${mobile.heroSettled}`,
    )
    await page.locator('.home-rail').first().scrollIntoViewIfNeeded()
    await sleep(900)
    const firstRailMobile = await page.evaluate(() => {
      const rail = document.querySelectorAll('.home-rail')[0]
      return rail
        ? {
            revealed: rail.classList.contains('is-revealed'),
            headOpacity: parseFloat(getComputedStyle(rail.querySelector('.rail-head')).opacity),
            firstOpacity: parseFloat(getComputedStyle(rail.querySelector('.rail-track .catalog-card, .home-cms-grid .catalog-card')).opacity),
          }
        : null
    })
    check(
      'mobile-first-rail-revealed',
      '手机滚到首条轨道后揭示为最终态',
      Boolean(firstRailMobile?.revealed && firstRailMobile.headOpacity === 1 && firstRailMobile.firstOpacity === 1),
      JSON.stringify(firstRailMobile),
    )
    check(
      'mobile-dots-clear',
      '手机圆点进度不压「换一部」/标题/提示，且完整留在视口内',
      Boolean(
        mobile.dotsDisplay !== 'none' &&
          mobile.dots &&
          mobile.dots.width > 0 &&
          mobile.dotsInViewport &&
          !mobile.dotsOverRound &&
          !mobile.dotsOverActions &&
          !mobile.dotsOverTitle &&
          !mobile.dotsOverKicker,
      ),
      JSON.stringify({
        display: mobile.dotsDisplay,
        inViewport: mobile.dotsInViewport,
        overlap: {
          round: mobile.dotsOverRound,
          actions: mobile.dotsOverActions,
          title: mobile.dotsOverTitle,
          kicker: mobile.dotsOverKicker,
        },
        dots: mobile.dots,
        round: mobile.round,
      }),
    )
    const allowedScaleMobile = [12, 14, 16, 20, 24, 30, 36, 60]
    const mobileHasRating = (await page.locator('.catalog-rating').count()) > 0
    const badMobileSizes = Object.entries(mobile.typeSizes).filter(([, v]) => v != null && v > 0 && !allowedScaleMobile.includes(v))
    check(
      'mobile-type-scale',
      '手机首页字号落在阶梯内（标题 36、轨道标题 20、正文 14、说明 12）',
      badMobileSizes.length === 0 &&
        mobile.typeSizes.heroTitle === 36 &&
        mobile.typeSizes.railHeading === 20 &&
        (mobileHasRating ? mobile.typeSizes.catalogRating > 0 : mobile.typeSizes.catalogRating == null),
      badMobileSizes.length ? JSON.stringify(badMobileSizes) : JSON.stringify({ ...mobile.typeSizes, mobileHasRating }),
    )
    check(
      'mobile-touch-44',
      '手机高频控件（播放/换一部/搜索/进房/类型）触控高度均 ≥44px',
      Object.values(mobile.controls).every(v => v != null && v >= 44),
      JSON.stringify(mobile.controls),
    )
    check(
      'mobile-hero-actions-fit',
      '手机「换一部」文字与箭头完整落在胶囊内，且与主按钮同高',
      Boolean(
        mobile.round &&
          mobile.round.width >= 72 &&
          !mobile.roundOverflow &&
          mobile.controls.heroPlay === mobile.controls.heroRound &&
          mobile.dotsCentered &&
          mobile.dotsMaxHeight <= 12,
      ),
      JSON.stringify({
        round: mobile.round,
        overflow: mobile.roundOverflow,
        controls: mobile.controls,
        dotsCentered: mobile.dotsCentered,
        dotsMaxHeight: mobile.dotsMaxHeight,
      }),
    )

    await page.evaluate(() => document.querySelectorAll('.home-rail')[1]?.scrollIntoView({ block: 'center' }))
    await sleep(1300)
    const afterScroll = await page.evaluate(() =>
      [...document.querySelectorAll('.home-rail')].map(rail => ({
        cls: rail.className,
        revealed: rail.classList.contains('is-revealed'),
        empty: Boolean(rail.querySelector('.home-high-empty')),
        headOpacity: parseFloat(getComputedStyle(rail.querySelector('.rail-head')).opacity),
        firstOpacity: (() => {
          const card = rail.querySelector('.rail-track .catalog-card, .home-cms-grid .catalog-card')
          return card ? parseFloat(getComputedStyle(card).opacity) : null
        })(),
      })),
    )
    check(
      'mobile-second-rail-reveal',
      '手机滚到「高分推荐」后揭示为最终态',
      afterScroll.length >= 2 &&
        Boolean(afterScroll[1]?.revealed && afterScroll[1].headOpacity === 1 && (afterScroll[1].empty || afterScroll[1].firstOpacity === 1)),
      JSON.stringify(afterScroll),
    )
    await page.screenshot({ path: `${SHOTS}/${TAG}-mobile-top.png` })
    check('mobile-no-js-errors', '手机首页无页面 JS 报错', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | ') || 'clean')
    await context.close()
  }

  /* ================= C. 等待房间（正常动效） ================= */
  {
    normalContext = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    await normalContext.addInitScript(
      ({ code, hostId }) => {
        try {
          sessionStorage.setItem('onlyus.lite.clientId', hostId)
          sessionStorage.setItem(`only-us-host-${code}`, '1')
        } catch {
          /* 首屏再设一次 */
        }
      },
      { code, hostId },
    )
    const page = await normalContext.newPage()
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(String(error?.message ?? error).slice(0, 160)))
    await attachApi(page)
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 })
    const created = await page.evaluate(
      async ({ code, hostId }) => {
        const res = await fetch(`/api/room/${code}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId: hostId, create: true, presence: { ready: false, buffering: false } }),
        })
        return { status: res.status, body: await res.text() }
      },
      { code, hostId },
    )
    if (created.status !== 200) throw new Error(`建房失败 ${created.status}: ${created.body.slice(0, 160)}`)
    await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page
      .waitForFunction(
        expected => {
          const el = document.querySelector('.waiting-code')
          return Boolean(el && (el.textContent || '').trim() === expected)
        },
        code,
        { timeout: 20000 },
      )
      .catch(() => {})
    await sleep(900)
    const waiting = await page.evaluate(WAITING_STATE)
    const items = waiting.items.filter(item => item.name === 'ou-hero-copy-in')
    check(
      'waiting-code-ready',
      '等待房间房码就绪并显示真实 6 位房码（非占位）',
      waiting.code === code && waiting.codeVisible && !waiting.kicker.includes('核验'),
      `kicker="${waiting.kicker}" code="${waiting.code}"`,
    )
    check(
      'waiting-entrance-stagger',
      '等待房间元素按顺序入场，延迟递增且总时长 ≤ 800ms',
      items.length >= 4 &&
        items.every((item, index) => index === 0 || item.delay > items[index - 1].delay) &&
        Math.max(...items.map(item => (item.delay + item.duration) * 1000)) <= 800,
      items.map(item => `${item.cls.replace('waiting-', '')}:${item.delay}s`).join(' → '),
    )
    check(
      'waiting-settled',
      '等待房间入场结束后文案与操作全部可见',
      items.length >= 4 &&
        items.every(
          item =>
            item.opacity >= 0.99 &&
            (item.filter === 'none' || item.filter === 'blur(0px)') &&
            (item.transform === 'none' || item.transform === 'matrix(1, 0, 0, 1, 0, 0)'),
        ),
      `items=${items.length}`,
    )
    check(
      'waiting-glow',
      '等待房间保留克制的中心氛围光',
      /radial-gradient/.test(waiting.glow),
      waiting.glow.slice(0, 90),
    )
    await page.screenshot({ path: `${SHOTS}/${TAG}-waiting-desktop.png` })
    check('waiting-no-js-errors', '等待房间无页面 JS 报错', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | ') || 'clean')
    await normalContext.close()
    normalContext = null
  }

  /* ================= D. prefers-reduced-motion: reduce ================= */
  {
    const context = await br.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    })
    await context.addInitScript(
      ({ code, hostId }) => {
        try {
          sessionStorage.setItem('onlyus.lite.clientId', hostId)
          sessionStorage.setItem(`only-us-host-${code}`, '1')
        } catch {
          /* 首屏再设一次 */
        }
      },
      { code, hostId },
    )
    const page = await context.newPage()
    await attachApi(page)
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForSelector('.home-rails:not(.home-rails-skeleton) .catalog-card', { timeout: 30000 })
    // 等 CMS 识别与高分轨落盘后再断言，避免只拿到半加载的首个轨道。
    await page
      .waitForFunction(
        () => {
          const rails = [...document.querySelectorAll('.home-rail')]
          return rails.length >= 2 && rails.some(rail => /高分(精选|推荐)/.test(rail.querySelector('h3')?.textContent || ''))
        },
        null,
        { timeout: 25000 },
      )
      .catch(() => {})
    await sleep(350)
    const reducedHome = await page.evaluate(() => {
      const copy = document.querySelector('.hero-copy')
      const heroChildren = copy ? [...copy.children].map(el => getComputedStyle(el)) : []
      const rails = [...document.querySelectorAll('.home-rail')].map(rail => {
        const head = rail.querySelector('.rail-head')
        const card = rail.querySelector('.rail-track .catalog-card, .home-cms-grid .catalog-card')
        const hcs = head ? getComputedStyle(head) : null
        const ccs = card ? getComputedStyle(card) : null
        return {
          revealed: rail.classList.contains('is-revealed'),
          empty: Boolean(rail.querySelector('.home-high-empty')),
          headOpacity: hcs ? parseFloat(hcs.opacity) : null,
          headTransition: hcs?.transitionDuration ?? '',
          cardOpacity: ccs ? parseFloat(ccs.opacity) : null,
          cardAnimation: ccs ? ccs.animationName : '',
        }
      })
      return {
        hero: heroChildren.map(cs => ({
          name: cs.animationName,
          opacity: parseFloat(cs.opacity),
          filter: cs.filter,
          transform: cs.transform,
        })),
        rails,
        motion: Object.fromEntries(
          ['.hero-play', '.genre-chip', '.join-entry', '.rail-more', '.shell-wide .nav'].map(sel => {
            const el = document.querySelector(sel)
            const cs = el ? getComputedStyle(el) : null
            return [sel, cs ? { duration: cs.transitionDuration, timing: cs.transitionTimingFunction } : null]
          }),
        ),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }
    })
    check(
      'reduced-hero-static',
      '减少动态效果时 Hero 子元素不动画、直接显示最终态',
      reducedHome.hero.length >= 5 &&
        reducedHome.hero.every(
          cs =>
            cs.name === 'none' &&
            cs.opacity >= 0.99 &&
            (cs.filter === 'none' || cs.filter === 'blur(0px)') &&
            (cs.transform === 'none' || cs.transform === 'matrix(1, 0, 0, 1, 0, 0)'),
        ),
      JSON.stringify(reducedHome.hero.slice(0, 2)),
    )
    check(
      'reduced-rails-visible',
      '减少动态效果时两个轨道无需滚动即直接可见',
      reducedHome.rails.length >= 2 &&
        reducedHome.rails.every(
          rail =>
            rail.revealed &&
            rail.headOpacity === 1 &&
            (rail.empty || (rail.cardOpacity === 1 && rail.cardAnimation === 'none')),
        ),
      JSON.stringify(reducedHome.rails),
    )
    const reducedTargets = ['.hero-play', '.genre-chip', '.join-entry', '.rail-more', '.shell-wide .nav']
    const reducedTransitions = Object.fromEntries(reducedTargets.map(sel => [sel, reducedHome.motion[sel]?.duration ?? '']))
    check(
      'reduced-transitions-off',
      '减少动态效果时 1.8.18 交互控件的悬停/位移动画全部关闭（过渡 ≤ 0.001s）',
      reducedTargets.every(sel => {
        const duration = reducedHome.motion[sel]?.duration ?? ''
        return duration && duration.split(',').every(part => parseFloat(part) <= 0.001)
      }),
      JSON.stringify(reducedTransitions),
    )

    await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page
      .waitForFunction(
        expected => (document.querySelector('.waiting-code')?.textContent ?? '').trim() === expected,
        code,
        { timeout: 15000 },
      )
      .catch(() => {})
    await sleep(300)
    const reducedWaiting = await page.evaluate(WAITING_STATE)
    check(
      'reduced-waiting-static',
      '减少动态效果时等待房间无入场动画/脉冲，仍显示氛围光与最终文案',
      reducedWaiting.code === code &&
        reducedWaiting.items.length >= 4 &&
        reducedWaiting.items.every(item => item.name === 'none' && item.opacity >= 0.99) &&
        reducedWaiting.activeDotAnimation === 'none' &&
        /radial-gradient/.test(reducedWaiting.glow),
      JSON.stringify({
        code: reducedWaiting.code,
        names: reducedWaiting.items.map(item => item.name),
        activeDot: reducedWaiting.activeDotAnimation,
        glow: /radial-gradient/.test(reducedWaiting.glow),
      }),
    )

    await page
      .evaluate(
        async ({ code, hostId }) => {
          await fetch(`/api/room/${code}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ clientId: hostId, dissolve: true }),
          }).catch(() => {})
        },
        { code, hostId },
      )
      .catch(() => {})
    await context.close()
  }

  /* ================= E. 1.8.19 轮播：手动切换后继续自动播 ================= */
  {
    const carouselState = page => page.evaluate(() => {
      const hero = document.querySelector('.hero')
      const dots = [...document.querySelectorAll('.hero-dot')]
      return {
        title: (document.querySelector('.hero-title')?.textContent || '').trim(),
        active: dots.findIndex(dot => dot.classList.contains('is-active')),
        paused: Boolean(hero?.classList.contains('is-paused')),
        progress: Boolean(document.querySelector('.hero-dot.is-active.is-progress .hero-dot-fill')),
      }
    })

    // Hero 切换要等目标海报/剧照预加载完才提交（弱网最长 2.2s 兜底）；固定 220ms 会偶发读到旧帧。
    // 只等待行为发生，不降低断言：仍要求切换后 active 变化、不暂停，并且 7 秒后继续自动切下一部。
    const waitForSwap = async (target, predicate) => {
      const deadline = Date.now() + 3000
      let state = await carouselState(target)
      while (!predicate(state) && Date.now() < deadline) {
        await sleep(120)
        state = await carouselState(target)
      }
      return state
    }

    const desktop = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    try {
      const { page, pageErrors } = await openHome(desktop)
      await sleep(1100)
      const heroDot = page.locator('.hero-dot').nth(1)
      await heroDot.scrollIntoViewIfNeeded()
      await heroDot.click({ timeout: 8000 })
      await page.mouse.move(20, 600)
      const jumped = await waitForSwap(page, state => state.active === 1)
      await sleep(8100)
      const resumed = await carouselState(page)
      check(
        'carousel-desktop-resume',
        '桌面点圆点换片后移出 Hero，7 秒后继续自动切下一部',
        jumped.active === 1 && !jumped.paused && resumed.active !== jumped.active && resumed.active >= 0,
        JSON.stringify({ jumped, resumed }),
      )
      check('carousel-desktop-no-js-errors', '桌面轮播交互无页面 JS 报错', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | ') || 'clean')
    } finally {
      await desktop.close()
    }

    const mobile = await br.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
    })
    try {
      const { page, pageErrors } = await openHome(mobile)
      await sleep(1100)
      const beforeTap = await carouselState(page)
      await page.locator('.hero-round').tap()
      const jumped = await waitForSwap(page, state => state.active !== beforeTap.active && !state.paused)
      await sleep(8100)
      const resumed = await carouselState(page)
      check(
        'carousel-mobile-tap-resume',
        '手机点「换一部」后不因残留焦点暂停，7 秒后继续自动切下一部',
        jumped.active >= 0 && jumped.active !== 0 && !jumped.paused && resumed.active !== jumped.active && resumed.active >= 0,
        JSON.stringify({ jumped, resumed }),
      )
      check('carousel-mobile-no-js-errors', '手机轮播交互无页面 JS 报错', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | ') || 'clean')
    } finally {
      await mobile.close()
    }
  }

  /* ================= F. 首页轨道：CMS 影牛网格 / 旧版整卡翻页 ================= */
  {
    const RAIL_TRACK_STATE = () =>
      [...document.querySelectorAll('.home-rails .rail-track')].map(track => {
        const tr = track.getBoundingClientRect()
        const cards = [...track.querySelectorAll('.catalog-card')].map(card => card.getBoundingClientRect())
        const step = cards.length > 1 ? cards[1].left - cards[0].left : 0
        const rail = track.closest('.home-rail')
        const navBtns = rail ? [...rail.querySelectorAll('.rail-nav-btn')] : []
        return {
          left: +track.scrollLeft.toFixed(1),
          step: +step.toFixed(1),
          max: +(track.scrollWidth - track.clientWidth).toFixed(1),
          full: cards.filter(c => c.left >= tr.left - 1 && c.right <= tr.right + 1).length,
          partial: cards.filter(c => c.left < tr.right - 1 && c.right > tr.right + 1).length,
          snap: getComputedStyle(track).scrollSnapType,
          nav: navBtns.length,
          navSize: navBtns[0] ? { w: Math.round(navBtns[0].getBoundingClientRect().width), h: Math.round(navBtns[0].getBoundingClientRect().height) } : null,
          navDisabled: navBtns.map(btn => btn.disabled),
        }
      })
    const GRID_STATE = () =>
      [...document.querySelectorAll('.home-rails .home-cms-grid')].map(grid => {
        const cards = [...grid.querySelectorAll('.catalog-card')].map(card => card.getBoundingClientRect())
        const cs = el => (el ? getComputedStyle(el) : null)
        const cover = grid.querySelector('.catalog-cover')
        const title = grid.querySelector('.catalog-title')
        const sub = grid.querySelector('.catalog-sub')
        const cr = cover ? cover.getBoundingClientRect() : null
        return {
          count: cards.length,
          cols: (cs(grid)?.gridTemplateColumns || '').split(' ').filter(Boolean).length || 0,
          overflow: grid.scrollWidth - grid.clientWidth,
          pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
          gap: cs(grid)?.gap ?? '',
          coverRatio: cr && cr.width ? +(cr.height / cr.width).toFixed(2) : 0,
          coverRadius: cover ? cs(cover).borderRadius : '',
          titleSize: title ? parseFloat(cs(title).fontSize) : 0,
          titleEllipsis: title ? cs(title).textOverflow : '',
          titleNowrap: title ? cs(title).whiteSpace : '',
          navBtns: grid.closest('.home-rail')?.querySelectorAll('.rail-nav-btn').length ?? 0,
          ratings: [...grid.querySelectorAll('.catalog-rating')].map(el => Number((el.textContent || '').trim())).filter(n => n > 0),
          firstPos: cards[0] ? { x: Math.round(cards[0].left), y: Math.round(cards[0].top) } : null,
        }
      })
    const GRID_SECTIONS = () =>
      [...document.querySelectorAll('.home-rails .home-rail')].map(rail => ({
        heading: (rail.querySelector('h3')?.textContent || '').trim(),
        count: rail.querySelectorAll('.catalog-card').length,
        ratings: [...rail.querySelectorAll('.catalog-rating')].map(el => Number(((el.textContent || '').match(/[\d.]+/) || [])[0] || 0)).filter(n => n > 0),
        more: Boolean(rail.querySelector('.rail-more')),
        empty: Boolean(rail.querySelector('.home-high-empty')),
      }))

    const railErrors = []
    let gridMode = false
    const desktop = await br.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    try {
      const { page, pageErrors } = await openHome(desktop)
      railErrors.push(...pageErrors)
      gridMode = (await page.locator('.home-cms-grid').count()) > 0
      await page.mouse.move(4, 4)
      await page.locator('.home-rail').first().scrollIntoViewIfNeeded()
      await sleep(650)
      if (gridMode) {
        const before = await page.evaluate(GRID_STATE)
        check(
          'rail-grid-desktop-layout',
          '桌面影牛网格：两条以上轨道为 6 列网格，无横向溢出，2:3 封面 12px 圆角，标题单行省略，无旧箭头',
          before.length >= 2 &&
            before.every(
              r =>
                r.cols === 6 &&
                r.overflow <= 1 &&
                r.pageOverflow <= 1 &&
                Math.abs(r.coverRatio - 1.5) <= 0.05 &&
                r.coverRadius === '12px' &&
                r.titleNowrap === 'nowrap' &&
                r.titleEllipsis === 'ellipsis' &&
                r.navBtns === 0,
            ),
          JSON.stringify(before.map(r => ({ cols: r.cols, count: r.count, ratio: r.coverRatio, radius: r.coverRadius, overflow: r.overflow, page: r.pageOverflow }))),
        )
        await sleep(4600)
        const idle = await page.evaluate(GRID_STATE)
        check(
          'rail-grid-desktop-idle-stable',
          '影牛网格不自动走字，静止 4.6 秒卡片位置不漂移',
          before.length === idle.length && before.every((r, i) => JSON.stringify(r.firstPos) === JSON.stringify(idle[i].firstPos)),
          JSON.stringify({ before: before[0]?.firstPos, idle: idle[0]?.firstPos }),
        )
        const sections = await page.evaluate(GRID_SECTIONS)
        const high = sections.find(r => r.heading === '高分推荐')
        check(
          'rail-grid-desktop-sections',
          '首页三段结构：今晚可看 / 高分推荐 / 片源站新上·未收录；高分推荐按评分降序且不带轮播箭头',
          sections.some(r => r.heading === '今晚可看') &&
            Boolean(
              high &&
                ((high.empty && high.count === 0) ||
                  (high.ratings.length > 0 && high.ratings.every((v, i, arr) => i === 0 || arr[i - 1] >= v) && high.count === high.ratings.length)),
            ) &&
            sections.some(r => r.heading.includes('未收录')),
          JSON.stringify(sections),
        )
        const beforeUnknown = sections.find(r => r.heading.includes('未收录'))
        const more = page.locator('.home-unknown-rail .rail-more')
        if (await more.count()) {
          await more.click()
          await sleep(350)
        }
        const afterUnknown = (await page.evaluate(GRID_SECTIONS)).find(r => r.heading.includes('未收录'))
        check(
          'rail-grid-desktop-unknown-template',
          '未收录模板独立在下方、卡片不带评分；超过预览数时可展开全部',
          Boolean(
            beforeUnknown &&
              afterUnknown &&
              beforeUnknown.count > 0 &&
              afterUnknown.ratings.length === 0 &&
              (beforeUnknown.more ? afterUnknown.count > beforeUnknown.count : afterUnknown.count === beforeUnknown.count),
          ),
          JSON.stringify({ before: beforeUnknown, after: afterUnknown }),
        )
      } else {
        const before = await page.evaluate(RAIL_TRACK_STATE)
        check(
          'rail-carousel-desktop-clean',
          '桌面两条轨道整卡分列：每屏 6 张完整海报，停稳时右缘不裁切，带 44px 左右箭头且首端上一页禁用',
          before.length >= 2 &&
            before.every(
              r =>
                r.full === 6 &&
                r.partial === 0 &&
                r.snap === 'x mandatory' &&
                r.nav === 2 &&
                r.navSize?.w === 44 &&
                r.navSize?.h === 44 &&
                r.navDisabled[0] === true &&
                r.navDisabled[1] === false,
            ),
          JSON.stringify(before),
        )
        await sleep(4600)
        const idle = await page.evaluate(RAIL_TRACK_STATE)
        check(
          'rail-carousel-idle-stable',
          '轨道不自动走字，静止 4.6 秒仍停原位，不抢阅读和点击',
          Math.abs(idle[0].left - before[0].left) <= 1,
          JSON.stringify({ before: before[0].left, idle: idle[0].left }),
        )
        await page.locator('.home-rails .rail-nav-btn').nth(1).click()
        await sleep(1000)
        const afterArrow = await page.evaluate(RAIL_TRACK_STATE)
        check(
          'rail-carousel-arrow-page-step',
          '点一次「下一页」翻一屏：桌面 6 列一次前进 5 张（留 1 张重叠），停稳仍是 6 张整卡',
          Boolean(
            afterArrow[0] &&
              before[0] &&
              Math.abs(afterArrow[0].left - (before[0].left + afterArrow[0].step * 5)) <= Math.max(2, afterArrow[0].step * 0.05) &&
              afterArrow[0].partial === 0 &&
              afterArrow[0].full === 6 &&
              afterArrow[0].navDisabled[0] === false,
          ),
          JSON.stringify({ before: before[0], after: afterArrow[0] }),
        )
        let endState = afterArrow
        for (let i = 0; i < 5; i += 1) {
          const nextBtn = page.locator('.home-rails .rail-nav-btn').nth(1)
          if (await nextBtn.isDisabled()) break
          await nextBtn.click()
          await sleep(900)
          endState = await page.evaluate(RAIL_TRACK_STATE)
        }
        check(
          'rail-carousel-end-disable',
          '滑到末尾停住且「下一页」禁用（不回卷），末尾仍是整卡边界',
          Boolean(
            endState[0] &&
              endState[0].navDisabled[1] === true &&
              endState[0].navDisabled[0] === false &&
              Math.abs(endState[0].max - endState[0].left) <= 2 &&
              endState[0].partial === 0 &&
              endState[0].full === 6,
          ),
          JSON.stringify(endState[0]),
        )
      }
      railErrors.push(...pageErrors)
      await page.screenshot({ path: `${SHOTS}/${TAG}-desktop-rail-carousel.png` })
    } finally {
      await desktop.close()
    }

    const mobile = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' })
    try {
      const { page, pageErrors } = await openHome(mobile)
      await page.locator('.home-rail').first().scrollIntoViewIfNeeded()
      await sleep(500)
      await page.screenshot({ path: `${SHOTS}/${TAG}-mobile-rail-carousel.png` })
      if (gridMode) {
        const mobileGrids = await page.evaluate(GRID_STATE)
        const sections = await page.evaluate(GRID_SECTIONS)
        const unknown = sections.find(r => r.heading.includes('未收录'))
        check(
          'rail-grid-mobile-layout',
          '手机影牛网格：2 列网格、无横向溢出、2:3 封面；未收录模板默认预览 6 部且不带评分',
          mobileGrids.length >= 2 &&
            mobileGrids.every(r => r.cols === 2 && r.overflow <= 1 && r.pageOverflow <= 1 && Math.abs(r.coverRatio - 1.5) <= 0.05) &&
            Boolean(unknown && unknown.ratings.length === 0 && unknown.count <= 6),
          JSON.stringify({ grids: mobileGrids.map(r => ({ cols: r.cols, count: r.count, ratio: r.coverRatio, overflow: r.overflow })), unknown }),
        )
      } else {
        const mobileRails = await page.evaluate(RAIL_TRACK_STATE)
        await page.locator('.home-rails .rail-nav-btn').nth(1).click()
        await sleep(1000)
        const mobileAfter = await page.evaluate(RAIL_TRACK_STATE)
        check(
          'rail-carousel-mobile-page-step',
          '手机两条轨道每屏 2 张整卡、无右缘残片，箭头 44px，点一次前进 2 张整卡',
          mobileRails.length >= 2 &&
            mobileRails.every(
              r =>
                r.full === 2 &&
                r.partial === 0 &&
                r.snap === 'x mandatory' &&
                r.nav === 2 &&
                r.navSize?.w === 44 &&
                r.navSize?.h === 44 &&
                r.navDisabled[0] === true,
            ) &&
            Boolean(
              mobileAfter[0] &&
                mobileRails[0] &&
                Math.abs(mobileAfter[0].left - mobileRails[0].left - mobileAfter[0].step * 2) <= Math.max(2, mobileAfter[0].step * 0.05) &&
                mobileAfter[0].partial === 0 &&
                mobileAfter[0].full === 2,
            ),
          JSON.stringify({ before: mobileRails[0], after: mobileAfter[0] }),
        )
      }
      railErrors.push(...pageErrors)
    } finally {
      await mobile.close()
    }

    const reduced = await br.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    try {
      const { page, pageErrors } = await openHome(reduced)
      await page.mouse.move(4, 4)
      await page.locator('.home-rail').first().scrollIntoViewIfNeeded()
      await sleep(800)
      if (gridMode) {
        const grids = await page.evaluate(GRID_STATE)
        const revealed = await page.evaluate(() => [...document.querySelectorAll('.home-rail')].every(rail => rail.classList.contains('is-revealed')))
        check(
          'rail-grid-reduced-motion',
          '减少动态效果时网格直接落到最终态：轨道已揭示、6 列网格且无横向溢出',
          grids.length >= 2 && revealed && grids.every(r => r.cols === 6 && r.overflow <= 1 && r.pageOverflow <= 1),
          JSON.stringify({ revealed, grids: grids.map(r => ({ cols: r.cols, overflow: r.overflow, page: r.pageOverflow })) }),
        )
      } else {
        const reducedBefore = await page.evaluate(RAIL_TRACK_STATE)
        await sleep(3800)
        const reducedIdle = await page.evaluate(RAIL_TRACK_STATE)
        await page.locator('.home-rails .rail-nav-btn').nth(1).click()
        await sleep(250)
        const reducedArrow = await page.evaluate(RAIL_TRACK_STATE)
        check(
          'rail-carousel-reduced-motion',
          '减少动态效果时保持静止，点箭头即时前进 5 张整卡（无平滑动画）',
          reducedBefore[0]?.left === 0 &&
            reducedIdle[0]?.left === 0 &&
            Math.abs(reducedArrow[0].left - reducedArrow[0].step * 5) <= Math.max(2, reducedArrow[0].step * 0.05) &&
            reducedArrow[0].partial === 0 &&
            reducedArrow[0].full === 6,
          JSON.stringify({ before: reducedBefore[0], idle: reducedIdle[0], arrow: reducedArrow[0] }),
        )
      }
      railErrors.push(...pageErrors)
    } finally {
      await reduced.close()
    }

    check('rail-carousel-no-js-errors', '首页轨道翻页桌面/手机交互无页面 JS 报错', railErrors.length === 0, railErrors.slice(0, 2).join(' | ') || 'clean')
  }
} finally {
  if (normalContext) await normalContext.close().catch(() => {})
  await br.close()
}

const failed = results.filter(result => !result.ok)
const summary = `SUMMARY ${results.length - failed.length}/${results.length} PASS`
console.log(`\n${summary}`)
if (failed.length) {
  console.log('FAILED:')
  for (const item of failed) console.log(`- ${item.id} :: ${item.name} :: ${item.detail}`)
  process.exitCode = 1
}
if (OUT) {
  writeFileSync(
    OUT,
    `${JSON.stringify(
      { base: BASE, apiBase: API_BASE, tag: TAG, at: new Date().toISOString(), exitCode: failed.length ? 1 : 0, summary, results },
      null,
      2,
    )}\n`,
  )
}