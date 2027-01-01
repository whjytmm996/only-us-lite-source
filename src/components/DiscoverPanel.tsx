import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type UIEvent as ReactUIEvent,
} from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { Film, PlaybackSource } from '../lib/library'
import type { PlaybackProgress } from '../lib/db'
import { inferSourceKind, sourceUsableOnThisDevice, sourcesOf } from '../lib/library'
import {
  attachLocalSources,
  catalogToFilm,
  findLocalFilm,
  tmdbImage,
  type CatalogDetail,
  type CatalogFilm,
} from '../lib/catalog'
import { getCatalogDetail, getDiscoverCatalog, getTopRatedCatalog, getTrendingCatalog, searchCatalog, suggestCatalog, posterSrc, posterSrcSet, readCachedSearch, writeCachedSearch, readCachedTrending, writeCachedTrending, readCachedTopRated, writeCachedTopRated, readCachedDiscover, writeCachedDiscover, CatalogApiError } from '../lib/catalog-client'
import { getDoubanSubject, suggestDouban, type DoubanSubject, type DoubanSuggestion } from '../lib/douban'
import {
  doubanSuggestionScore,
  isSameDoubanWork,
  matchDoubanSuggestion,
  readDoubanLink,
  readDoubanSubject,
  splitDoubanSuggestions,
  writeDoubanLink,
  writeDoubanSubject,
} from '../lib/douban-merge'
import { DoubanPanel } from './DoubanPanel'
import { DuoMark } from './DuoMark'
import { heroFocalStyle } from '../lib/hero-focal'
import { isCmsApi, parseHttpUrl } from '../lib/sources'
import { lastLineOf } from '../lib/last-line'
import { warmSourceHosts } from '../lib/preconnect'
import { canonicalRatingFrom } from '../../shared/playback-rules'
import { CmsSources } from './CmsSources'
import { LineGateDialog } from './LineGateDialog'
import { ackLinePlay, cmsLinePlayRisk, isLinePlayAcked, type LinePlayRisk } from '../lib/line-gate'
import {
  applyCmsRecognition,
  browseCms,
  browseCmsHome,
  readCachedCmsHome,
  readFirstPacketCmsHome,
  parseCmsSourceId,
  parseCmsFilmId,
  recognizeCmsFilms,
  writeCachedCmsHome,
  type CmsBrowseFilm,
  type CmsHomeResponse,
  type CmsRecognition,
  type CmsRecognitionInput,
} from '../lib/cms'
import { isCmsTrailerName } from '../lib/cms-availability'
import { lineTrustLabel } from '../lib/line-cleanliness'
import { lineSpeedLabel, type LineSpeedLabel } from '../lib/line-probe'
import { DEMO_FILMS } from '../lib/library'
import { friendlyStorageError } from '../lib/user-error'

// 详情页深链：/m/tmdb-movie-123。可分享、可刷新、返回键行为正确。
// 只认我们自己生成的 id 形态，其他路径一律当首页，避免把垃圾路径当详情。
const DETAIL_PATH = /^\/m\/(tmdb-(?:movie|tv)-(\d+))\/?$/

function parseDetailPath(pathname: string): { id: string; tmdbId: number; mediaType: 'movie' | 'tv' } | null {
  const match = DETAIL_PATH.exec(pathname)
  if (!match) return null
  const tmdbId = Number(match[2])
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null
  const mediaType = match[1].includes('-movie-') ? 'movie' : 'tv'
  return { id: match[1], tmdbId, mediaType }
}

function detailPathOf(id: string): string {
  return `/m/${id}`
}

// 影视资料 / 豆瓣补充在前，在线片源在后，18+ 单独折叠收在最后；预览数量两边一致。
const CMS_SEARCH_PREVIEW = (narrow: boolean) => (narrow ? 6 : 12)

const REGION_LABELS: Record<string, string> = {
  US: '美国', CN: '中国大陆', HK: '中国香港', TW: '中国台湾', JP: '日本', KR: '韩国',
  GB: '英国', FR: '法国', DE: '德国', IT: '意大利', ES: '西班牙', IN: '印度',
  TH: '泰国', CA: '加拿大', AU: '澳大利亚', RU: '俄罗斯', NZ: '新西兰', SE: '瑞典',
}

function regionLabel(code: string): string {
  return REGION_LABELS[code.toUpperCase()] || code
}

type Props = {
  films: Film[]
  progress?: PlaybackProgress[]
  onPlay: (film: Film, source?: PlaybackSource) => void
  /** 详情页「自己先看」：不进入双人邀请流程。 */
  onPlaySolo?: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
  librarySlot?: ReactNode
  /** 看过/已保存的片数，只用于在海报区头部给一个「继续看」跳转入口。 */
  recentCount?: number
  /**
   * 首页直接进房。房码输入框原来只藏在设置抽屉里，而房间页明写着「对方也可以在首页输入这 6 位房码进房」。
   * 返回 false 表示房码格式不对，由这里就地提示。
   */
  onJoinRoom?: (code: string) => boolean
  /** 手机底栏「设置」入口，复用首页既有设置抽屉。 */
  onOpenSettings?: () => void
}

type SearchMode = 'idle' | 'loading' | 'remote' | 'local'
type ResultType = 'all' | 'movie' | 'tv'
type ResultSort = 'relevance' | 'rating' | 'year'

const RESULT_TYPE_LABELS: Record<ResultType, string> = { all: '全部', movie: '电影', tv: '剧集' }
const RESULT_SORT_LABELS: Record<ResultSort, string> = { relevance: '相关度', rating: '评分', year: '年份' }

function makeId(prefix: string): string {
  if (typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function sourceNameFromUrl(url: URL): string {
  const host = url.hostname.replace(/^www\./i, '')
  return host ? `直链 · ${host}` : '播放直链'
}

function localMatches(query: string, films: Film[]): Film[] {
  const text = query.trim().toLocaleLowerCase()
  if (!text) return []
  return [...films, ...DEMO_FILMS]
    .filter(film => {
      const haystack = [film.title, film.subtitle, film.originalTitle ?? '', film.note]
        .join(' ')
        .toLocaleLowerCase()
      return haystack.includes(text)
    })
    .slice(0, 12)
}

function LocalFilmGrid({
  films,
  onPlay,
  title,
}: {
  films: Film[]
  onPlay: (film: Film) => void
  title: string
}) {
  return (
    <div className="catalog-section">
      <h3>{title}</h3>
      <div className="film-grid">
        {films.map(film => (
          <button className="film-card" type="button" key={film.id} onClick={() => onPlay(film)}>
            <span className="film-cover" style={{ background: `linear-gradient(135deg, ${film.tone[0]}, ${film.tone[1]})` }}>
              {film.poster && <img src={film.poster} alt="" loading="lazy" decoding="async" />}
              <span className="film-license">{film.license}</span>
            </span>
            <span className="film-meta">
              <strong>{film.title}</strong>
              <span>{film.subtitle}</span>
              <em>{sourcesOf(film).length} 个片源</em>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

function offerLabel(type: string): string {
  if (type === 'flatrate') return '订阅'
  if (type === 'free') return '免费'
  if (type === 'ads') return '广告'
  if (type === 'rent') return '租赁'
  return '购买'
}

function sourceFormat(source: PlaybackSource): string {
  if (source.type === 'hls') return 'HLS'
  if (source.type === 'mp4') return 'MP4'
  return '直链'
}

function sourceMetaLabel(source: PlaybackSource): string {
  return [sourceFormat(source), source.quality, source.subtitle].filter(Boolean).join(' · ')
}


/** 采集站字段偶尔写「记录片」：展示前统一成「纪录片」，不改源数据。 */
function fixCopyText(value: string | undefined): string {
  return (value ?? '').replace(/记录片/g, '纪录片')
}

function currentShanghaiYear(): number {
  try {
    return Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date())) || new Date().getFullYear()
  } catch {
    return new Date().getFullYear()
  }
}

/** 首页推荐只看已上映/今年及以前；明年才上的片不能写成「今晚可看」。 */
function isFutureHomeFilm(film: { year?: string | number }): boolean {
  const year = Number(String(film.year ?? '').slice(0, 4))
  return Number.isFinite(year) && year > currentShanghaiYear()
}

function ratingSourceLabel(item: Pick<CatalogFilm, 'voteSource' | 'verifiedBy'>): string {
  const source = item.voteSource && item.voteSource !== 'none' ? item.voteSource : item.verifiedBy
  if (source === 'douban') return '豆瓣'
  if (source === 'tmdb') return 'TMDB'
  return ''
}

/** Hero 每片一句选片理由：优先用真实简介首句，没有简介才回退评分/题材事实，不编造卖点。 */
function heroReasonFor(item: CatalogFilm): string {
  const overview = fixCopyText((item.overview ?? '').trim()).replace(/\s+/g, ' ')
  if (overview) {
    const first = overview.split(/[。！？!?]/)[0]?.trim() || overview
    // 390px 手机宽度下 14px 中文每行约 25 字，46 字 + 省略号保证两行内完整显示；避免省略号落进被裁掉的第三行。
    return first.length > 46 ? `${first.slice(0, 46)}…` : first
  }
  const source = ratingSourceLabel(item)
  const rating = typeof item.voteAverage === 'number' && item.voteAverage > 0 ? item.voteAverage.toFixed(1) : ''
  const facts = [source && rating ? `${source} ${rating}` : '', item.region, item.genres?.[0]].filter(Boolean)
  return facts.length > 0 ? `${facts.join(' · ')}，今晚和 TA 一起看` : '今晚挑一部，和 TA 一起看'
}

/** 本机片源也复用全站词表：抽检状态（lineTrustLabel）+ 速度/可用性（lineSpeedLabel）。 */
function localSourceLineLabels(source: PlaybackSource, titleName?: string): { trust: '已验证' | '未抽检' | '已标水印'; speed: LineSpeedLabel } {
  const lineId = parseCmsSourceId(source.id)?.lineId
  if (lineId) {
    const filmKey = source.filmId ? parseCmsFilmId(source.filmId)?.key : undefined
    return {
      trust: lineTrustLabel(lineId, source.name, titleName),
      speed: lineSpeedLabel(lineId, filmKey) ?? { text: '检测中', tone: 'checking' },
    }
  }
  // 本机手填片源没有后台三点抽检，不能冒称“已验证”；可用性只按本机最近一次检查结果。
  if (source.lastCheckStatus === 'ok') return { trust: '未抽检', speed: { text: '可播', tone: 'ok' } }
  if (source.lastCheckStatus === 'failed') return { trust: '未抽检', speed: { text: '连不上', tone: 'bad' } }
  return { trust: '未抽检', speed: { text: '检测中', tone: 'checking' } }
}

function sourceRank(source: PlaybackSource): number {
  const quality: Record<string, number> = { '2160p': 3, '1080p': 2, '720p': 1 }
  return (
    (source.lastCheckStatus === 'ok' ? 8 : source.lastCheckStatus === 'failed' ? -4 : 0) +
    (source.favorite ? 2 : 0) +
    (quality[source.quality ?? ''] ?? 0)
  )
}

function sortedSources(list: PlaybackSource[]): PlaybackSource[] {
  return list.toSorted((a, b) => sourceRank(b) - sourceRank(a) || a.priority - b.priority)
}

/**
 * 首页轨道滚动入场：区块约 30% 进入视口时触发一次，只动 opacity/transform；
 * 减少动态效果或没有 IntersectionObserver 时直接显示最终态，不阻塞内容。
 */
function RevealRail({ children, className = '' }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [revealed, setRevealed] = useState(
    () =>
      typeof window === 'undefined' ||
      typeof IntersectionObserver === 'undefined' ||
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
  )

  useEffect(() => {
    if (revealed) return
    const node = ref.current
    if (!node) return
    // 首屏轨道不靠 IntersectionObserver 的 30% 比例门槛：手机首轨高于视口，永远到不了 30%，
    // 结果卡片在滚动前一直是 opacity:0。挂载时已经在视口内（含异步数据占位时高度为 0）就直接揭示。
    const rect = node.getBoundingClientRect()
    if (rect.top < window.innerHeight * 0.92 && rect.bottom > 0) {
      setRevealed(true)
      return
    }
    const observer = new IntersectionObserver(
      entries => {
        if (
          entries.some(
            entry =>
              entry.isIntersecting &&
              // 展开后的长轨道高度可能超过视口，30% 永远达不到；高度超过视口 3.3 倍时改为露出即揭示
              (entry.intersectionRatio >= 0.3 || entry.boundingClientRect.height > window.innerHeight / 0.3),
          )
        ) {
          setRevealed(true)
          observer.disconnect()
        }
      },
      { threshold: [0, 0.3] },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [revealed])

  return (
    <div ref={ref} className={`${className} rail-reveal${revealed ? ' is-revealed' : ''}`}>
      {children}
    </div>
  )
}

/**
 * 首页轨道整卡翻页：每屏只露整张卡，停了就是干净边界。
 * 交互参照影牛：不自动走字，点一次箭头翻一屏（桌面 6 列翻 5 张留 1 张重叠，手机 2 列翻 2 张）；
 * 到两端按钮禁用，键盘左右键与原生横向触摸滑动保留；减少动态效果时即时跳转。
 */
function useRailCarousel(count: number, active: boolean) {
  const trackRef = useRef<HTMLDivElement | null>(null)
  const reactId = useId()
  const trackId = `home-rail-${reactId}`
  const [hasOverflow, setHasOverflow] = useState(false)
  const [edges, setEdges] = useState({ prev: false, next: false })
  const pendingTargetRef = useRef<{ index: number; expiresAt: number } | null>(null)
  const reduceMotion = useMemo(
    () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
    [],
  )

  const syncEdges = useCallback((track: HTMLDivElement) => {
    const max = track.scrollWidth - track.clientWidth
    const left = track.scrollLeft
    setEdges(current => {
      const next = { prev: left > 2, next: max > 1 && left < max - 2 }
      return current.prev === next.prev && current.next === next.next ? current : next
    })
  }, [])

  useEffect(() => {
    if (!active) return
    const track = trackRef.current
    if (!track) return
    const sync = () => {
      const cards = track.querySelectorAll<HTMLElement>(':scope > .catalog-card')
      setHasOverflow(cards.length > 1 && track.scrollWidth - track.clientWidth > 2)
      syncEdges(track)
    }
    sync()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    observer?.observe(track)
    window.addEventListener('resize', sync)
    return () => {
      pendingTargetRef.current = null
      observer?.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [active, count, syncEdges])

  const go = useCallback(
    (direction: 1 | -1) => {
      const track = trackRef.current
      if (!track) return
      const cards = track.querySelectorAll<HTMLElement>(':scope > .catalog-card')
      if (cards.length < 2) return
      const step = cards[1].getBoundingClientRect().left - cards[0].getBoundingClientRect().left
      const max = track.scrollWidth - track.clientWidth
      if (step <= 1 || max <= 1) return
      const visible = Math.max(1, Math.round(track.clientWidth / step))
      // 影视站轨道惯例：桌面整屏 6 张时翻 5 张，留 1 张重叠保持连续；只有 2 张时整屏翻 2 张。
      const pageCards = visible <= 2 ? visible : Math.max(1, visible - 1)
      const last = Math.max(0, Math.round(max / step))
      const settled = Math.max(0, Math.min(last, Math.round(track.scrollLeft / step)))
      const pending = pendingTargetRef.current
      const now = Date.now()
      // 平滑滚动未到站时连点：接着上一次的目标位置翻页，不把第二次点击吞掉。
      const pendingActive =
        pending !== null &&
        pending.expiresAt > now &&
        Math.abs(track.scrollLeft - Math.min(max, pending.index * step)) > 2
      const baseIndex = pendingActive ? Math.max(0, Math.min(last, pending.index)) : settled
      const nextIndex =
        direction > 0
          ? Math.min(last, baseIndex + pageCards)
          : Math.max(0, baseIndex - pageCards)
      const target = Math.min(max, Math.max(0, nextIndex * step))
      if (Math.abs(target - track.scrollLeft) <= 2) {
        pendingTargetRef.current = null
        return
      }
      pendingTargetRef.current = { index: nextIndex, expiresAt: now + 700 }
      track.scrollTo({ left: target, behavior: reduceMotion ? 'auto' : 'smooth' })
    },
    [reduceMotion],
  )

  const cancelPending = () => {
    pendingTargetRef.current = null
  }

  const trackProps = {
    id: trackId,
    onScroll: (event: ReactUIEvent<HTMLDivElement>) => syncEdges(event.currentTarget),
    onPointerDown: cancelPending,
    onTouchStart: cancelPending,
    onWheel: cancelPending,
    onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      go(event.key === 'ArrowRight' ? 1 : -1)
    },
  }

  return {
    trackRef,
    trackId,
    showNav: active && hasOverflow,
    prevDisabled: !edges.prev,
    nextDisabled: !edges.next,
    prev: () => go(-1),
    next: () => go(1),
    trackProps,
  }
}

function RailNav({
  show,
  trackId,
  label,
  prevDisabled,
  nextDisabled,
  onPrev,
  onNext,
}: {
  show: boolean
  trackId: string
  label: string
  prevDisabled: boolean
  nextDisabled: boolean
  onPrev: () => void
  onNext: () => void
}) {
  if (!show) return null
  return (
    <div className="rail-nav" role="group" aria-label={`${label}翻页控制`}>
      <button className="rail-nav-btn" type="button" aria-label="上一页" aria-controls={trackId} disabled={prevDisabled} onClick={onPrev}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M14.5 6.5 9 12l5.5 5.5" />
        </svg>
      </button>
      <button className="rail-nav-btn" type="button" aria-label="下一页" aria-controls={trackId} disabled={nextDisabled} onClick={onNext}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 6.5 15 12l-5.5 5.5" />
        </svg>
      </button>
    </div>
  )
}

/**
 * 首页整屏大图轮播：参照影牛的逻辑——影片本身就是首页，片名、简介和操作压在剧照上。
 * 只挂载“当前 + 下一张”，其余等轮到前再取，首屏不多拉图；手动换片只重置 7 秒进度，之后继续自动轮播。
 */
function HeroCarousel({
  items,
  onOpen,
  inert,
}: {
  items: CatalogFilm[]
  onOpen: (item: CatalogFilm) => void
  /** 详情打开时把 hero 从可点/可聚焦/读屏里摘掉，避免同文案 CTA 留两层 */
  inert?: boolean
}) {
  const count = items.length
  // 同一帧只挂当前这一张背景；换片先预加载完背景+海报，再一次性切换标题、海报和背景，不做叠层淡入淡出。
  const [cursor, setCursor] = useState({ index: 0 })
  const [slideStatus, setSlideStatus] = useState('')
  const [hovered, setHovered] = useState(false)
  const [keyboardFocused, setKeyboardFocused] = useState(false)
  const [pendingIndex, setPendingIndex] = useState<number | null>(null)
  const swapTokenRef = useRef(0)
  const swapTimerRef = useRef<number | null>(null)
  const index = cursor.index
  const reduceMotion = useMemo(
    () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
    [],
  )

  // 自动轮播交给当前圆点里的进度条：CSS 动画播完再换下一部。
  // 悬停/键盘聚焦只暂停动画，不重置进度；点过或滑过只重置当前 7 秒进度，之后继续自动轮播。
  // 指针点击按钮会留下 focus（手机上尤其明显），不能把它当成键盘聚焦，否则点一次就永久停表。
  const touchStartRef = useRef<{ x: number; y: number } | null>(null)
  // 1.9.24：圆点指示器去掉后，自动轮播不再依赖圆点内的 CSS 动画，改用独立 7 秒计时器。
  // elapsed/startedAt 用于悬停、键盘聚焦时暂停并保留剩余时间；手动切换后从 7 秒重新计。
  const cycleRef = useRef({ elapsed: 0, startedAt: 0 })
  const advanceRef = useRef<() => void>(() => {})
  useEffect(() => () => {
    if (swapTimerRef.current !== null) window.clearTimeout(swapTimerRef.current)
  }, [])

  // 图题绑定同一个数据对象：先把目标片的横版 backdrop + 海报预加载完，再一起切标题、海报和背景；
  // 图片还没到位时保持旧标题和旧背景，不叠旧图层，也不出现「标题已换、图还是上一张」的错位。
  const commitJump = (target: number, announce = true) => {
    if (swapTimerRef.current !== null) {
      window.clearTimeout(swapTimerRef.current)
      swapTimerRef.current = null
    }
    setPendingIndex(null)
    cycleRef.current = { elapsed: 0, startedAt: 0 }
    setCursor({ index: target })
    if (announce) {
      const nextItem = items[target]
      if (nextItem) setSlideStatus(`第 ${target + 1} 部，共 ${count} 部：${nextItem.title}`)
    }
  }
  const jump = (next: number, announce = true) => {
    if (count < 2) return
    const target = ((next % count) + count) % count
    if (target === index && pendingIndex === null) return
    const item = items[target]
    if (!item || typeof Image === 'undefined') {
      commitJump(target, announce)
      return
    }
    const token = ++swapTokenRef.current
    setPendingIndex(target)
    const urls = [...new Set([posterSrc(item.backdrop ?? item.poster, 'w1280'), posterSrc(item.poster, 'w500')].filter(Boolean) as string[])]
    let settled = 0
    const finish = () => {
      if (token !== swapTokenRef.current) return
      settled += 1
      if (settled >= urls.length) commitJump(target, announce)
    }
    for (const url of urls) {
      const img = new Image()
      img.onload = finish
      img.onerror = finish
      img.src = url
    }
    if (urls.length === 0) commitJump(target, announce)
    // 弱网兜底：最多等 2.2 秒，避免一直停在骨架上看不了下一部。
    if (swapTimerRef.current !== null) window.clearTimeout(swapTimerRef.current)
    swapTimerRef.current = window.setTimeout(() => {
      if (token === swapTokenRef.current) commitJump(target, announce)
    }, 2200)
  }
  const autoplay = !reduceMotion && count > 1
  const paused = hovered || keyboardFocused
  const isFocusVisible = (target: EventTarget | null) => {
    if (!(target instanceof HTMLElement)) return false
    try {
      return target.matches(':focus-visible')
    } catch {
      return true
    }
  }
  const releaseFocus = (event: ReactFocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setKeyboardFocused(false)
  }
  const advance = () => {
    if (!autoplay) return
    // 自动轮播不打断读屏播报；用户主动切换才更新状态区。
    // 不等待下一张图预加载：7 秒计时走完就提交下一部，弱网也不会停在旧片。
    commitJump((index + 1) % count, false)
  }
  advanceRef.current = advance
  useEffect(() => {
    if (!autoplay || count < 2) {
      cycleRef.current = { elapsed: 0, startedAt: 0 }
      return
    }
    if (paused || pendingIndex !== null) {
      if (cycleRef.current.startedAt) {
        cycleRef.current.elapsed += performance.now() - cycleRef.current.startedAt
        cycleRef.current.startedAt = 0
      }
      return
    }
    if (!cycleRef.current.startedAt) cycleRef.current.startedAt = performance.now()
    const remaining = Math.max(
      0,
      7000 - cycleRef.current.elapsed - (performance.now() - cycleRef.current.startedAt),
    )
    const timer = window.setTimeout(() => {
      cycleRef.current = { elapsed: 0, startedAt: 0 }
      advanceRef.current()
    }, remaining)
    return () => window.clearTimeout(timer)
  }, [autoplay, paused, pendingIndex, index, count])
  const current = items[index] ?? items[0]
  if (!current) return null
  const typeLabel = current.mediaType === 'tv' ? '剧集' : '电影'
  // 1.9.19：Hero 只保留一张背景图，不再叠右侧竖版海报；首屏高度还给下面的片单卡片。
  const rating =
    typeof current.voteAverage === 'number' && current.voteAverage > 0 ? current.voteAverage.toFixed(1) : null
  const ratingSource = ratingSourceLabel(current)
  const meta = [current.year, current.region, current.genres?.slice(0, 2).join(' / ')].filter(Boolean).join(' · ')
  const onTouchStart = (event: ReactTouchEvent<HTMLElement>) => {
    const touch = event.touches[0]
    if (touch) touchStartRef.current = { x: touch.clientX, y: touch.clientY }
  }
  const onTouchEnd = (event: ReactTouchEvent<HTMLElement>) => {
    const start = touchStartRef.current
    touchStartRef.current = null
    const touch = event.changedTouches[0]
    if (!start || !touch) return
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (Math.abs(dx) < 42 || Math.abs(dx) < Math.abs(dy) * 1.15) return
    jump(index + (dx < 0 ? 1 : -1))
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    jump(index + (event.key === 'ArrowRight' ? 1 : -1))
  }

  return (
    <section
      className={`hero${paused ? ' is-paused' : ''}${pendingIndex !== null ? ' is-swapping' : ''}`}
      aria-busy={pendingIndex !== null || undefined}
      aria-roledescription="carousel"
      aria-label="热门电影，可左右滑动或按方向键切换"
      inert={inert || undefined}
      onPointerEnter={event => {
        if (event.pointerType === 'mouse') setHovered(true)
      }}
      onPointerLeave={event => {
        if (event.pointerType === 'mouse') setHovered(false)
      }}
      onFocusCapture={event => {
        if (isFocusVisible(event.target)) setKeyboardFocused(true)
      }}
      onBlurCapture={releaseFocus}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      onKeyDown={onKeyDown}
    >
      {(() => {
        const image = current.backdrop ?? current.poster
        // 模糊占位优先用同一张 backdrop：背景右移后左侧会露出占位层，同图才能无缝补位。
        const fallbackImage = current.backdrop ?? current.poster
        // 模糊占位用 w342 小图：比原图 backdrop 早几秒到，先出画面再等高清背景覆盖。
        const fallbackUrl = fallbackImage ? posterSrc(fallbackImage, 'w342') : ''
        return (
          <>
            {/* 背景图失败时不能露纯黑：先用海报模糊铺底，背景加载成功后再由 img 覆盖。 */}
            <div
              key={`fallback-${current.id}`}
              className="hero-bg-fallback"
              aria-hidden="true"
              style={{
                backgroundColor: 'var(--bg-2)',
                backgroundImage: `linear-gradient(180deg, rgba(20,16,32,0.18), rgba(8,7,14,0.62)), radial-gradient(circle at 72% 36%, color-mix(in srgb, var(--accent-violet) 32%, transparent), transparent 62%)${
                  fallbackUrl ? `, url("${fallbackUrl}")` : ''
                }`,
              }}
            />
            <img
              key={current.id}
              className={`hero-bg is-active${current.provider === 'cms' && !current.backdrop ? ' is-cms' : ''}`}
              src={posterSrc(image, 'w1280')}
              srcSet={`${posterSrc(image, 'w780')} 780w, ${posterSrc(image, 'w1280')} 1280w`}
              sizes="100vw"
              alt=""
              aria-hidden="true"
              loading="eager"
              fetchPriority="high"
              decoding="async"
              style={heroFocalStyle(current.title)}
              onError={event => {
                event.currentTarget.style.opacity = '0'
                event.currentTarget.style.visibility = 'hidden'
              }}
            />
          </>
        )
      })()}
      {pendingIndex !== null && <div className="hero-swap-skeleton" aria-hidden="true" />}
      <div className="hero-shade" aria-hidden="true" />
      <div className="hero-inner">
        {/* 标题、海报与背景同帧切换；不再对文案叠半透明换入动画。 */}
        <div className="hero-copy">
          <span className="hero-kicker">今晚放映 · {typeLabel}</span>
          <h2 className="hero-title">{current.title}</h2>
          {(rating || meta) && (
            <p className="hero-meta">
              {rating && (
                <>
                  <span className="hero-rating">
                    {current.provider === 'cms' ? (ratingSource ? `${ratingSource} ${rating}` : `评分 ${rating}`) : `TMDB ${rating}`}
                  </span>
                  {meta && <span className="hero-meta-dot">·</span>}
                </>
              )}
              {meta}
            </p>
          )}
          <p className="hero-overview hero-reason">{heroReasonFor(current)}</p>
          <p className="hero-promise">一个房码，两台设备，同一部片。</p>
          <div className="hero-actions">
            <button className="hero-play" type="button" onClick={() => onOpen(current)}>
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <path d="M8 5.5v13l11-6.5z" fill="currentColor" />
              </svg>
              选片源，一起看
            </button>
            {count > 1 && (
              <button className="hero-round" type="button" aria-label="换一部" onClick={() => jump(index + 1)}>
                <span>换一部</span>
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 12h16M14 6l6 6-6 6" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{slideStatus}</p>
    </section>
  )
}

function CatalogResultCard({
  item,
  index = 0,
  priority = false,
  adult = false,
  onOpen,
  onPrefetch,
}: {
  item: CatalogFilm
  index?: number
  priority?: boolean
  adult?: boolean
  onOpen: (trigger?: HTMLButtonElement) => void
  onPrefetch?: () => void
}) {
  const local = item.localSources && item.localSources.length > 0
  const rating = typeof item.voteAverage === 'number' && item.voteAverage > 0 ? item.voteAverage.toFixed(1) : ''
  const isCmsCard = item.provider === 'cms'
  const isAdult = adult || Boolean(item.isAdult)
  const cmsType = fixCopyText(item.rawType) || (item.mediaType === 'tv' ? '剧集' : '电影')
  const cmsCategory = item.category || (item.mediaType === 'tv' ? '剧集' : '电影')
  const cmsEpisodeText = typeof item.episodeCount === 'number' && item.episodeCount > 1 && cmsCategory !== '电影' ? `${item.episodeCount} 集` : ''
  const ratingSource = ratingSourceLabel(item)
  // 元信息槽位固定：年份 / 形式 / 地区 / 题材 / 集数；空槽直接省略，不在同一行混塞「时长未知」。
  const metaLine = isCmsCard
    ? [item.year, cmsCategory, item.region, item.genres?.[0] ? fixCopyText(item.genres[0]) : cmsType, cmsEpisodeText]
        .filter(Boolean)
        .join(' · ')
    : [item.year, item.mediaType === 'tv' ? '剧集' : '电影', item.region, item.genres?.filter(Boolean).slice(0, 2).map(fixCopyText).join(' / '), !item.genres?.length && item.runtime ? `${item.runtime} 分钟` : '']
        .filter(Boolean)
        .join(' · ')
  // 新片常常只有剧照没有竖版海报（复仇者联盟5 就是），拿剧照兜底比一块黑卡体面。
  const cover = item.poster ?? item.backdrop
  const [posterBroken, setPosterBroken] = useState(false)
  const [posterLow, setPosterLow] = useState(false)
  const [posterLoaded, setPosterLoaded] = useState(false)
  const coverRef = useRef<HTMLButtonElement>(null)
  // 聚光灯跟指针走：只改两个 CSS 变量，不触发 React 重渲染。
  const trackSpotlight = (event: { clientX: number; clientY: number; pointerType: string }) => {
    if (event.pointerType === 'touch') return
    const node = coverRef.current
    if (!node) return
    const rect = node.getBoundingClientRect()
    node.style.setProperty('--mx', `${event.clientX - rect.left}px`)
    node.style.setProperty('--my', `${event.clientY - rect.top}px`)
  }
  return (
    <article
      className={`catalog-card${local ? ' has-source' : ''}${isAdult ? ' is-adult' : ''}`}
      data-reveal="card"
      style={{ ['--i' as string]: Math.min(index, 11) }}
      onPointerEnter={onPrefetch}
      onPointerMove={trackSpotlight}
    >
      <button
        ref={coverRef}
        className={`catalog-cover catalog-open${posterLoaded || posterBroken ? ' is-loaded' : ''}`}
        type="button"
        onClick={event => onOpen(event.currentTarget)}
        onFocus={onPrefetch}
        onPointerDown={onPrefetch}
        aria-label={`查看 ${item.title}${isAdult ? ' 的 18+ 在线片源' : ''}`}
      >
        {cover && !posterBroken && !posterLow ? (
          <img
            src={posterSrc(cover)}
            srcSet={posterSrcSet(cover, ['w342', 'w500', 'w780'])}
            sizes="(max-width: 640px) 46vw, (max-width: 900px) 30vw, 250px"
            width={500}
            height={750}
            alt=""
            loading={priority && index < 3 ? 'eager' : 'lazy'}
            fetchPriority={priority && index < 2 ? 'high' : undefined}
            decoding="async"
            onLoad={event => {
              const img = event.currentTarget
              setPosterLoaded(true)
              // 低清糊图不硬撑大图：用无 srcset 的探针图读取真实位图尺寸（srcset 下 img.naturalWidth 会被密度换算成布局宽，不能当像素宽），
              // 低于 140×200 或比例明显不是海报才降级占位（见 .catalog-cover-fallback）；179×270 的正常老海报保留。
              const probe = new Image()
              probe.onload = () => {
                if (probe.naturalWidth > 0 && (probe.naturalWidth < 140 || probe.naturalHeight < 200 || probe.naturalWidth / probe.naturalHeight < 0.5)) {
                  setPosterLow(true)
                }
              }
              probe.src = img.currentSrc || img.src
            }}
            onError={() => setPosterBroken(true)}
          />
        ) : (
          <span className="catalog-cover-fallback">
            <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
              <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-13ZM8 9.5h8M8 13h5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            <em>{item.title}</em>
          </span>
        )}
        <span className="catalog-cover-shade" aria-hidden="true" />
        {isAdult && <span className="cms-adult-badge" aria-hidden="true">18+</span>}
        {item.overview && (
          <span className="catalog-hover" aria-hidden="true">
            <em>{item.overview}</em>
          </span>
        )}
        <span className="catalog-cover-cta" aria-hidden="true">{local ? '选源' : '查看'}</span>
      </button>
      {/* 评分角标移到海报下方标题行：不压海报自带片名/credit；标题仍不进 Tab 序，一张卡只留封面一个焦点。 */}
      <div className="catalog-meta-row">
        <button className="catalog-title" type="button" tabIndex={-1} onClick={event => onOpen(event.currentTarget)}>
          {item.title}
        </button>
        {rating ? (
          <span className="catalog-rating" aria-label={`${ratingSource ? `${ratingSource} ` : ''}评分 ${rating}`}>
            {ratingSource && <em className="catalog-rating-source">{ratingSource}</em>}
            {rating}
          </span>
        ) : (
          <span className="catalog-rating is-empty">暂无评分</span>
        )}
      </div>
      <p className="catalog-sub">{metaLine}</p>
    </article>
  )
}

function CmsResultCard({
  film,
  index = 0,
  adult = false,
  onOpen,
}: {
  film: CmsBrowseFilm
  index?: number
  adult?: boolean
  onOpen: (trigger?: HTMLButtonElement) => void
}) {
  const isAdult = adult || Boolean(film.isAdult)
  // 搜索页与首页共用同一张卡片：2:3 海报、右下真实评分、单行截断标题、年份·类型行。
  const item = cmsBrowseToCatalog(isAdult ? { ...film, isAdult: true } : film)
  return <CatalogResultCard item={item} index={index} adult={isAdult} onOpen={onOpen} />
}

function CmsSearchSection({
  query,
  films,
  loading,
  expanded,
  onToggle,
  onOpen,
  previewCount,
  narrow,
  adult = false,
  sourceCount = 0,
}: {
  query: string
  films: CmsBrowseFilm[]
  loading: boolean
  expanded: boolean
  onToggle: () => void
  onOpen: (film: CmsBrowseFilm, adult: boolean, trigger?: HTMLButtonElement) => void
  previewCount: number
  narrow: boolean
  adult?: boolean
  sourceCount?: number
}) {
  const visible = expanded ? films : films.slice(0, previewCount)
  const hasMore = films.length > previewCount
  return (
    <section
      className={`search-cms-section${adult ? ' is-adult' : ''}`}
      aria-label={adult ? '18+ 专区搜索结果' : '在线片源搜索结果'}
    >
      <div className={`search-result-head search-cms-head${adult ? ' is-adult' : ''}`}>
        <div>
          <strong>
            {adult && <span className="cms-adult-pill">18+</span>}
            {adult ? '成人专区' : '在线片源'}
          </strong>
          <span>
            「{query}」
            {loading
              ? ' 正在并行搜索全部采集站，通常 5–10 秒出结果…'
              : adult
                ? ` ${films.length} 部 · 仅限成人`
                : `${sourceCount > 0 ? ` 已搜 ${sourceCount} 个源，` : ' '}已找到 ${films.length} 条`}
          </span>
        </div>
        {loading && <i className="catalog-spinner" aria-hidden="true" />}
      </div>
      {films.length > 0 ? (
        <>
          <div className="catalog-grid search-result-grid home-cms-grid">
            {visible.map((film, index) => {
              const isAdult = adult || Boolean(film.isAdult)
              return (
                <CmsResultCard
                  key={film.key}
                  film={film}
                  index={index}
                  adult={isAdult}
                  onOpen={trigger => onOpen(film, isAdult, trigger)}
                />
              )
            })}
          </div>
          {hasMore && (
            <button
              type="button"
              className={`catalog-more-btn cms-expand-btn${adult ? ' is-adult' : ''}`}
              aria-expanded={expanded}
              onClick={onToggle}
            >
              {adult
                ? expanded
                  ? '收起 18+ 内容'
                  : `展开全部 ${films.length} 部 18+ 内容`
                : expanded
                  ? '收起在线片源'
                  : `展开全部 ${films.length} 部在线片源`}
            </button>
          )}
        </>
      ) : loading ? (
        <div className="catalog-grid search-result-grid" aria-hidden="true">
          {Array.from({ length: narrow ? 4 : 6 }).map((_, index) => (
            <div className="catalog-card cms-result-skeleton" key={index} style={{ ['--i' as string]: index }}>
              <span className="catalog-cover" />
              <span className="cms-skeleton-line" />
              <span className="cms-skeleton-line is-short" />
            </div>
          ))}
        </div>
      ) : null}
    </section>
  )
}

function HomeRailsSkeleton({ narrow }: { narrow: boolean }) {
  const rails = [
    { title: '今晚可看', count: narrow ? 6 : 12 },
    { title: '高分推荐', count: narrow ? 4 : 6 },
    { title: '片源站新上 · 未收录', count: narrow ? 6 : 12 },
  ]
  return (
    <section className="home-rails home-rails-skeleton" aria-busy="true" aria-label="首页片单加载中">
      {rails.map((rail, railIndex) => (
        <div className="home-rail" key={rail.title}>
          <div className="rail-head">
            <div>
              <h3>{rail.title}</h3>
              <p className="home-skeleton-line is-sub" aria-hidden="true" />
            </div>
            <div className="rail-actions">
              <span className="home-skeleton-line is-count" aria-hidden="true" />
            </div>
          </div>
          <div className="catalog-grid rail-grid home-cms-grid" aria-hidden="true">
            {Array.from({ length: rail.count }).map((_, index) => (
              <div className="catalog-card catalog-skeleton-card" key={`${railIndex}-${index}`} style={{ ['--i' as string]: index }}>
                <i className="catalog-skeleton-cover" />
                <div className="catalog-skeleton-body">
                  <i />
                  <i />
                  <i />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </section>
  )
}

function DoubanReview({ review }: { review: DoubanSubject['reviews'][number] }) {
  return (
    <article className="dt-douban-review">
      <div className="dt-douban-review-top">
        <strong>{review.author}</strong>
        {typeof review.rating === 'number' && (
          <span className="db-stars" aria-label={`${review.rating} 星`}>
            {'★'.repeat(Math.max(0, Math.min(5, review.rating)))}
            <em>{'★'.repeat(Math.max(0, 5 - Math.min(5, review.rating)))}</em>
          </span>
        )}
        {review.time && <time>{review.time}</time>}
      </div>
      <p>{review.comment}</p>
    </article>
  )
}

function DoubanDetailBlock({ douban, hasOverview }: { douban: DoubanSubject; hasOverview: boolean }) {
  const reviews = douban.reviews.slice(0, 3)
  const introOnly = !hasOverview && Boolean(douban.intro)
  if (reviews.length === 0 && !introOnly) return null

  return (
    <section className="dt-douban" aria-label="豆瓣短评与资料">
      <div className="dt-douban-head">
        <div>
          <h3>豆瓣短评</h3>
          <p>短评与资料来自豆瓣，只补资料；评分以页面顶部的主源与来源为准。</p>
        </div>
      </div>

      {introOnly && <p className="dt-douban-intro">{douban.intro}</p>}

      {reviews.length > 0 && (
        <div className="dt-douban-reviews">
          <DoubanReview review={reviews[0]} />
          {reviews.length > 1 && (
            <details className="dt-douban-more">
              <summary>还有 {reviews.length - 1} 条短评</summary>
              {reviews.slice(1).map((review, index) => (
                <DoubanReview key={`${review.author}-${index + 1}`} review={review} />
              ))}
            </details>
          )}
        </div>
      )}

      <a className="dt-douban-link" href={douban.url} target="_blank" rel="noreferrer noopener">
        在豆瓣查看完整条目
      </a>
    </section>
  )
}

const MOOD_RULES: Array<{ label: string; re: RegExp }> = [
  { label: '治愈', re: /治愈|温馨|温情|家庭|成长|日常|自然|音乐|萌宠/i },
  { label: '好笑', re: /喜剧|搞笑|幽默|欢乐|笑料|comedy/i },
  { label: '刺激', re: /动作|冒险|惊悚|恐怖|悬疑|犯罪|战争|科幻|灾难|武侠/i },
  { label: '浪漫', re: /爱情|浪漫|恋爱|心动|romance/i },
  { label: '催泪', re: /悲剧|亲情|离别|催泪|绝症|生离死别/i },
]

/** 情侣选片用的轻量氛围标签：只按现有类型/简介/时长做规则映射，不上人工打标。 */
function moodTagsFor(detail: CatalogDetail, episodeCount: number): string[] {
  void episodeCount
  const text = fixCopyText(`${(detail.genres ?? []).join(' ')} ${detail.overview ?? detail.title}`)
  let tags = MOOD_RULES.filter(rule => rule.re.test(text)).map(rule => rule.label)
  const heavy = /恐怖|惊悚|犯罪|战争|血腥|暴力|悬疑/.test(text)
  if (heavy) tags = tags.filter(tag => tag !== '治愈' && tag !== '浪漫' && tag !== '下饭')
  // 「下饭」只给轻松/短篇/纪录综艺，不再因为片长 ≤100 分钟或所有剧集就无脑贴给恐怖片、苦情片。
  const light = /喜剧|搞笑|动画|纪录片|综艺|美食|日常|脱口秀/.test(text)
  if (light) tags.push('下饭')
  if (tags.length === 0) tags.push(detail.mediaType === 'tv' ? '适合追剧' : '适合一起看')
  return [...new Set(tags)].slice(0, 3)
}

function CatalogDetailPanel({
  detail,
  films,
  progress = [],
  douban,
  onPlay,
  onPlaySolo,
  onSaveFilm,
  onOpenFilm,
}: {
  detail: CatalogDetail
  films: Film[]
  progress?: PlaybackProgress[]
  douban: DoubanSubject | null
  onPlay: (film: Film, source?: PlaybackSource) => void
  onPlaySolo?: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
  onOpenFilm: (film: CatalogFilm) => void
}) {
  const local = findLocalFilm(detail, films)
  const catalogWithSources = attachLocalSources(detail, films)
  const localSources = catalogWithSources.localSources ?? []
  const [sourceUrl, setSourceUrl] = useState('')
  const [sourceError, setSourceError] = useState('')
  const [sourceBusy, setSourceBusy] = useState(false)
  // 采集站只回预告片时，顶部大按钮不能再写「选片源，一起看」——点下去只会拿到一条 2 分钟预告。
  const [catalogTrailerOnly, setCatalogTrailerOnly] = useState(false)
  // 采集站没有同名条目、只有相近结果时同理：按钮要说清「这里只有候选」，而不是假装能直接开播。
  const [catalogCandidates, setCatalogCandidates] = useState(0)
  // 全线路实测都不通时，顶部主按钮也必须收回「一起看」的承诺。
  const [catalogAllLinesFailed, setCatalogAllLinesFailed] = useState(false)
  const [catalogRecommendedLine, setCatalogRecommendedLine] = useState('')
  const [catalogRecommendedState, setCatalogRecommendedState] = useState<'clean' | 'unknown' | 'dirty'>('unknown')
  const [catalogEpisodeCount, setCatalogEpisodeCount] = useState(0)
  const [catalogUpdateStatus, setCatalogUpdateStatus] = useState('')
  const [lineGate, setLineGate] = useState<{
    film: Film
    source: PlaybackSource
    risk: LinePlayRisk
    solo: boolean
  } | null>(null)

  const launch = (film: Film, source: PlaybackSource | undefined, solo: boolean) => {
    if (source) {
      const risk = cmsLinePlayRisk(source, film.title)
      if (risk && !isLinePlayAcked(risk.ackKey)) {
        setLineGate({ film, source, risk, solo: solo && Boolean(onPlaySolo) })
        return
      }
    }
    if (solo && onPlaySolo) onPlaySolo(film, source)
    else onPlay(film, source)
  }

  const play = (source?: PlaybackSource, solo = false) => {
    const sourceFilm = source
      ? films.find(film => sourcesOf(film).some(candidate => candidate.id === source.id))
      : undefined
    const film = sourceFilm ?? local ?? catalogToFilm(catalogWithSources, source)
    launch(film, source, solo)
  }

  const submitSource = async (event: FormEvent) => {
    event.preventDefault()
    const rawUrl = sourceUrl.trim()
    if (!rawUrl) {
      setSourceError('先填写播放地址')
      return
    }
    const parsed = parseHttpUrl(rawUrl)
    if (!parsed) {
      setSourceError('链接格式不对，需要以 http:// 或 https:// 开头的直链')
      return
    }
    if (isCmsApi(parsed)) {
      setSourceError('不支持这类 CMS 采集 / 解析接口，只接受直接的 MP4 / m3u8 地址')
      return
    }

    const normalized = parsed.toString()
    const base = local ?? catalogToFilm(catalogWithSources)
    const baseSources = local ? sourcesOf(local) : []
    const existing = baseSources.find(source => source.url === normalized)
    if (existing) {
      setSourceUrl('')
      setSourceError('')
      onPlay(base, existing)
      return
    }

    const now = Date.now()
    const source: PlaybackSource = {
      id: makeId('source'),
      filmId: base.id,
      name: sourceNameFromUrl(parsed),
      url: normalized,
      type: inferSourceKind(normalized),
      priority: baseSources.length,
      favorite: false,
      createdAt: now,
      updatedAt: now,
      lastCheckStatus: 'unknown',
    }
    const nextSources = [...baseSources, source]
    const defaultSourceId =
      base.defaultSourceId && baseSources.some(item => item.id === base.defaultSourceId)
        ? base.defaultSourceId
        : source.id
    const defaultUrl = nextSources.find(item => item.id === defaultSourceId)?.url ?? normalized
    const nextFilm: Film = {
      ...base,
      url: defaultUrl,
      license: local ? base.license : '我的片源',
      note: '已添加播放源',
      sources: nextSources,
      defaultSourceId,
      updatedAt: now,
    }

    setSourceBusy(true)
    setSourceError('')
    try {
      const saved = await onSaveFilm(nextFilm)
      setSourceUrl('')
      launch(saved, source, false)
    } catch (err) {
      setSourceError(friendlyStorageError(err, '片源保存失败，未开始播放'))
    } finally {
      setSourceBusy(false)
    }
  }

  const sortedLocal = sortedSources(localSources)
  // 采集站线路可能带着旧 cmsEpisode（上一集）或旧线序，不能再由顶部主按钮直接绕过 CmsSources 的默认集与线路确认。
  // 顶部主按钮只负责本机/手动直链，采集站线路统一交给下方 CmsSources 的真按钮。
  const localOnlySources = sortedLocal.filter(source => !parseCmsSourceId(source.id))
  // 上次在这台设备真出过帧的线路优先，剩下的才按健康/画质排序。
  const rememberedLine = local ? lastLineOf(local.id) : null
  const rememberedSource = rememberedLine ? localOnlySources.find(source => source.id === rememberedLine) : undefined
  // 上次看过的线后来被锁/判坏，就别再让它当默认按钮：跳过它，优先选本机还能用的线。
  // 1.9.19：超时/被源站拒的本机片源不能挂「和 TA 一起看」的假按钮；没有可用线就不给 primarySource。
  const primarySource =
    (rememberedSource && sourceUsableOnThisDevice(rememberedSource) ? rememberedSource : undefined) ??
    localOnlySources.find(sourceUsableOnThisDevice)
  const sourceAnchorRef = useRef<HTMLDivElement>(null)
  // 顶部大按钮和片源区那颗真按钮之间只隔一次点击：没有本地片源时直接顶上真按钮，
  // 别再让用户「点一下 → 页面滚一下 → 再点一次」。
  const cmsGoRef = useRef<HTMLButtonElement | null>(null)
  const cmsSoloGoRef = useRef<HTMLButtonElement | null>(null)
  const heroPlayRef = useRef<HTMLButtonElement>(null)
  const [showStickyPlay, setShowStickyPlay] = useState(false)
  const jumpToSources = (focusCandidate = false) => {
    sourceAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    if (!focusCandidate) return
    // 只有相近结果时，「滚过去」还不够明确：把第一个候选顶到视线里，键盘/读屏也能直接落在它上面。
    window.setTimeout(() => {
      const first = sourceAnchorRef.current?.querySelector<HTMLButtonElement>('.cms-other-item')
      first?.focus({ preventScroll: true })
    }, 260)
  }
  const handlePrimaryPlay = () => {
    if (primarySource) {
      play(primarySource)
      return
    }
    // 在线片源已经在下面备好了：一次点击直接开局。
    const go = cmsGoRef.current
    if (go && !go.disabled) {
      go.click()
      return
    }
    // 源还在路上或这条线路没地址：滚下去，让人看见「正在打开 / 暂无片源」的真实状态。
    // 只有相近结果时连候选一起点亮，别让人滚到底还找不到该点哪个。
    jumpToSources(catalogCandidates > 0)
  }
  const handleSoloPlay = () => {
    if (!onPlaySolo) return
    if (primarySource) {
      play(primarySource, true)
      return
    }
    const go = cmsSoloGoRef.current
    if (go && !go.disabled) {
      go.click()
      return
    }
    jumpToSources(catalogCandidates > 0)
  }
  const confirmLineGate = (remember: boolean) => {
    if (!lineGate) return
    const { film, source, risk, solo } = lineGate
    if (remember) ackLinePlay(risk.ackKey)
    setLineGate(null)
    if (solo && onPlaySolo) onPlaySolo(film, source)
    else onPlay(film, source)
  }
  const switchLineFromGate = () => {
    if (!lineGate) return
    const { source } = lineGate
    // 用户选「换一条线路」只是离开当前线，不能把当前线记成已确认；只有「继续播放」才记住。
    setLineGate(null)
    window.setTimeout(() => {
      sourceAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      const currentLine = parseCmsSourceId(source.id)?.lineId
      const chips = Array.from(sourceAnchorRef.current?.querySelectorAll<HTMLButtonElement>('.cms-line-chip') ?? [])
      const next =
        chips.find(chip => chip.dataset.lineId !== currentLine && !chip.disabled) ??
        chips.find(chip => chip.getAttribute('aria-checked') !== 'true' && !chip.disabled)
      if (next) next.focus({ preventScroll: true })
      else sourceAnchorRef.current?.querySelector<HTMLButtonElement>('.cms-src-more')?.focus({ preventScroll: true })
    }, 0)
  }
  const primaryLabel = primarySource
    ? '和 TA 一起看'
    : catalogAllLinesFailed
      ? '本片线路都播不了 · 换一部'
      : catalogTrailerOnly
        ? '看预告片 · 一起看'
        : catalogCandidates > 0
          ? `本片暂无片源 · 看 ${catalogCandidates} 条相近`
          : catalogRecommendedLine
            ? '和 TA 一起看（推荐线路）'
            : '选片源，一起看'
  // 手机详情页很长：顶部主按钮滚出视野后，底部浮出一条同动作的毛玻璃条。
  // 不是第二套操作，只是把人已经在找的按钮留在手边；回到顶部就收起。
  useEffect(() => {
    const button = heroPlayRef.current
    const scroller = button?.closest('.dt-page') as HTMLElement | null
    if (!button || !scroller) return
    const sync = () => {
      const rect = button.getBoundingClientRect()
      setShowStickyPlay(rect.bottom < 60 && scroller.scrollTop > 80)
    }
    sync()
    scroller.addEventListener('scroll', sync, { passive: true })
    window.addEventListener('resize', sync)
    return () => {
      scroller.removeEventListener('scroll', sync)
      window.removeEventListener('resize', sync)
    }
  }, [detail.id])
  // 固定引用，CmsSources 的同步 effect 才不会每次渲染都重跑。
  const handleCatalogState = useCallback(
    (next: {
      trailerOnly: boolean
      unmatchedCount: number
      allLinesFailed?: boolean
      recommendedLineName?: string
      recommendedLineClean?: boolean
      recommendedLineState?: 'clean' | 'unknown' | 'dirty'
      episodeCount?: number
      updateStatus?: string
    }) => {
      setCatalogTrailerOnly(next.trailerOnly)
      setCatalogCandidates(next.unmatchedCount)
      setCatalogAllLinesFailed(Boolean(next.allLinesFailed))
      setCatalogRecommendedLine(next.recommendedLineName ?? '')
      setCatalogRecommendedState(next.recommendedLineState ?? (next.recommendedLineClean ? 'clean' : 'unknown'))
      setCatalogEpisodeCount(next.episodeCount ?? 0)
      setCatalogUpdateStatus(next.updateStatus ?? '')
    },
    [],
  )
  // 全站一个权威分：直接读聚合实体上的主源（TMDB 主档，TMDB 无可靠分才回退豆瓣并标来源）。
  // 不再用详情页异步补拉的豆瓣资料覆盖，避免卡片 TMDB 8.4 / 详情豆瓣 7.9 同片不同分。
  const canonicalRating = canonicalRatingFrom(detail)
  const primaryRating = canonicalRating
    ? { source: canonicalRating.label, value: canonicalRating.value.toFixed(1) }
    : null
  const seasonEpisodeCount = (detail.seasons ?? []).reduce(
    (max, season) => Math.max(max, season.episodeCount || 0),
    0,
  )
  const totalEpisodeCount = catalogEpisodeCount || seasonEpisodeCount
  const isMovieDetail = detail.mediaType === 'movie' || detail.category === '电影'
  const formatLabel = isMovieDetail ? '电影' : detail.mediaType === 'tv' ? '剧集' : detail.category || '剧集'
  const episodeStatusLabel =
    !isMovieDetail && totalEpisodeCount > 1 ? catalogUpdateStatus || `全 ${totalEpisodeCount} 集` : ''
  const durationLabel =
    detail.runtime && detail.runtime > 0
      ? `${detail.runtime} 分钟`
      : episodeStatusLabel || (isMovieDetail ? '电影' : '时长未知')
  const moodTags = moodTagsFor(detail, totalEpisodeCount)
  const savedLocally = Boolean(local || localSources.length > 0)
  // 长简介默认收三行，和影牛一样给「更多」；展开只是解掉行数限制，不重新拉数据。
  const [overviewOpen, setOverviewOpen] = useState(false)
  const overviewText = (detail.overview ?? '').trim()
  const isCmsDetail = detail.provider === 'cms'
  const overviewIsLabel =
    isCmsDetail &&
    overviewText.length > 0 &&
    overviewText.length <= 16 &&
    /^(正片|HD|超清|高清|蓝光|全集|完结|已完结|更新至|第\s*\d+\s*集|TC|TS|抢先)/i.test(overviewText)
  const showOverview = Boolean(overviewText) && !overviewIsLabel
  const overviewLong = overviewText.length > 96

  const isAdultDetail = isCmsDetail && Boolean(detail.isAdult)
  const heroArt = detail.backdrop ?? (isCmsDetail ? detail.poster : undefined)

  const hasAsideFacts = Boolean(
    detail.director ||
      (detail.cast && detail.cast.length > 0) ||
      detail.region ||
      detail.releaseDate ||
      detail.seasons?.some(season => season.seasonNumber > 0) ||
      (detail.availability && detail.availability.length > 0),
  )

  return (
    <section className="dt">
      <div className={`dt-hero${isCmsDetail ? ' is-cms' : ''}${isAdultDetail ? ' is-adult' : ''}`}>
        {heroArt && (
          <img
            className="dt-hero-img"
            src={posterSrc(heroArt, isCmsDetail ? undefined : 'w1280')}
            srcSet={isCmsDetail ? undefined : posterSrcSet(heroArt, ['w780', 'w1280'])}
            sizes="100vw"
            alt=""
            decoding="async"
            fetchPriority="high"
          />
        )}
        <div className="dt-hero-fade" aria-hidden="true" />
        <div className="dt-hero-inner">
          <div className="dt-hero-copy">
            <div className="dt-hero-lead">
              {detail.poster && (
                <div className="dt-poster-mobile" aria-hidden="true">
                  <img
                    src={posterSrc(detail.poster, 'w342')}
                    alt=""
                    decoding="async"
                    fetchPriority="high"
                  />
                </div>
              )}
              <div className="dt-hero-heading">
                <p className={`dt-kicker${isAdultDetail ? ' is-adult' : ''}`}>
                  {isCmsDetail
                    ? isAdultDetail
                      ? '18+ 专区 · 在线片源'
                      : '在线片源 · 全网聚合'
                    : `${detail.mediaType === 'tv' ? '剧集' : '电影'} · TMDB`}
                </p>
                <h1 className="dt-title">{detail.title}</h1>
                {detail.originalTitle && detail.originalTitle !== detail.title && (
                  <p className="dt-original">{detail.originalTitle}</p>
                )}
                <p className="dt-meta">
                  {primaryRating ? (
                    <span className={`dt-score${primaryRating.source === '豆瓣' ? ' is-douban' : ' is-tmdb'}`}>
                      {primaryRating.source} {primaryRating.value}
                    </span>
                  ) : null}
                  {detail.year ? <span data-slot="year">{detail.year}</span> : null}
                  <span data-slot="format">{formatLabel}</span>
                  {detail.region ? <span data-slot="region">{detail.region}</span> : null}
                  {detail.genres && detail.genres.length > 0 ? (
                    <span data-slot="genre">{detail.genres.slice(0, 3).map(fixCopyText).join(' / ')}</span>
                  ) : null}
                  {episodeStatusLabel ? <span data-slot="episode">{episodeStatusLabel}</span> : null}
                  {isMovieDetail && detail.runtime && detail.runtime > 0 ? <span data-slot="duration">{durationLabel}</span> : null}
                  {localSources.length > 0 ? <span data-slot="sources">{localSources.length} 个本机片源</span> : null}
                </p>
                <div className="dt-moods" aria-label="氛围标签">
                  {moodTags.map(tag => (
                    <span key={tag} className="dt-mood">
                      {tag}
                    </span>
                  ))}
                </div>
                <p className="dt-couple-hint">
                  适合一起看 · {durationLabel}
                  {moodTags.length > 0 ? ` · ${moodTags.join(' / ')}` : ''}
                  {savedLocally ? ' · 你已收藏' : ' · 还没收藏'}
                </p>
              </div>
            </div>
            <div className="dt-actions">
              <button
                ref={heroPlayRef}
                className="dt-play"
                type="button"
                onClick={handlePrimaryPlay}
                title={
                  catalogRecommendedLine
                    ? `推荐线路：${catalogRecommendedLine}${catalogRecommendedState === 'clean' ? ' · 已验证' : catalogRecommendedState === 'dirty' ? ' · 仅有脏线可用（可能有推广水印）' : ' · 未抽检'}`
                    : undefined
                }
              >
                <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
                  <path d="M7.6 4.6 19.4 12 7.6 19.4z" fill="currentColor" />
                </svg>
                {primaryLabel}
              </button>
              {onPlaySolo && (
                <button className="dt-play is-solo" type="button" onClick={handleSoloPlay}>
                  自己先看
                </button>
              )}
              {catalogRecommendedLine && (
                <span className={`dt-line-hint${catalogRecommendedState === 'clean' ? ' is-clean' : catalogRecommendedState === 'dirty' ? ' is-dirty' : ' is-unknown'}`}>
                  推荐线路 · {catalogRecommendedLine}
                  {catalogRecommendedState === 'clean' ? ' · 已验证' : catalogRecommendedState === 'dirty' ? ' · 可能有推广水印' : ' · 未抽检'}
                </span>
              )}
            </div>
            {showOverview && (
              <div className="dt-overview-wrap">
                <p className={`dt-overview ${overviewLong && !overviewOpen ? 'is-clamped' : ''}`}>{overviewText}</p>
                {overviewLong && (
                  <button className="dt-more" type="button" onClick={() => setOverviewOpen(value => !value)}>
                    {overviewOpen ? '收起' : '更多'}
                  </button>
                )}
              </div>
            )}
        
          </div>
          {detail.poster && (
            <aside className="dt-poster" aria-hidden="true">
              <div className="dt-poster-card">
                <img
                  src={posterSrc(detail.poster, 'w500')}
                  srcSet={posterSrcSet(detail.poster, ['w342', 'w500', 'w780'])}
                  sizes="(max-width: 900px) 0px, 300px"
                  alt=""
                  decoding="async"
                />
              </div>
            </aside>
          )}
        </div>
      </div>

      <div className="dt-body">
        <div className="dt-main" ref={sourceAnchorRef} data-reveal="block">
          <CmsSources
            title={detail.sourceTitle || detail.title}
            year={detail.year}
            progress={progress}
            onPlay={(film, source) => launch(film, source, false)}
            onPlaySolo={onPlaySolo ? (film, source) => launch(film, source, true) : undefined}
            onSaveFilm={onSaveFilm}
            onCatalogState={handleCatalogState}
            goButtonRef={cmsGoRef}
            goSoloButtonRef={cmsSoloGoRef}
          />

          {localSources.length > 0 && (
            <>
              <div className="catalog-source-head dt-source-head">
                <div>
                  <h3>本机片源</h3>
                </div>
                <span className="catalog-source-count">{localSources.length} 个</span>
              </div>
              <div className="catalog-source-list">
                {sortedLocal.map(source => {
                  const labels = localSourceLineLabels(source, detail.sourceTitle || detail.title)
                  const blocked = labels.speed.tone === 'bad' || labels.speed.tone === 'locked'
                  return (
                    <div className={`catalog-source-row${blocked ? ' is-blocked' : ''}`} key={source.id}>
                      <div className="catalog-source-info">
                        <strong>
                          {source.name}
                          {local?.defaultSourceId === source.id && <em>默认</em>}
                        </strong>
                        <span className="catalog-source-meta">{sourceMetaLabel(source)}</span>
                        <span className="catalog-source-health">
                          <em className={`catalog-source-tag is-${labels.trust === '已验证' ? 'clean' : labels.trust === '未抽检' ? 'unknown' : 'dirty'}`}>{labels.trust}</em>
                          <em className={`catalog-source-speed is-${labels.speed.tone}`}>{labels.speed.text}</em>
                        </span>
                        {blocked && (
                          <span className="catalog-source-blocked" role="note">
                            该片源{labels.speed.text}，暂不可播，换一条线路或重新检测后再试
                          </span>
                        )}
                      </div>
                      <div className="catalog-source-actions">
                        <button
                          className="catalog-play"
                          type="button"
                          disabled={blocked}
                          title={blocked ? `该片源${labels.speed.text}，暂不可播` : undefined}
                          onClick={() => play(source)}
                        >
                          和 TA 一起看
                        </button>
                        {onPlaySolo && (
                          <button
                            className="catalog-play is-solo"
                            type="button"
                            disabled={blocked}
                            title={blocked ? `该片源${labels.speed.text}，暂不可播` : undefined}
                            onClick={() => play(source, true)}
                          >
                            自己看
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}

          {douban && <DoubanDetailBlock douban={douban} hasOverview={Boolean(detail.overview?.trim())} />}

          <details className="catalog-source-compose">
            <summary>{localSources.length > 0 ? '手动添加另一个播放源' : '手动添加播放源'}</summary>
            <p className="catalog-hint">MP4 / HLS 直链。保存后会直接建房开始播放。</p>
            <form className="catalog-source-form" onSubmit={submitSource}>
              <input
                value={sourceUrl}
                onChange={event => {
                  setSourceUrl(event.target.value)
                  if (sourceError) setSourceError('')
                }}
                placeholder="https://your-cdn.com/movie.mp4 或 .m3u8"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                aria-label="播放地址"
              />
              <button className="primary catalog-source-submit" type="submit" disabled={sourceBusy || !sourceUrl.trim()}>
                {sourceBusy ? '正在创建…' : '和 TA 一起看'}
              </button>
            </form>
            {sourceError && <p className="form-error" role="alert">{sourceError}<button type="button" className="ghost" onClick={() => window.location.reload()}>刷新重试</button></p>}
          </details>
        </div>

        {hasAsideFacts && (
        <aside className="dt-aside" data-reveal="block" data-reveal-delay="1">
          <h4>信息</h4>
          <dl className="dt-facts">
            {detail.director ? (
              <div>
                <dt>导演</dt>
                <dd>{detail.director}</dd>
              </div>
            ) : null}
            {detail.cast && detail.cast.length > 0 ? (
              <div>
                <dt>主演</dt>
                <dd>{detail.cast.slice(0, 3).map(member => member.name).join(' / ')}</dd>
              </div>
            ) : null}
            {detail.region ? (
              <div>
                <dt>地区</dt>
                <dd>{regionLabel(detail.region)}</dd>
              </div>
            ) : null}
            {detail.releaseDate ? (
              <div>
                <dt>上映</dt>
                <dd>{detail.releaseDate}</dd>
              </div>
            ) : null}
            {detail.seasons && detail.seasons.length > 0 ? (
              <div>
                <dt>季</dt>
                <dd>{detail.seasons.filter(season => season.seasonNumber > 0).length} 季</dd>
              </div>
            ) : null}
          </dl>

          {detail.availability && detail.availability.length > 0 && (
            <div className="dt-offers">
              <h4>官方观看平台</h4>
              <p className="catalog-hint">只作平台信息，不会当作站内播放源。</p>
              <div className="catalog-offers">
                {detail.availability.map(offer =>
                  offer.url ? (
                    <a
                      className="catalog-offer"
                      href={offer.url}
                      key={`${offer.providerId}-${offer.offerType}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {offer.logo && <img src={posterSrc(tmdbImage(offer.logo, 'w342'))} alt="" loading="lazy" decoding="async" />}
                      <span>{offer.providerName}</span>
                      <em>{offerLabel(offer.offerType)}</em>
                    </a>
                  ) : (
                    <span className="catalog-offer" key={`${offer.providerId}-${offer.offerType}`}>
                      {offer.logo && <img src={posterSrc(tmdbImage(offer.logo, 'w342'))} alt="" loading="lazy" decoding="async" />}
                      <span>{offer.providerName}</span>
                      <em>{offerLabel(offer.offerType)}</em>
                    </span>
                  ),
                )}
              </div>
            </div>
          )}
        </aside>
        )}
      </div>

      {(detail.cast?.length || detail.recommendations?.length) && (
        <div className="dt-rails">
          {detail.cast && detail.cast.length > 0 && (
            <section className="dt-rail" aria-label="演职员" data-reveal="block">
              <div className="dt-rail-head">
                <h3>演职员</h3>
                <span>{detail.cast.length} 位</span>
              </div>
              <div className="dt-rail-track">
                {detail.cast.slice(0, 12).map(member => (
                  <div className="dt-person" key={member.id}>
                    {member.profile ? (
                      <img
                        src={posterSrc(tmdbImage(member.profile, 'w185'))}
                        width={185}
                        height={278}
                        alt=""
                        loading="lazy"
                        decoding="async"
                      />
                    ) : (
                      <span className="dt-cast-fallback">{member.name.slice(0, 1)}</span>
                    )}
                    <strong>{member.name}</strong>
                    {member.character && <em>{member.character}</em>}
                  </div>
                ))}
              </div>
            </section>
          )}

          {detail.recommendations && detail.recommendations.length > 0 && (
            <section className="dt-rail" aria-label="相似影片" data-reveal="block">
              <div className="dt-rail-head">
                <h3>相似影片</h3>
                <span>点开直接换片</span>
              </div>
              <div className="dt-rail-track">
                {detail.recommendations.map(film => (
                  <button
                    className="dt-rec"
                    type="button"
                    key={film.id}
                    onClick={() => onOpenFilm(film)}
                  >
                    {film.poster ? (
                      <img
                        src={posterSrc(tmdbImage(film.poster, 'w342'))}
                        width={342}
                        height={513}
                        alt=""
                        loading="lazy"
                        decoding="async"
                      />
                    ) : (
                      <span className="dt-rec-fallback">{film.title.slice(0, 1)}</span>
                    )}
                    <strong>{film.title}</strong>
                    <em>
                      {[film.year, film.voteAverage ? film.voteAverage.toFixed(1) : ''].filter(Boolean).join(' · ') || '—'}
                    </em>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      <div
        className={`dt-mobile-cta${showStickyPlay ? ' is-visible' : ''}`}
        aria-hidden={!showStickyPlay || undefined}
        inert={!showStickyPlay || undefined}
      >
        <span className="dt-mobile-cta-title">{detail.title}</span>
        <button
          type="button"
          className="dt-mobile-cta-play"
          onClick={handlePrimaryPlay}
          aria-label={primaryLabel}
        >
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
            <path d="M7.6 4.6 19.4 12 7.6 19.4z" fill="currentColor" />
          </svg>
          <span>{primaryLabel}</span>
        </button>
        {onPlaySolo && (
          <button
            type="button"
            className="dt-mobile-cta-solo"
            onClick={handleSoloPlay}
            aria-label="自己先看"
          >
            自己先看
          </button>
        )}
      </div>
      {lineGate && (
        <LineGateDialog
          sourceName={lineGate.risk.sourceName}
          cleanliness={lineGate.risk.cleanliness}
          onConfirm={confirmLineGate}
          onSwitch={switchLineFromGate}
          onClose={() => setLineGate(null)}
        />
      )}
    </section>
  )
}

function CatalogDetailModal({
  detail,
  films,
  progress = [],
  douban,
  onPlay,
  onPlaySolo,
  onSaveFilm,
  onOpenFilm,
  onClose,
  closing = false,
  status,
  detailError,
  onRetry,
}: {
  detail: CatalogDetail
  films: Film[]
  progress?: PlaybackProgress[]
  douban: DoubanSubject | null
  onPlay: (film: Film, source?: PlaybackSource) => void
  onPlaySolo?: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
  onOpenFilm: (film: CatalogFilm) => void
  onClose: () => void
  /** 关闭过渡：先挂 is-closing 播完退场，再由父级卸载。 */
  closing?: boolean
  status: 'loading' | 'ready' | 'error'
  detailError: string
  onRetry: () => void
}) {
  const pageRef = useRef<HTMLDivElement>(null)
  const [topbarSolid, setTopbarSolid] = useState(false)

  useEffect(() => {
    const rootEl = pageRef.current
    const syncTopbar = () => setTopbarSolid((rootEl?.scrollTop ?? 0) > 120)
    rootEl?.addEventListener('scroll', syncTopbar, { passive: true })
    syncTopbar()
    return () => rootEl?.removeEventListener('scroll', syncTopbar)
  }, [])

  return (
    <Dialog.Root open onOpenChange={next => { if (!next) onClose() }}>
      <Dialog.Portal>
        <Dialog.Content
          className={`dt-page${closing ? ' is-closing' : ''}`}
          aria-label={`${detail.title} 详情`}
          ref={pageRef}
        >
          <Dialog.Title className="sr-only">{detail.title} 详情</Dialog.Title>
          <Dialog.Description className="sr-only">影片详情与在线片源选择</Dialog.Description>
      <header className={`dt-topbar${topbarSolid ? ' is-scrolled' : ''}`}>
        <button className="dt-back" type="button" onClick={onClose} aria-label="返回首页">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M15 5 8 12l7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          返回
        </button>
        <span className="dt-topbar-title" aria-hidden={!topbarSolid}>{detail.title}</span>
        <span className="dt-brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" width="14" height="14">
              <rect x="4" y="7" width="18" height="13" rx="3" fill="currentColor" opacity=".9" />
              <rect x="20" y="13" width="8" height="12" rx="3" fill="currentColor" opacity=".55" />
              <circle cx="9" cy="13.5" r="1.6" fill="var(--bg-0)" />
              <circle cx="17" cy="13.5" r="1.6" fill="var(--bg-0)" />
            </svg>
          </span>
          一起看
          <span className="dt-brand-en" aria-hidden="true">ONLY US</span>
        </span>
      </header>

      <div className="dt-page-body" aria-busy={status === 'loading'}>
        {status === 'loading' && (
          <p className="catalog-detail-state is-loading" role="status">
            <i className="catalog-spinner" aria-hidden="true" />
            正在补全简介、演员和平台信息；填播放源和创建房间可以先用。
          </p>
        )}
        {status === 'error' && (
          <div className="catalog-detail-state is-error" role="alert">
            <span>详情资料加载失败：{detailError}。仍可填写播放源并创建房间。</span>
            <button type="button" onClick={onRetry}>重试读取详情</button>
          </div>
        )}
        <CatalogDetailPanel detail={detail} films={films} progress={progress} douban={douban} onPlay={onPlay} onPlaySolo={onPlaySolo} onSaveFilm={onSaveFilm} onOpenFilm={onOpenFilm} />
      </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function DetailStateDialog({
  kind,
  error,
  onClose,
}: {
  kind: 'loading' | 'error'
  error?: string
  onClose: () => void
}) {
  const loading = kind === 'loading'
  return (
    <Dialog.Root open onOpenChange={next => { if (!next) onClose() }}>
      <Dialog.Portal>
        <Dialog.Content className="dt-page dt-page-state" aria-label={loading ? '正在打开影片详情' : '影片详情打不开'}>
          <Dialog.Title className="sr-only">{loading ? '正在打开影片详情' : '影片详情打不开'}</Dialog.Title>
          <Dialog.Description className="sr-only">正在读取影片资料</Dialog.Description>
      <header className="dt-topbar">
        <button className="dt-back" type="button" onClick={onClose} aria-label="返回首页">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M15 5 8 12l7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          返回
        </button>
      </header>
      <div className="dt-page-body">
        {loading ? (
          <div className="dt-deep-state" role="status">
            <i className="catalog-spinner" aria-hidden="true" />
            <strong>正在打开这部片…</strong>
            <span>第一次打开要拉一次资料，之后秒开。</span>
          </div>
        ) : (
          <div className="dt-deep-state is-error" role="alert">
            <strong>这条链接打不开</strong>
            <span>{error}</span>
            <button type="button" className="dt-deep-home" onClick={onClose}>回首页挑片</button>
          </div>
        )}
      </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

// 首页分类：「全部」回到周热门，其余走 TMDB discover；标签必须命中后端白名单类型名。
const GENRE_TAGS = ['全部', '动作', '喜剧', '科幻', '剧情', '爱情', '悬疑', '动画', '奇幻', '冒险']
const HOME_CATEGORIES = ['全部', '电影', '剧集', '综艺', '动漫'] as const
const HOME_GENRES = ['动作', '喜剧', '科幻', '剧情', '爱情', '悬疑', '动画', '奇幻', '冒险', '犯罪', '惊悚', '恐怖', '战争', '家庭', '历史', '音乐', '纪录片']
const HOME_MOODS = ['治愈', '好笑', '刺激', '催泪'] as const

type HomeCategory = (typeof HOME_CATEGORIES)[number]
type HomeDuration = '全部' | 'short' | 'episode'

function readHomeFilters(): { category: HomeCategory; genre: string; mood: string; duration: HomeDuration } {
  if (typeof window === 'undefined') return { category: '全部', genre: '全部', mood: '全部', duration: '全部' }
  const params = new URLSearchParams(window.location.search)
  const category = params.get('cat') ?? '全部'
  const genre = params.get('genre') ?? '全部'
  const mood = params.get('mood') ?? '全部'
  const duration = params.get('dur') ?? '全部'
  return {
    category: (HOME_CATEGORIES as readonly string[]).includes(category) ? (category as HomeCategory) : '全部',
    genre: genre === '全部' || HOME_GENRES.includes(genre) ? genre : '全部',
    mood: mood === '全部' || (HOME_MOODS as readonly string[]).includes(mood) ? mood : '全部',
    duration: duration === 'short' || duration === 'episode' ? duration : '全部',
  }
}

function syncHomeFilterUrl(filters: { category: string; genre: string; mood: string; duration: string }): void {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  const set = (key: string, value: string, empty: string) => {
    if (!value || value === empty) url.searchParams.delete(key)
    else url.searchParams.set(key, value)
  }
  set('cat', filters.category, '全部')
  set('genre', filters.genre, '全部')
  set('mood', filters.mood, '全部')
  set('dur', filters.duration, '全部')
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
}

/** 翻页只追加新片，TMDB 同一页里偶尔会有重复 id，别让同一张卡出现两次。 */
function mergeCatalog(prev: CatalogFilm[], next: CatalogFilm[]): CatalogFilm[] {
  if (next.length === 0) return prev
  const seen = new Set(prev.map(item => item.id))
  const merged = [...prev]
  for (const item of next) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }
  return merged
}

const SUGGEST_LIMIT = 6
const SUGGEST_DEBOUNCE_MS = 150

/** 单个中文输入就有意义；拉丁字母等至少两个字符再发联想，避免一键触发一堆无关结果。 */
function shouldSuggestRemotely(value: string): boolean {
  const text = value.trim()
  if (!text) return false
  return text.length >= 2 || /[\u3400-\u9fff]/.test(text)
}

function suggestionMeta(item: CatalogFilm): string {
  return [
    item.mediaType === 'tv' ? '剧集' : '电影',
    item.year,
    item.voteAverage ? `★ ${item.voteAverage.toFixed(1)}` : '',
  ].filter(Boolean).join(' · ')
}

const SEARCH_ALIASES: Record<string, string> = {
  '你的名子': '你的名字', '你的明字': '你的名字', '你的名字。': '你的名字',
  '吞嗜星空': '吞噬星空', '吞噬心空': '吞噬星空', '斗破苍穷': '斗破苍穹',
  '凡仁修仙传': '凡人修仙传', '凡人修先传': '凡人修仙传', '遮天蔽日': '遮天',
  '庆余连': '庆余年', '狂飙1': '狂飙', '流浪地求': '流浪地球', '满江红2': '满江红',
}

function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）\[\]【】_/|]+/g, '')
}

function editDistanceAtMost(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i += 1) {
    let last = i
    for (let j = 1; j <= b.length; j += 1) {
      const temp = prev[j]
      prev[j] = Math.min(prev[j] + 1, last + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      last = temp
    }
    if (prev[b.length] <= max && i === a.length) return true
  }
  return prev[b.length] <= max
}

function isSubsequence(short: string, long: string): boolean {
  let i = 0
  for (const ch of long) {
    if (ch === short[i]) i += 1
    if (i >= short.length) return true
  }
  return false
}

/** 空态兜底：简称、错别字、常见别名都给出可点的片名建议，不让用户对着空面板猜。 */
function fuzzyTitleSuggestions(query: string, titles: string[]): string[] {
  const raw = query.trim()
  const key = normalizeSearchText(raw)
  if (!key) return []
  const out: string[] = []
  const add = (title: string) => {
    if (!title || out.includes(title) || titles.length > 0 && normalizeSearchText(title) === key) return
    out.push(title)
  }
  const alias = SEARCH_ALIASES[raw] ?? SEARCH_ALIASES[key]
  if (alias) {
    for (const title of titles) if (normalizeSearchText(title).includes(normalizeSearchText(alias))) add(title)
    if (out.length === 0) add(alias)
  }
  const maxDistance = key.length >= 6 ? 2 : key.length >= 3 ? 1 : 0
  for (const title of titles) {
    const norm = normalizeSearchText(title)
    if (!norm) continue
    if (norm.includes(key) || (key.length >= 2 && norm.length <= 18 && isSubsequence(key, norm))) add(title)
    else if (maxDistance > 0 && norm.length <= 16 && editDistanceAtMost(key, norm, maxDistance)) add(title)
    if (out.length >= 4) break
  }
  return out.slice(0, 4)
}

/** 采集站摘要 → 首页/轨道用的目录条目；没有 TMDB 身份，点开走本地详情再查片源线路。 */
function cmsBrowseToCatalog(film: CmsBrowseFilm): CatalogFilm {
  return {
    id: `cms-${film.key}`,
    provider: 'cms',
    tmdbId: film.tmdbId ?? 0,
    mediaType: film.tmdbMediaType ?? (film.category === '电影' ? 'movie' : film.category === '剧集' || film.category === '综艺' || film.category === '动漫' ? 'tv' : film.episodeCount > 1 ? 'tv' : 'movie'),
    title: film.name,
    year: Number(film.year) || undefined,
    poster: film.poster || undefined,
    backdrop: film.backdrop || undefined,
    genres: film.genres && film.genres.length > 0 ? film.genres.map(item => fixCopyText(item)) : undefined,
    overview: film.overview || undefined,
    runtime: film.runtime || undefined,
    // 只展示聚合实体的固定主源评分（TMDB 优先，缺可靠 TMDB 分时回退豆瓣并标来源）。
    ...(() => {
      const rating = canonicalRatingFrom(film)
      return rating
        ? { voteAverage: rating.value, voteSource: rating.source }
        : { voteSource: 'none' as const }
    })(),
    ...(film.verifiedBy ? { verifiedBy: film.verifiedBy } : {}),
    ...(film.region ? { region: film.region } : {}),
    rawType: film.type ? fixCopyText(film.type) : undefined,
    sourceTitle: film.sourceTitle || undefined,
    posterHd: Boolean(film.posterHd),
    category: film.category,
    moods: film.moods,
    lineCount: film.lineCount,
    episodeCount: film.episodeCount,
    ...(film.isAdult ? { isAdult: true } : {}),
  }
}

/** 首页去重键：忽略标点与国语/粤语、片名尾部年份这类同剧变体。 */
function homeSeasonNumber(raw: string): string {
  if (/^\d+$/.test(raw)) return raw
  const digit: Record<string, string> = { 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 两: '2' }
  if (raw === '十') return '10'
  if (raw.includes('十')) {
    const [tens, ones] = raw.split('十')
    return `${tens ? digit[tens] ?? '' : '1'}${ones ? digit[ones] ?? '' : '0'}`
  }
  return digit[raw] ?? raw
}

function homeTitleKey(name: string): string {
  return name
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '')
    .toLowerCase()
    .replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）[\]【】_/|]+/g, '')
    .replace(/(?:完结季|完结篇|完结版|完结|大结局|全集|合集|完整版|未删减版)$/u, '')
    .replace(/第([一二三四五六七八九十两]+|\d+)季$/u, (_, raw: string) => homeSeasonNumber(raw))
    .replace(/^(.{2,}?)(?:国语|粤语|普通话|原声版?)$/u, '$1')
    .replace(/^(.{2,}?)(?:19|20)\d{2}$/u, '$1')
    .replace(/^(?:电视剧|电影|大电影|动画|剧场版|后宫|新)(?=.)/, '')
}

/** 未收录轨道：有海报、不与已核对/已出现条目近重复；明确成人向条目保留并沉底。 */
/** 未收录近重复键：在片名归一化基础上再剥掉版本/清晰度/更新集数标记，仅用于同轨兜底去重。 */
function homeUnknownNearKey(name: string): string {
  return homeTitleKey(name)
    .replace(/(?:高清|超清|蓝光|hd|bd|tc|ts|抢先|国语|粤语|中字|中文字幕|双字|修复|导演剪辑|加长|电影|剧场|tv|4k|1080p|720p)版?$/gi, '')
    .replace(/(?:更新至|更至|全|共)\d+集?$/u, '')
    .replace(/(?:第[一二三四五六七八九十\d]+季|season\d+)$/i, '')
    .replace(/(?:19|20)\d{2}$/u, '')
    .replace(/[·:：\-—_]+$/u, '')
}

const HOME_LIVE_TYPE_RE = /(足球|篮球|体育|赛事|直播|录像|集锦|回放|NBA|CBA|英超|西甲|意甲|德甲|法甲|欧冠|中超|世界杯|奥运|网球|羽毛球|乒乓球|排球|斯诺克|台球|赛车|F1|电竞|LPL|KPL)/i
const HOME_LIVE_TITLE_RE = /(?:vs\.?|V\.?S|对阵|赛季|联赛|总决赛|决赛|半决赛|1\/?4决赛|常规赛|季后赛|小组赛|第\d+轮|锦标赛|公开赛|大奖赛|冠军赛)/i
const HOME_EVENT_TITLE_RE = /(?:歌谣大战|演唱会|音乐会|跨年晚会|春晚|颁奖礼|颁奖典礼|盛典|音乐节|粉丝见面会|直播回放|全程直播|晚会)/i
// 采集站会把未标记 isAdult 的成人条目混进普通分类；首页任何区块按标题/类型再兜底一层。
// 与 functions/lib/cms.ts 的 ADULT_TYPE_RE / ADULT_TITLE_RE 同步新增词根（如「调教」「精液」），
// 否则服务端放行的条目会被前端二次过滤，导致首页「未收录」数量来回跳。
const HOME_ADULT_TEXT_RE = /(?:福利姬|阴户|性幻想|淫语|性瘾|淫荡|假阳具|探花|麻豆|无码|有码|无套|内射|中出|颜射|口交|足交|乳交|肛交|口活|口爆|吞精|射精|精液|后入|自慰|约炮|约啪|爆操|猛插|被操|做爱|性爱|性交|乱伦|强奸|迷奸|嫩妹|少萝|嫩穴|小穴|骚穴|淫穴|骚逼|骚货|骚母狗|母狗|淫妻|淫水|调教|性虐|SM调教|BDSM|女优|成人|三级片|情色|色情|伦理片|里番|人妻|换脸|偷拍|泄密|巨乳|爆乳|大奶|鸡巴|巨屌|裸舞|露点|下药|破处|处女|送炮|玩弄|挑逗|勾引|偷情|出轨|激情碰撞|灵与肉|高潮|痉挛|肛塞|做爱|下流|屁股|私拍|私处|轮奸|国模|AVSA|AV[- ]?\d{2,}|番号|学生妹|美女服务|SWAG|卖淫|招嫖|迷奸|屁眼)/i

const HOME_ADULT_TYPE_RE = /(?:二次元|成人|情色|色情|伦理|里番)/i
const HOME_UNKNOWN_LIMIT = 60

/** 明确成人向：保留展示，但统一沉到「未收录」末尾（站主口径不限制 18+）。 */
function isExplicitAdultUnknown(film: CmsBrowseFilm): boolean {
  if (film.isAdult) return true
  if (HOME_ADULT_TYPE_RE.test(film.type || '')) return true
  return HOME_ADULT_TEXT_RE.test(`${film.name || ''} ${film.type || ''}`)
}

/** 首页去重身份：优先 TMDB / 豆瓣 ID，缺失时回退「归一化片名 + 年份」。 */
function homeIdentityKeys(film: Pick<CmsBrowseFilm, 'name' | 'sourceTitle' | 'year' | 'tmdbId' | 'doubanId'>): string[] {
  const keys: string[] = []
  if (film.tmdbId != null) keys.push(`tmdb:${film.tmdbId}`)
  if (film.doubanId) keys.push(`douban:${film.doubanId}`)
  const year = String(film.year || '').trim()
  for (const raw of [film.name, film.sourceTitle]) {
    if (!raw) continue
    const title = homeTitleKey(raw)
    if (title) {
      // 首页展示层按归一化片名兜底去重：同名不同年（如 1997 电影 / 2012 剧版）也不并排重复占位。
      keys.push(`title:${title}`)
      keys.push(`title:${title}|${year}`)
    }
  }
  return keys
}

/** 首页展示卡（CatalogFilm）的同一身份键：Hero 与三轨去重都只认这一套。 */
function catalogIdentityKeys(item: Pick<CatalogFilm, 'id' | 'tmdbId' | 'title' | 'sourceTitle' | 'year'>): string[] {
  const keys = [item.id]
  if (item.tmdbId != null) keys.push(`tmdb:${item.tmdbId}`)
  const year = String(item.year || '').trim()
  for (const raw of [item.title, item.sourceTitle]) {
    if (!raw) continue
    const title = homeTitleKey(raw)
    if (title) {
      keys.push(`title:${title}`)
      keys.push(`title:${title}|${year}`)
    }
  }
  return keys
}

function mergeCmsFilm(prev: CmsBrowseFilm, item: CmsBrowseFilm): CmsBrowseFilm {
  const merged: CmsBrowseFilm = { ...prev }
  if (!(typeof prev.voteAverage === 'number' && prev.voteAverage > 0) && typeof item.voteAverage === 'number' && item.voteAverage > 0) {
    merged.voteAverage = item.voteAverage
    merged.voteSource = item.voteSource && item.voteSource !== 'none' ? item.voteSource : item.verifiedBy
  }
  if (!prev.verifiedBy) merged.verifiedBy = item.verifiedBy
  if (!prev.poster && item.poster) merged.poster = item.poster
  if (!prev.backdrop && item.backdrop) merged.backdrop = item.backdrop
  if (!prev.overview && item.overview) merged.overview = item.overview
  if (!(prev.genres?.length) && item.genres?.length) merged.genres = item.genres
  if (!prev.category && item.category) merged.category = item.category
  if (!(prev.moods?.length) && item.moods?.length) merged.moods = item.moods
  if (!prev.posterHd && item.posterHd) merged.posterHd = item.posterHd
  if (!prev.sourceTitle && item.sourceTitle) merged.sourceTitle = item.sourceTitle
  if (!prev.tmdbId && item.tmdbId) {
    merged.tmdbId = item.tmdbId
    merged.tmdbMediaType = item.tmdbMediaType
  }
  if (!prev.doubanId && item.doubanId) merged.doubanId = item.doubanId
  if (!prev.region && item.region) merged.region = item.region
  if (!prev.runtime && item.runtime) merged.runtime = item.runtime
  return merged
}

/** 同片只留一个占位：轨内、轨间、缓存冷启动都走这一条去重路径。 */
function dedupeHomeFilms(list: CmsBrowseFilm[]): CmsBrowseFilm[] {
  const out: CmsBrowseFilm[] = []
  const seen = new Map<string, number>()
  for (const film of list) {
    const keys = homeIdentityKeys(film)
    const hit = keys.map(key => seen.get(key)).find(index => index != null)
    if (hit == null) {
      const index = out.length
      out.push({ ...film })
      for (const key of keys) seen.set(key, index)
      continue
    }
    out[hit] = mergeCmsFilm(out[hit], film)
    for (const key of homeIdentityKeys(out[hit])) seen.set(key, hit)
  }
  return out
}

/** 未收录池：保留明确成人向条目（不删不藏），统一排到末尾；普通条目占前 36 位。 */
function sanitizeHomeUnknown(list: CmsBrowseFilm[], recognized: CmsBrowseFilm[]): CmsBrowseFilm[] {
  const seen = new Set<string>()
  const seenTitles = new Set<string>()
  const seenNear = new Set<string>()
  for (const film of recognized) {
    for (const key of homeIdentityKeys(film)) seen.add(key)
    const titleKey = homeTitleKey(film.name)
    if (titleKey) seenTitles.add(titleKey)
    const nearKey = homeUnknownNearKey(film.name)
    if (nearKey) seenNear.add(nearKey)
  }
  const out: CmsBrowseFilm[] = []
  for (const film of list) {
    if (!film.poster || isCmsTrailerName(film.name)) continue
    if (HOME_LIVE_TYPE_RE.test(film.type || '')) continue
    if (HOME_EVENT_TITLE_RE.test(film.name)) continue
    if (/(月\d+日|\d{2}-\d{2}赛季|足球|篮球)/.test(film.name) && HOME_LIVE_TITLE_RE.test(film.name)) continue
    const keys = homeIdentityKeys(film)
    const titleKey = homeTitleKey(film.name)
    const nearKey = homeUnknownNearKey(film.name)
    // 同片不跨轨重复：身份键（ID / 片名+年份）或归一化片名/近重复名任一命中都已出现条目都排除；轨内同理。
    if (
      keys.length === 0 ||
      keys.some(key => seen.has(key)) ||
      (titleKey && seenTitles.has(titleKey)) ||
      (nearKey && seenNear.has(nearKey))
    ) continue
    for (const key of keys) seen.add(key)
    if (titleKey) seenTitles.add(titleKey)
    if (nearKey) seenNear.add(nearKey)
    const adult = isExplicitAdultUnknown(film)
    out.push({
      ...film,
      ...(adult ? { isAdult: true } : {}),
      voteAverage: undefined,
      voteSource: 'none',
      verifiedBy: undefined,
      score: undefined,
      posterHd: false,
    })
  }
  const ordinary: CmsBrowseFilm[] = []
  const adults: CmsBrowseFilm[] = []
  for (const film of out) {
    if (isExplicitAdultUnknown(film)) adults.push(film)
    else ordinary.push(film)
  }
  const adultKeep = adults.slice(0, HOME_UNKNOWN_LIMIT)
  const ordinaryKeep = ordinary.slice(0, Math.max(0, HOME_UNKNOWN_LIMIT - adultKeep.length))
  return [...ordinaryKeep, ...adultKeep]
}

/** 把服务端已核对评分池（TMDB / 豆瓣）合并进首页已识别列表：同片合并评分，补回被上游换池挤掉的高分片。 */
function mergeVerifiedPool(base: CmsBrowseFilm[], pool: CmsBrowseFilm[]): CmsBrowseFilm[] {
  return dedupeHomeFilms([...base, ...pool.filter(item => item.verifiedBy === 'tmdb' || item.verifiedBy === 'douban')])
}

export type HomeRailSummary = {
  hero: number
  tonight: number
  high: number
  unknown: number
  candidateCount: number
  verifiedPoolCount: number
  rawFallbackCount: number
}

/**
 * 后台只读对账用：完整走一遍首页同一套 /cms/home → /cms/recognize → 去重/去未来/减 Hero 计算，
 * 只返回三轨数量，不写缓存、不改前台状态。保证后台看到的三轨数字与前台实际渲染一致。
 */
export async function fetchHomeRailSummary(): Promise<HomeRailSummary> {
  const response = await browseCmsHome()
  const candidates = (response.films ?? []).filter(film => !isCmsTrailerName(film.name))
  const rawFallback = (response.fallbackFilms ?? []).filter(film => !isCmsTrailerName(film.name))
  const matches = new Map<string, CmsRecognition>()
  let pendingInputs: CmsRecognitionInput[] = candidates.map(film => ({
    key: film.key,
    name: film.name,
    year: film.year,
    episodeCount: film.episodeCount,
    ...(film.type ? { type: film.type } : {}),
    ...(film.lineCount ? { lineCount: film.lineCount } : {}),
    ...(film.siteCount ? { siteCount: film.siteCount } : {}),
  }))
  let lastError: unknown = null
  for (let round = 0; round < 3 && pendingInputs.length > 0; round += 1) {
    let recognized
    try {
      recognized = await recognizeCmsFilms(pendingInputs)
      lastError = null
    } catch (error) {
      lastError = error
      break
    }
    for (const [key, match] of Object.entries(recognized.matches)) matches.set(key, match)
    const pendingSet = new Set(recognized.pending)
    const next = pendingInputs.filter(input => pendingSet.has(input.key))
    if (next.length === pendingInputs.length) break
    pendingInputs = next
  }
  if (lastError && matches.size === 0) throw lastError
  const recognizedFromCandidates = candidates
    .filter(film => matches.has(film.key))
    .map(film => applyCmsRecognition(film, matches.get(film.key)!))
    .filter(film => film.verifiedBy === 'tmdb' || film.verifiedBy === 'douban')
  const verifiedPool = (response.verifiedFilms ?? []).filter(
    film => film.verifiedBy === 'tmdb' || film.verifiedBy === 'douban',
  )
  const recognizedFilms = mergeVerifiedPool(recognizedFromCandidates, verifiedPool)
  const recognizedKeys = new Set(recognizedFilms.flatMap(film => homeIdentityKeys(film)))
  const unknownFilms = sanitizeHomeUnknown(
    [...candidates, ...rawFallback].filter(film => !recognizedKeys.has(film.key)),
    recognizedFilms,
  )
  const catalog = dedupeHomeFilms(recognizedFilms.filter(film => film.verifiedBy === 'tmdb' || film.verifiedBy === 'douban'))
    .filter(film => !isFutureHomeFilm(film))
    .map(cmsBrowseToCatalog)
  const unknownCatalog = unknownFilms.filter(film => !isFutureHomeFilm(film)).map(cmsBrowseToCatalog)
  const reliableHeroImage = (value?: string) =>
    Boolean(value && (value.startsWith('/') || value.startsWith('douban:') || /^https?:\/\/image\.tmdb\.org\/t\/p\//i.test(value) || /^https?:\/\/img\d+\.doubanio\.com\/view\/photo\//i.test(value)))
  const withImage = catalog.filter(item => reliableHeroImage(item.backdrop) || reliableHeroImage(item.poster))
  const tonightKeys = new Set<string>()
  for (const item of catalog) {
    if (typeof item.voteAverage === 'number' && item.voteAverage >= 7.0) continue
    for (const key of catalogIdentityKeys(item)) tonightKeys.add(key)
  }
  const highPool = withImage
    .filter(item => !catalogIdentityKeys(item).some(key => tonightKeys.has(key)))
    .filter(item => typeof item.voteAverage === 'number' && item.voteAverage >= 7.0)
    .sort((a, b) => (Number(b.voteAverage) || 0) - (Number(a.voteAverage) || 0) || a.title.localeCompare(b.title, 'zh-CN'))
  const heroItems = highPool.slice(0, 5)
  const heroKeys = new Set(heroItems.flatMap(item => catalogIdentityKeys(item)))
  const withoutHero = (items: CatalogFilm[]) => items.filter(item => !catalogIdentityKeys(item).some(key => heroKeys.has(key)))
  const tonight = withoutHero(catalog).filter(item => !(typeof item.voteAverage === 'number' && item.voteAverage >= 7.0))
  const high = withoutHero(catalog).filter(
    item =>
      (item.verifiedBy === 'tmdb' || item.verifiedBy === 'douban') &&
      typeof item.voteAverage === 'number' &&
      item.voteAverage >= 7.0,
  )
  const unknown = withoutHero(unknownCatalog)
  return {
    hero: heroItems.length,
    tonight: tonight.length,
    high: high.length,
    unknown: unknown.length,
    candidateCount: candidates.length,
    verifiedPoolCount: verifiedPool.length,
    rawFallbackCount: rawFallback.length,
  }
}

const RECENT_SEARCH_KEY = 'only-us-recent-searches-v1'
function readRecentSearches(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_SEARCH_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string').slice(0, 6) : []
  } catch {
    return []
  }
}
function writeRecentSearches(list: string[]) {
  try {
    window.localStorage.setItem(RECENT_SEARCH_KEY, JSON.stringify(list.slice(0, 6)))
  } catch {
    /* 隐私模式写不进去也不影响搜索 */
  }
}

export function DiscoverPanel({ films, progress = [], onPlay, onPlaySolo, onSaveFilm, librarySlot, recentCount = 0, onJoinRoom, onOpenSettings }: Props) {
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [mode, setMode] = useState<SearchMode>('idle')
  const [mobileTab, setMobileTab] = useState<'home' | 'search' | 'list'>('home')
  const [results, setResults] = useState<CatalogFilm[]>([])
  const [resultType, setResultType] = useState<ResultType>('all')
  const [resultSort, setResultSort] = useState<ResultSort>('relevance')
  const [localResults, setLocalResults] = useState<Film[]>([])
  // 豆瓣补充结果：和 TMDB 并行跑，慢的那个不影响先到的那个。
  const [doubanResults, setDoubanResults] = useState<DoubanSuggestion[]>([])
  // 全网采集站片源摘要：与 TMDB/豆瓣并行搜索，回来得晚就渐进补上，不拖慢已有结果。
  const [cmsResults, setCmsResults] = useState<CmsBrowseFilm[]>([])
  const [cmsAdultResults, setCmsAdultResults] = useState<CmsBrowseFilm[]>([])
  const [cmsAdultOpen, setCmsAdultOpen] = useState(false)
  const [cmsAdultExpanded, setCmsAdultExpanded] = useState(false)
  const [cmsExtraResults, setCmsExtraResults] = useState<CmsBrowseFilm[]>([])
  const [cmsSourceCount, setCmsSourceCount] = useState(0)
  const [cmsExtraOpen, setCmsExtraOpen] = useState(false)
  const [recentSearches, setRecentSearches] = useState<string[]>(() => readRecentSearches())
  const rememberedSearchRef = useRef('')
  const [cmsLoading, setCmsLoading] = useState(false)
  const [cmsExpanded, setCmsExpanded] = useState(false)
  const [doubanOpen, setDoubanOpen] = useState<DoubanSuggestion | null>(null)
  // 详情页的豆瓣资料：TMDB 主档先上屏，这部分异步补；拿不到就整块不渲染，不占位、不拖首屏。
  const [doubanDetail, setDoubanDetail] = useState<DoubanSubject | null>(null)
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<CatalogDetail | null>(null)
  const [detailStatus, setDetailStatus] = useState<'loading' | 'ready' | 'error'>('ready')
  const [detailError, setDetailError] = useState('')
  // 深链冷启动：/m/:id 直接进，先把资料拉回来再开页，期间给一屏加载态。
  const [deepLoading, setDeepLoading] = useState(false)
  const [deepError, setDeepError] = useState('')
  // 首屏先用上次的热门榜铺屏，网络回来再刷新。没有缓存才显示骨架。
  const cachedTrending = useMemo(() => readCachedTrending(), [])
  const [trending, setTrendingRaw] = useState<CatalogFilm[]>(() => cachedTrending?.results ?? [])
  const [trendingLoading, setTrendingLoading] = useState(() => !cachedTrending)
  const [trendingError, setTrendingError] = useState('')
  const [trendingPage, setTrendingPage] = useState(1)
  const [trendingTotalPages, setTrendingTotalPages] = useState(() => cachedTrending?.totalPages ?? 0)
  const cachedTopRated = useMemo(() => readCachedTopRated(), [])
  const [topRated, setTopRated] = useState<CatalogFilm[]>(() => cachedTopRated?.results ?? [])
  const [topRatedFallback, setTopRatedFallback] = useState(false)
  // 首页「今晚可看」：只消费已通过 TMDB / 豆瓣核对的剧集；未收录的原始条目放到下方独立模板。
  const cachedCmsHome = useMemo(() => readCachedCmsHome(), [])
  // 1.9.26：首次访问/跨天无本地缓存时，用首包 HTML 内联快照立即出卡片；后台再刷新当日结果。
  const firstPacketCmsHome = useMemo(() => readFirstPacketCmsHome(), [])
  const initialCmsHome = cachedCmsHome ?? firstPacketCmsHome
  const [homeCmsFilms, setHomeCmsFilms] = useState<CmsBrowseFilm[]>(() =>
    (initialCmsHome?.films ?? []).filter(
      film => !isCmsTrailerName(film.name) && (film.verifiedBy === 'tmdb' || film.verifiedBy === 'douban'),
    ),
  )
  const [homeCmsFallback, setHomeCmsFallback] = useState<CmsBrowseFilm[]>(() =>
    sanitizeHomeUnknown(
      (initialCmsHome?.fallbackFilms ?? []).filter(film => !isCmsTrailerName(film.name)),
      (initialCmsHome?.films ?? []).filter(
        film => !isCmsTrailerName(film.name) && (film.verifiedBy === 'tmdb' || film.verifiedBy === 'douban'),
      ),
    ),
  )
  const [homeCmsLoading, setHomeCmsLoading] = useState(() => !initialCmsHome)
  const [homeCmsError, setHomeCmsError] = useState('')
  const [homeCmsReloadKey, setHomeCmsReloadKey] = useState(0)
  const [unknownExpanded, setUnknownExpanded] = useState(false)
  const [topRatedExpanded, setTopRatedExpanded] = useState(false)
  const initialHomeFilters = useMemo(() => readHomeFilters(), [])
  const [activeGenre, setActiveGenre] = useState(() => (initialHomeFilters.genre === '全部' ? '全部' : initialHomeFilters.genre))
  const [activeCategory, setActiveCategory] = useState<HomeCategory>(() => initialHomeFilters.category)
  const [activeMood, setActiveMood] = useState(() => initialHomeFilters.mood)
  const [activeDuration, setActiveDuration] = useState<HomeDuration>(() => initialHomeFilters.duration)
  const [discover, setDiscover] = useState<CatalogFilm[]>([])
  const [discoverLoading, setDiscoverLoading] = useState(false)
  const [discoverError, setDiscoverError] = useState('')
  const [discoverPage, setDiscoverPage] = useState(1)
  const [discoverTotalPages, setDiscoverTotalPages] = useState(0)
  const [catalogMoreLoading, setCatalogMoreLoading] = useState(false)
  const [catalogMoreError, setCatalogMoreError] = useState('')
  const [catalogExpanded, setCatalogExpanded] = useState(false)
  // 手机两列时 20 部要滑十行：默认只渲染 6 张，省流量也不让人滑到烦
  const [isNarrow, setIsNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches)
  // 首页进房：默认收起成一个轻量入口，点开才是 6 位输入。不占首屏，也不逼人翻设置。
  const [joinOpen, setJoinOpen] = useState(false)
  const [joinCode, setJoinCode] = useState('')
  const [joinError, setJoinError] = useState('')
  const [searchFocus, setSearchFocus] = useState(false)
  const [suggestActive, setSuggestActive] = useState(-1)
  const [suggestClosed, setSuggestClosed] = useState(false)
  const [remoteSuggestions, setRemoteSuggestions] = useState<CatalogFilm[]>([])
  const [suggestPendingKey, setSuggestPendingKey] = useState<string | null>(null)
  const [suggestEmptyReady, setSuggestEmptyReady] = useState(false)
  const [chipFade, setChipFade] = useState<'none' | 'left' | 'right' | 'both'>('none')
  const [genreChipFade, setGenreChipFade] = useState<'none' | 'left' | 'right' | 'both'>('none')
  const [genreOverflow, setGenreOverflow] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const suggestCacheRef = useRef(new Map<string, { at: number; items: CatalogFilm[] }>())
  const suggestAbortRef = useRef<AbortController | null>(null)
  const suggestRequestIdRef = useRef(0)
  const chipsRef = useRef<HTMLDivElement | null>(null)
  const genreChipsRef = useRef<HTMLDivElement | null>(null)
  const joinInputRef = useRef<HTMLInputElement | null>(null)
  const detailReturnFocus = useRef<HTMLElement | null>(null)
  const pendingFocusRef = useRef<HTMLElement | null>(null)
  const detailCacheRef = useRef(new Map<string, CatalogDetail>())
  const detailInflightRef = useRef(new Map<string, Promise<CatalogDetail>>())
  const prefetchedDetailRef = useRef(new Set<string>())
  const detailAbortRef = useRef<AbortController | null>(null)
  const detailRequestIdRef = useRef(0)
  // 详情退场过渡：先挂 is-closing 播完 200ms，再卸载；新开详情或卸载组件时清掉定时器。
  const [detailClosing, setDetailClosing] = useState(false)
  const detailCloseTimerRef = useRef<number | null>(null)
  const cancelDetailClose = () => {
    if (detailCloseTimerRef.current !== null) {
      window.clearTimeout(detailCloseTimerRef.current)
      detailCloseTimerRef.current = null
    }
    setDetailClosing(false)
  }
  const searchAbortRef = useRef<AbortController | null>(null)
  const searchRequestIdRef = useRef(0)
  const doubanAbortRef = useRef<AbortController | null>(null)
  const cmsSearchAbortRef = useRef<AbortController | null>(null)
  const doubanDetailAbortRef = useRef<AbortController | null>(null)
  const doubanDetailRequestIdRef = useRef(0)
  const doubanLoadedIdRef = useRef<string | null>(null)
  const discoverAbortRef = useRef<AbortController | null>(null)
  const discoverRequestIdRef = useRef(0)
  const catalogMoreAbortRef = useRef<AbortController | null>(null)
  const catalogMoreRequestIdRef = useRef(0)

  useEffect(() => {
    return () => {
      if (detailCloseTimerRef.current !== null) window.clearTimeout(detailCloseTimerRef.current)
      detailAbortRef.current?.abort()
      searchAbortRef.current?.abort()
      doubanAbortRef.current?.abort()
      cmsSearchAbortRef.current?.abort()
      doubanDetailAbortRef.current?.abort()
      discoverAbortRef.current?.abort()
      catalogMoreAbortRef.current?.abort()
    }
  }, [])

  // 桌面端键盘直达搜索：/ 或 ⌘/Ctrl+K。焦点本来就在输入框里时交回浏览器。
  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      const key = event.key.toLowerCase()
      const slash = event.key === '/' && !event.metaKey && !event.ctrlKey
      const commandK = key === 'k' && (event.metaKey || event.ctrlKey)
      if (!slash && !commandK) return
      if (document.querySelector('.dt-page, .settings-backdrop, .join-form')) return
      const input = searchInputRef.current
      if (!input) return
      event.preventDefault()
      input.focus()
      input.select()
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [])

  /**
   * 详情缓存 + 并发合并。
   * 悬停预取和点击开页可能同时发生：同一个 key 只允许一条网络请求，
   * 点击直接等预取那条，不再重复打接口。
   */
  const rememberDetail = (cacheKey: string, data: CatalogDetail) => {
    detailCacheRef.current.set(cacheKey, data)
    if (detailCacheRef.current.size > 24) {
      const oldestKey = detailCacheRef.current.keys().next().value
      if (oldestKey) detailCacheRef.current.delete(oldestKey)
    }
  }

  const loadDetailCached = (cacheKey: string, tmdbId: number, mediaType: 'movie' | 'tv') => {
    const cached = detailCacheRef.current.get(cacheKey)
    if (cached) return Promise.resolve(cached)
    const existing = detailInflightRef.current.get(cacheKey)
    if (existing) return existing
    const request = getCatalogDetail(tmdbId, mediaType, { language: 'zh-CN' })
      .then(data => {
        rememberDetail(cacheKey, data)
        return data
      })
      .finally(() => {
        if (detailInflightRef.current.get(cacheKey) === request) detailInflightRef.current.delete(cacheKey)
      })
    detailInflightRef.current.set(cacheKey, request)
    return request
  }

  // 悬停/聚焦就先把详情拉回来。只在空闲带宽和正常网络下做，省流量模式直接跳过。
  const prefetchDetail = (item: Pick<CatalogFilm, 'tmdbId' | 'mediaType' | 'provider'>) => {
    // CMS 条目详情走本地片源聚合，不吃 TMDB 详情；预取只会白发 TMDB 请求（动画电影还可能被误当剧集打出 502）。
    if (item.provider === 'cms') return
    const mediaType = item.mediaType === 'movie' || item.mediaType === 'tv' ? item.mediaType : null
    if (!mediaType || !Number.isFinite(item.tmdbId) || item.tmdbId <= 0) return
    const cacheKey = `${mediaType}:${item.tmdbId}:zh-CN`
    if (detailCacheRef.current.has(cacheKey) || detailInflightRef.current.has(cacheKey)) return
    if (prefetchedDetailRef.current.has(cacheKey)) return
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
    if (connection?.saveData || connection?.effectiveType === 'slow-2g' || connection?.effectiveType === '2g') return
    if (prefetchedDetailRef.current.size > 24) prefetchedDetailRef.current.clear()
    prefetchedDetailRef.current.add(cacheKey)
    void loadDetailCached(cacheKey, item.tmdbId, mediaType).catch(() => {
      // 预取失败不打扰用户；允许下次悬停再试。
      prefetchedDetailRef.current.delete(cacheKey)
    })
  }

  /**
   * 详情页补豆瓣资料：先查本地映射，再按片名/年份认领，最后拉条目和短评。
   * 全程异步，不阻塞 TMDB 详情；失败就当这部片没有豆瓣资料，不弹错、不占位。
   */
  const loadDoubanDetail = async (
    item: Pick<CatalogDetail, 'id' | 'title' | 'originalTitle' | 'year' | 'mediaType'>,
    known?: DoubanSuggestion | null,
  ) => {
    const requestId = ++doubanDetailRequestIdRef.current
    doubanDetailAbortRef.current?.abort()
    const controller = new AbortController()
    doubanDetailAbortRef.current = controller
    setDoubanDetail(null)

    try {
      const cachedLink = readDoubanLink(item.id)
      let suggestion = known ?? null
      if (suggestion && doubanSuggestionScore(item, suggestion) < 0) suggestion = null

      if (!suggestion && cachedLink) {
        if (cachedLink.id === null) return
        suggestion = {
          id: cachedLink.id,
          title: item.title,
          year: item.year ? String(item.year) : undefined,
        }
      }

      if (!suggestion) {
        let sawCandidates = false
        let primary = await suggestDouban(item.title, controller.signal)
        if (requestId !== doubanDetailRequestIdRef.current || controller.signal.aborted) return
        // 豆瓣偶发超时会给空数组：隔 600ms 再问一次，别把一次网络抖动当成“豆瓣没有”。
        if (primary.length === 0) {
          await new Promise(resolve => window.setTimeout(resolve, 600))
          if (requestId !== doubanDetailRequestIdRef.current || controller.signal.aborted) return
          primary = await suggestDouban(item.title, controller.signal)
          if (requestId !== doubanDetailRequestIdRef.current || controller.signal.aborted) return
        }
        if (primary.length > 0) sawCandidates = true
        suggestion = matchDoubanSuggestion(item, primary)

        if (!suggestion && item.originalTitle && item.originalTitle.trim().toLowerCase() !== item.title.trim().toLowerCase()) {
          const alternate = await suggestDouban(item.originalTitle, controller.signal)
          if (requestId !== doubanDetailRequestIdRef.current || controller.signal.aborted) return
          if (alternate.length > 0) sawCandidates = true
          suggestion = matchDoubanSuggestion(item, alternate)
        }

        if (!suggestion) {
          // 只有豆瓣真的回了候选、但没一条对得上，才记“没有”。
          // 空数组可能只是豆瓣超时/被限流，记成负缓存会让这部片 6 小时内都看不到豆瓣块。
          if (sawCandidates) writeDoubanLink(item.id, null)
          return
        }
      }

      writeDoubanLink(item.id, suggestion.id)
      const cachedSubject = readDoubanSubject(suggestion.id)
      if (cachedSubject && isSameDoubanWork(item, cachedSubject)) {
        setDoubanDetail(cachedSubject)
        return
      }

      let subject = await getDoubanSubject(suggestion.id, { reviews: 3, signal: controller.signal })
      if (requestId !== doubanDetailRequestIdRef.current || controller.signal.aborted) return
      // 豆瓣偶尔一次超时：后台再补一次，别让详情页从此没有豆瓣块。
      if (!subject) {
        await new Promise(resolve => window.setTimeout(resolve, 600))
        if (requestId !== doubanDetailRequestIdRef.current || controller.signal.aborted) return
        subject = await getDoubanSubject(suggestion.id, { reviews: 3, signal: controller.signal })
        if (requestId !== doubanDetailRequestIdRef.current || controller.signal.aborted) return
      }
      if (!subject) return
      if (!isSameDoubanWork(item, subject)) {
        writeDoubanLink(item.id, null)
        return
      }

      writeDoubanSubject(subject)
      setDoubanDetail(subject)
    } catch {
      // 豆瓣是增强源，挂了不影响详情页和播放。
    } finally {
      if (doubanDetailAbortRef.current === controller) doubanDetailAbortRef.current = null
    }
  }

  // 详情 id 变化才补一次豆瓣：TMDB 预览先上屏，豆瓣资料晚到不触发二次请求。
  useEffect(() => {
    if (!detail) {
      doubanLoadedIdRef.current = null
      return
    }
    if (doubanLoadedIdRef.current === detail.id) return
    doubanLoadedIdRef.current = detail.id
    void loadDoubanDetail(detail, matchDoubanSuggestion(detail, doubanResults))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.id])

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px)')
    const onChange = () => setIsNarrow(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const submitJoin = (event?: FormEvent) => {
    event?.preventDefault()
    if (!onJoinRoom) return
    if (onJoinRoom(joinCode)) {
      setJoinOpen(false)
      setJoinCode('')
      setJoinError('')
      return
    }
    setJoinError('房码是 6 位字母或数字')
  }

  useEffect(() => {
    if (detail !== null) return
    const target = pendingFocusRef.current
    if (!target) return
    let secondFrame = 0
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        if (target.isConnected) target.focus({ preventScroll: true })
        if (pendingFocusRef.current === target) pendingFocusRef.current = null
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrame)
      window.cancelAnimationFrame(secondFrame)
    }
  }, [detail])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    void getTrendingCatalog({ language: 'zh-CN', signal: controller.signal })
      .then(response => {
        if (cancelled) return
        // 只覆盖第一页，已经手动翻出来的后续页保留；缓存仍只存第一页，避免越滚越大。
        setTrendingRaw(prev => mergeCatalog(response.results, prev))
        setTrendingTotalPages(response.totalPages)
        writeCachedTrending(response)
      })
      .catch(err => {
        if (cancelled) return
        // 有缓存就继续用缓存铺屏，别因为一次刷新失败把已经看得见的首页清空。
        if (cachedTrending?.results?.length) return
        setTrendingRaw([])
        setTrendingError(
          err instanceof CatalogApiError && err.code === 'provider_not_configured'
            ? 'TMDB 未配置，电影目录暂不可用。'
            : err instanceof Error ? err.message : '电影目录加载失败',
        )
      })
      .finally(() => {
        if (!cancelled) setTrendingLoading(false)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [cachedTrending])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    void getTopRatedCatalog({ language: 'zh-CN', signal: controller.signal })
      .then(response => {
        if (cancelled) return
        const results = response.results ?? []
        if (results.length === 0) {
          setTopRatedFallback(true)
          return
        }
        setTopRated(results)
        setTopRatedFallback(false)
        writeCachedTopRated(response)
      })
      .catch(() => {
        if (cancelled) return
        // 高分接口失败不打断首页：沿用热播榜里评分最高的一批兜底。
        setTopRatedFallback(true)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const hasLocalCache = Boolean(cachedCmsHome)
    const hasSeedData = Boolean(initialCmsHome)
    // 当日快照已在本机：直接展示缓存的三轨，不再重拉 /cms/home + /cms/recognize 覆盖池子。
    if (hasLocalCache && homeCmsReloadKey === 0) {
      setHomeCmsLoading(false)
      return
    }
    // 首包快照只负责立即出卡片；后台仍刷新当日片上架与识别结果，成功后覆盖首包并写当日缓存。
    setHomeCmsLoading(true)
    const load = async () => {
      try {
        // 发布冷启动/瞬时 5xx 时自动再试一次，期间保持骨架，不把一次抖动直接甩成错误态。
        let response: CmsHomeResponse | null = null
        let homeFetchError: unknown = null
        for (let attempt = 0; attempt < 2 && !cancelled; attempt += 1) {
          try {
            response = await browseCmsHome(controller.signal)
            homeFetchError = null
            break
          } catch (error) {
            homeFetchError = error
            if (cancelled || attempt === 1) break
            await new Promise(resolve => window.setTimeout(resolve, 900))
          }
        }
        if (!response) throw homeFetchError ?? new Error('首页片单加载失败')
        const candidates = (response.films ?? []).filter(film => !isCmsTrailerName(film.name))
        const rawFallback = (response.fallbackFilms ?? []).filter(film => !isCmsTrailerName(film.name))
        const matches = new Map<string, CmsRecognition>()
        // 单次识别接口最多 38 次外网 fetch；服务端返回 pending 时再补一轮，最多三轮。
        let pendingInputs: CmsRecognitionInput[] = candidates.map(film => ({
          key: film.key,
          name: film.name,
          year: film.year,
          episodeCount: film.episodeCount,
          ...(film.type ? { type: film.type } : {}),
          ...(film.lineCount ? { lineCount: film.lineCount } : {}),
          ...(film.siteCount ? { siteCount: film.siteCount } : {}),
        }))
        let lastError: unknown = null
        for (let round = 0; round < 3 && pendingInputs.length > 0 && !cancelled; round += 1) {
          let recognized
          try {
            recognized = await recognizeCmsFilms(pendingInputs, controller.signal)
            lastError = null
          } catch (error) {
            lastError = error
            if (round === 0) break
            break
          }
          for (const [key, match] of Object.entries(recognized.matches)) matches.set(key, match)
          const pendingSet = new Set(recognized.pending)
          const next = pendingInputs.filter(input => pendingSet.has(input.key))
          if (next.length === pendingInputs.length) break
          pendingInputs = next
        }
        if (cancelled) return
        if (lastError && matches.size === 0) {
          // 识别接口整体失败：不把未核对的原始候选当推荐位展示；有首包/缓存继续用，没种子才给可重试错误态。
          if (!hasSeedData) setHomeCmsError('首页片单暂时没加载出来')
          return
        }
        const recognizedFromCandidates = candidates
          .filter(film => matches.has(film.key))
          .map(film => applyCmsRecognition(film, matches.get(film.key)!))
          .filter(film => film.verifiedBy === 'tmdb' || film.verifiedBy === 'douban')
        const verifiedPool = (response.verifiedFilms ?? []).filter(
          film => film.verifiedBy === 'tmdb' || film.verifiedBy === 'douban',
        )
        const recognizedFilms = mergeVerifiedPool(recognizedFromCandidates, verifiedPool)
        // 未收录区不删不藏成人向条目（明确成人标题统一沉底），对已核对条目与未收录条目做同片去重。
        const recognizedKeys = new Set(recognizedFilms.flatMap(film => homeIdentityKeys(film)))
        const unknownFilms = sanitizeHomeUnknown(
          [...candidates, ...rawFallback].filter(film => !recognizedKeys.has(film.key)),
          recognizedFilms,
        )
        if (recognizedFilms.length === 0 && unknownFilms.length === 0) {
          // 上游返回空集时不能把首包/缓存擦空；无种子才进入错误态。
          if (!hasSeedData) setHomeCmsError('首页片单暂时没加载出来')
          return
        }
        setHomeCmsFilms(recognizedFilms)
        setHomeCmsFallback(unknownFilms)
        setHomeCmsError('')
        setUnknownExpanded(false)
        writeCachedCmsHome({
          ...response,
          films: recognizedFilms,
          fallbackFilms: unknownFilms,
          recognizedAt: Date.now(),
        })
      } catch {
        // 拉不到就沿用首包/缓存，不把首页打空；无种子时给错误态，绝不回退旧 TMDB 分区。
        if (!cancelled && !hasSeedData) setHomeCmsError('首页片单暂时没加载出来')
      } finally {
        if (!cancelled) setHomeCmsLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [homeCmsReloadKey, cachedCmsHome, initialCmsHome])

  const allFilms = useMemo(() => [...films, ...DEMO_FILMS], [films])
  // 服务端候选已按类型/权重排好；识别后仍保持原顺序，合并层再做一次同片去重。
  // 首页三轨只展示今年及以前已上映的条目；未来年份片不进「今晚可看 / 高分推荐 / Hero」。
  const homeCmsCatalog = useMemo(
    () =>
      dedupeHomeFilms(homeCmsFilms.filter(film => film.verifiedBy === 'tmdb' || film.verifiedBy === 'douban'))
        .filter(film => !isFutureHomeFilm(film))
        .map(cmsBrowseToCatalog),
    [homeCmsFilms],
  )
  // 未收录池以服务端返回为准：海报失败只在卡片内显示占位，不再把卡片从池子里移除，
  // 否则外链图床偶发 503 会让「未收录」数量在滚动时 60→59→52 来回跳。
  const homeCmsUnknownCatalog = useMemo(
    () => homeCmsFallback.filter(film => !isFutureHomeFilm(film)).map(cmsBrowseToCatalog),
    [homeCmsFallback],
  )
  const homeCmsUnratedCount = useMemo(
    () => homeCmsCatalog.filter(item => !(typeof item.voteAverage === 'number' && item.voteAverage > 0)).length,
    [homeCmsCatalog],
  )
  const homeCmsHasData = homeCmsFilms.length > 0 || homeCmsFallback.length > 0
  const homeCmsPending = homeCmsLoading && !homeCmsHasData
  const homeCmsFailed = !homeCmsLoading && !homeCmsHasData
  const useCmsHome = homeCmsHasData
  const trendingWithSources = useMemo(
    () => trending.map(item => attachLocalSources(item, allFilms)),
    [trending, allFilms],
  )
  const topRatedWithSources = useMemo(
    () => topRated.map(item => attachLocalSources(item, allFilms)),
    [topRated, allFilms],
  )
  const discoverWithSources = useMemo(
    () => discover.map(item => attachLocalSources(item, allFilms)),
    [discover, allFilms],
  )
  const hasHomeFilter =
    activeCategory !== '全部' || activeGenre !== '全部' || activeMood !== '全部' || activeDuration !== '全部'
  const isAllGenre = useCmsHome ? !hasHomeFilter : activeGenre === '全部'
  const matchHomeFilters = useCallback(
    (
      item: CatalogFilm,
      skip: Partial<{ category: boolean; genre: boolean; mood: boolean; duration: boolean }> = {},
    ): boolean => {
      if (!skip.category && activeCategory !== '全部' && item.category !== activeCategory) return false
      if (!skip.genre && activeGenre !== '全部' && !(item.genres ?? []).includes(activeGenre)) return false
      if (!skip.mood && activeMood !== '全部' && !(item.moods ?? []).includes(activeMood)) return false
      if (!skip.duration && activeDuration !== '全部') {
        if (activeDuration === 'short' && !(item.mediaType === 'movie' && typeof item.runtime === 'number' && item.runtime <= 90)) return false
        if (activeDuration === 'episode' && item.mediaType !== 'tv') return false
      }
      return true
    },
    [activeCategory, activeGenre, activeMood, activeDuration],
  )
  // 大图首页选 5 部：只从高分池（≥7.0）取；今晚可看不抽走。Hero 是唯一入口，
  // 取完后再从高分轨、今晚轨、未收录轨统一剔除，保证 Hero 与三轨重复数 = 0。
  const heroItems = useMemo(() => {
    if (useCmsHome) {
      // 只挑图源可靠的片进 Hero：排除缺图与裸外链 CMS 图（易 403/超时把首屏打成纯黑）。
      const reliableHeroImage = (value?: string) =>
        Boolean(value && (value.startsWith('/') || value.startsWith('douban:') || /^https?:\/\/image\.tmdb\.org\/t\/p\//i.test(value) || /^https?:\/\/img\d+\.doubanio\.com\/view\/photo\//i.test(value)))
      const withImage = homeCmsCatalog.filter(item => reliableHeroImage(item.backdrop) || reliableHeroImage(item.poster))
      // 首页无筛选时，今晚可看 = 未达 7.0 的全部已核对片；Hero 避开整轨，不能只避开前 5 部。
      const tonightKeys = new Set<string>()
      for (const item of homeCmsCatalog) {
        if (typeof item.voteAverage === 'number' && item.voteAverage >= 7.0) continue
        for (const key of catalogIdentityKeys(item)) tonightKeys.add(key)
      }
      const highPool = withImage
        .filter(item => !catalogIdentityKeys(item).some(key => tonightKeys.has(key)))
        .filter(item => typeof item.voteAverage === 'number' && item.voteAverage >= 7.0)
        .sort((a, b) => (Number(b.voteAverage) || 0) - (Number(a.voteAverage) || 0) || a.title.localeCompare(b.title, 'zh-CN'))
      return highPool.slice(0, 5)
    }
    const complete = trendingWithSources.filter(item => item.backdrop && item.overview)
    return (complete.length > 0 ? complete : trendingWithSources).slice(0, 5)
  }, [useCmsHome, homeCmsCatalog, trendingWithSources])
  const heroIdentityKeySet = useMemo(
    () => new Set(heroItems.flatMap(item => catalogIdentityKeys(item))),
    [heroItems],
  )
  const withoutHero = useCallback(
    (items: CatalogFilm[]) => items.filter(item => !catalogIdentityKeys(item).some(key => heroIdentityKeySet.has(key))),
    [heroIdentityKeySet],
  )
  const cmsGenreRail = useMemo(() => {
    if (!useCmsHome) return []
    const matched = withoutHero(homeCmsCatalog).filter(item => matchHomeFilters(item))
    if (!isAllGenre) return matched
    // 首页无筛选时高分片只占「高分推荐」，不在「今晚可看」重复占位；筛选态只保留单轨，故不排除。
    return matched.filter(item => !(typeof item.voteAverage === 'number' && item.voteAverage >= 7.0))
  }, [useCmsHome, homeCmsCatalog, matchHomeFilters, isAllGenre, withoutHero])
  const homeFacetCounts = useMemo(() => {
    if (!useCmsHome) return { categories: {} as Record<string, number>, genres: {} as Record<string, number>, moods: {} as Record<string, number>, durations: {} as Record<string, number> }
    const categories: Record<string, number> = {}
    const genres: Record<string, number> = {}
    const moods: Record<string, number> = {}
    const durations: Record<string, number> = {}
    for (const item of homeCmsCatalog) {
      if (matchHomeFilters(item, { category: true })) {
        categories['全部'] = (categories['全部'] ?? 0) + 1
        if (item.category) categories[item.category] = (categories[item.category] ?? 0) + 1
      }
      if (matchHomeFilters(item, { genre: true })) {
        for (const genre of item.genres ?? []) genres[genre] = (genres[genre] ?? 0) + 1
      }
      if (matchHomeFilters(item, { mood: true })) {
        for (const mood of item.moods ?? []) moods[mood] = (moods[mood] ?? 0) + 1
      }
      if (matchHomeFilters(item, { duration: true })) {
        if (item.mediaType === 'movie' && typeof item.runtime === 'number' && item.runtime <= 90) durations.short = (durations.short ?? 0) + 1
        if (item.mediaType === 'tv') durations.episode = (durations.episode ?? 0) + 1
      }
    }
    return { categories, genres, moods, durations }
  }, [useCmsHome, homeCmsCatalog, matchHomeFilters])
  // 题材 opts 用全量片库口径，选中「电影」后选项不消失；当前分类下 0 部的只禁用不隐藏。
  const homeGenreOptions = useMemo(() => {
    if (!useCmsHome) return [] as string[]
    const totals: Record<string, number> = {}
    for (const item of homeCmsCatalog) {
      for (const genre of item.genres ?? []) totals[genre] = (totals[genre] ?? 0) + 1
    }
    return HOME_GENRES.filter(genre => (totals[genre] ?? 0) > 0)
  }, [useCmsHome, homeCmsCatalog])
  // 有首页片单时只消费 CMS 三轨；核对完成前渲染同版式骨架，绝不先闪旧 TMDB 分区。
  const railItems = useCmsHome ? cmsGenreRail : isAllGenre ? trendingWithSources : discoverWithSources
  const catalogPage = isAllGenre ? trendingPage : discoverPage
  const catalogTotalPages = isAllGenre ? trendingTotalPages : discoverTotalPages
  const canLoadMore = !useCmsHome && catalogTotalPages > catalogPage
  const homeRailTitle = useCmsHome ? (hasHomeFilter ? '筛选结果' : '今晚可看') : '正在热播'
  // 首页给「今晚可看 + 高分精选」两条轨道；类型筛选时只留当前类型一条。
  // 桌面与手机首轨取同一批 12 部，保证「高分可看」排除集合一致、两端排序不漂移
  const runningRail = railItems.slice(0, 12)
  const topRatedRail = useMemo(() => {
    if (!isAllGenre) return []
    if (useCmsHome) {
      // 只从已核对池按真实评分降序取，门槛 ≥ 7.0；不拿 6.x 凑数，且与 Hero、今晚可看互斥不重复占位。
      return withoutHero(homeCmsCatalog)
        .filter(
          item =>
            (item.verifiedBy === 'tmdb' || item.verifiedBy === 'douban') &&
            typeof item.voteAverage === 'number' &&
            item.voteAverage >= 7.0,
        )
        .toSorted((a, b) => (b.voteAverage ?? 0) - (a.voteAverage ?? 0) || a.title.localeCompare(b.title, 'zh-CN'))
    }
    const pool = topRatedWithSources.length > 0 ? topRatedWithSources : topRatedFallback ? trendingWithSources : []
    const rated = pool
      .filter(item => typeof item.voteAverage === 'number' && item.voteAverage >= 7.0)
      .sort((a, b) => (b.voteAverage ?? 0) - (a.voteAverage ?? 0))
    return rated.slice(0, isNarrow ? 8 : 10)
  }, [isAllGenre, useCmsHome, homeCmsCatalog, withoutHero, topRatedWithSources, topRatedFallback, trendingWithSources, isNarrow])
  const unknownPreview = isNarrow ? 6 : 12
  const unknownRailCatalog = useMemo(() => withoutHero(homeCmsUnknownCatalog), [homeCmsUnknownCatalog, withoutHero])
  const visibleUnknownRail = unknownExpanded ? unknownRailCatalog : unknownRailCatalog.slice(0, unknownPreview)
  const topRatedPreview = isNarrow ? 6 : 12
  const visibleTopRatedRail = topRatedExpanded ? topRatedRail : topRatedRail.slice(0, topRatedPreview)
  // 本地热门目录零延迟先出，远程结果由下方 effect 150ms 后补充。
  const localSuggestions = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (!keyword) return []
    return trendingWithSources
      .filter(item => item.title.toLowerCase().includes(keyword) || item.originalTitle?.toLowerCase().includes(keyword))
      .slice(0, SUGGEST_LIMIT)
  }, [query, trendingWithSources])
  const suggestions = useMemo(() => {
    if (localSuggestions.length === 0 && remoteSuggestions.length === 0) return []
    const merged: CatalogFilm[] = []
    const seen = new Set<string>()
    for (const item of [...localSuggestions, ...remoteSuggestions]) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      merged.push(item)
      if (merged.length >= SUGGEST_LIMIT) break
    }
    return merged
  }, [localSuggestions, remoteSuggestions])

  const suggestLoading = suggestPendingKey !== null && suggestPendingKey === query.trim().toLowerCase()

  const searchGuessTitles = useMemo(() => {
    const list: string[] = []
    const seen = new Set<string>()
    for (const item of [...homeCmsCatalog, ...trendingWithSources]) {
      const key = normalizeSearchText(item.title)
      if (!key || seen.has(key)) continue
      seen.add(key)
      list.push(item.title)
      if (list.length >= 160) break
    }
    return list
  }, [homeCmsCatalog, trendingWithSources])
  const emptyTitleSuggestions = useMemo(
    () => (suggestions.length === 0 && query.trim() ? fuzzyTitleSuggestions(query, searchGuessTitles) : []),
    [suggestions.length, query, searchGuessTitles],
  )
  useEffect(() => {
    if (mode !== 'idle' || !searchFocus || suggestClosed || !query.trim() || suggestions.length > 0 || suggestLoading) {
      setSuggestEmptyReady(false)
      return
    }
    const timer = window.setTimeout(() => setSuggestEmptyReady(true), 420)
    return () => window.clearTimeout(timer)
  }, [mode, searchFocus, suggestClosed, query, suggestions.length, suggestLoading])

  // 远程联想：150ms 防抖、单次 2.5s 超时、失败静默；本地已有 6 条或不在首页时不发请求。
  useEffect(() => {
    const requestId = ++suggestRequestIdRef.current
    suggestAbortRef.current?.abort()
    suggestAbortRef.current = null
    const text = query.trim()
    if (
      mode !== 'idle' ||
      !searchFocus ||
      suggestClosed ||
      localSuggestions.length >= SUGGEST_LIMIT ||
      !shouldSuggestRemotely(text)
    ) {
      return
    }

    const key = text.toLowerCase()
    const cached = suggestCacheRef.current.get(key)
    if (cached && Date.now() - cached.at < (cached.items.length ? 10 * 60 * 1000 : 2 * 60 * 1000)) {
      setRemoteSuggestions(cached.items)
      return
    }

    let cancelled = false
    const controller = new AbortController()
    suggestAbortRef.current = controller
    const timer = window.setTimeout(() => {
      // 之前正式搜索过的片名直接复用结果，不再打一次网络；放到防抖后才读 localStorage，避免每次按键都同步解析。
      const stored = readCachedSearch(text)
      if (stored) {
        const items = stored.results.slice(0, SUGGEST_LIMIT)
        suggestCacheRef.current.set(key, { at: Date.now(), items })
        setRemoteSuggestions(items)
        if (suggestAbortRef.current === controller) suggestAbortRef.current = null
        return
      }
      setSuggestPendingKey(key)
      void suggestCatalog(text, { language: 'zh-CN', signal: controller.signal })
        .then(items => {
          if (cancelled || requestId !== suggestRequestIdRef.current || controller.signal.aborted || items === null) return
          const trimmed = items.slice(0, 12)
          suggestCacheRef.current.set(key, { at: Date.now(), items: trimmed })
          if (suggestCacheRef.current.size > 40) {
            const oldest = suggestCacheRef.current.keys().next().value
            if (oldest) suggestCacheRef.current.delete(oldest)
          }
          setRemoteSuggestions(trimmed)
        })
        .finally(() => {
          if (suggestAbortRef.current === controller) suggestAbortRef.current = null
          if (!cancelled && requestId === suggestRequestIdRef.current) {
            setSuggestPendingKey(previous => (previous === key ? null : previous))
          }
        })
    }, SUGGEST_DEBOUNCE_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      controller.abort()
      if (suggestAbortRef.current === controller) suggestAbortRef.current = null
      setSuggestPendingKey(previous => (previous === key ? null : previous))
    }
  }, [query, mode, searchFocus, suggestClosed, localSuggestions.length])

  const scrollToHomeResults = () => {
    window.requestAnimationFrame(() => {
      // 1.9.26：切题材后把筛选区顶边紧贴顶栏下沿，上一行搜索栏完全收进顶栏后面，题材行/类型行不被遮挡。
      const target = document.getElementById('home-filter-results') ?? document.getElementById('catalog-trending')
      if (!target) return
      const nav = document.querySelector<HTMLElement>('.shell-wide .nav')
      const navHeight = nav?.getBoundingClientRect().height || 44
      const top = target.getBoundingClientRect().top + window.scrollY - navHeight
      window.scrollTo({ top: Math.max(0, top), behavior: scrollBehavior() })
    })
  }

  const applyHomeFilters = (next: {
    category?: HomeCategory
    genre?: string
    mood?: string
    duration?: HomeDuration
  }) => {
    const merged = {
      category: next.category ?? activeCategory,
      genre: next.genre ?? activeGenre,
      mood: next.mood ?? activeMood,
      duration: next.duration ?? activeDuration,
    }
    setActiveCategory(merged.category)
    setActiveGenre(merged.genre)
    setActiveMood(merged.mood)
    setActiveDuration(merged.duration)
    setCatalogExpanded(false)
    syncHomeFilterUrl(merged)
    scrollToHomeResults()
  }

  const resetHomeFilters = () => {
    setActiveCategory('全部')
    setActiveGenre('全部')
    setActiveMood('全部')
    setActiveDuration('全部')
    setCatalogExpanded(false)
    syncHomeFilterUrl({ category: '全部', genre: '全部', mood: '全部', duration: '全部' })
    scrollToHomeResults()
  }

  const selectGenre = async (genre: string) => {
    if (genre === activeGenre) return
    setActiveGenre(genre)
    setCatalogExpanded(false)
    scrollToHomeResults()
    // 有可播片单时类型筛选只在本地可播池里过滤，不再去 TMDB 拉一批查不到源的片。
    if (useCmsHome) return
    // 换分类时把上一分类的“加载更多”请求作废，避免旧页数据追到新分类里。
    catalogMoreAbortRef.current?.abort()
    catalogMoreRequestIdRef.current += 1
    setCatalogMoreLoading(false)
    setCatalogMoreError('')
    if (genre === '全部') return

    discoverAbortRef.current?.abort()
    const controller = new AbortController()
    discoverAbortRef.current = controller
    const requestId = ++discoverRequestIdRef.current
    // 同一类型 6 小时内直接拿上次结果铺屏，后台再刷新。
    const cached = readCachedDiscover(genre)
    setDiscover(cached?.results ?? [])
    setDiscoverPage(1)
    setDiscoverTotalPages(cached?.totalPages ?? 0)
    setDiscoverLoading(!cached?.results?.length)
    setDiscoverError('')
    try {
      const response = await getDiscoverCatalog(genre, { language: 'zh-CN', signal: controller.signal })
      if (requestId !== discoverRequestIdRef.current || controller.signal.aborted) return
      // 第一页刷新不能把已经翻出来的第二页冲掉。
      setDiscover(prev => mergeCatalog(response.results, prev))
      setDiscoverTotalPages(response.totalPages)
      writeCachedDiscover(genre, response)
    } catch (err) {
      if (requestId !== discoverRequestIdRef.current || controller.signal.aborted) return
      if (cached?.results?.length) return
      setDiscover([])
      setDiscoverError(
        err instanceof CatalogApiError && err.code === 'provider_not_configured'
          ? 'TMDB 未配置，类型目录暂不可用。'
          : err instanceof Error ? err.message : '该类型加载失败',
      )
    } finally {
      if (!controller.signal.aborted) setDiscoverLoading(false)
      if (discoverAbortRef.current === controller) discoverAbortRef.current = null
    }
  }

  const loadMoreCatalog = async () => {
    if (catalogMoreLoading || useCmsHome) return
    const genre = activeGenre
    const isAll = genre === '全部'
    const currentPage = isAll ? trendingPage : discoverPage
    const totalPages = isAll ? trendingTotalPages : discoverTotalPages
    if (!totalPages || currentPage >= totalPages) return

    catalogMoreAbortRef.current?.abort()
    const controller = new AbortController()
    catalogMoreAbortRef.current = controller
    const requestId = ++catalogMoreRequestIdRef.current
    const nextPage = currentPage + 1
    setCatalogMoreLoading(true)
    setCatalogMoreError('')
    try {
      const response = isAll
        ? await getTrendingCatalog({ language: 'zh-CN', page: nextPage, signal: controller.signal })
        : await getDiscoverCatalog(genre, { language: 'zh-CN', page: nextPage, signal: controller.signal })
      if (requestId !== catalogMoreRequestIdRef.current || controller.signal.aborted) return
      if (isAll) {
        setTrendingRaw(prev => mergeCatalog(prev, response.results))
        setTrendingPage(nextPage)
        setTrendingTotalPages(response.totalPages)
      } else {
        setDiscover(prev => mergeCatalog(prev, response.results))
        setDiscoverPage(nextPage)
        setDiscoverTotalPages(response.totalPages)
      }
    } catch {
      if (requestId !== catalogMoreRequestIdRef.current || controller.signal.aborted) return
      setCatalogMoreError('加载更多失败，再点一次试试')
    } finally {
      if (requestId === catalogMoreRequestIdRef.current) setCatalogMoreLoading(false)
      if (catalogMoreAbortRef.current === controller) catalogMoreAbortRef.current = null
    }
  }

  // 首页大图是点击率最高的入口：等海报和首屏稳定 1.8 秒后，悄悄预取前 3 部的详情。
  // 不抢首屏带宽，用户点进去时直接命中缓存。
  useEffect(() => {
    if (mode !== 'idle' || heroItems.length === 0) return
    // 首屏 Hero 图立即预加载：海报小图先抢到先画模糊底，高清背景并行拉取。
    const first = heroItems[0]
    const preloadUrls = [
      posterSrc(first.poster ?? first.backdrop, 'w342'),
      posterSrc(first.backdrop ?? first.poster, 'w1280'),
    ].filter(Boolean) as string[]
    for (const url of new Set(preloadUrls)) {
      const img = new Image()
      img.fetchPriority = 'high'
      img.src = url
    }
    const timer = window.setTimeout(() => {
      heroItems.slice(0, 3).forEach(item => prefetchDetail(item))
    }, 1800)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, heroItems])
  // 同一部片只出现一次：豆瓣建议先认领到 TMDB 结果，剩下的才是 TMDB 真没收录的补充条。
  const doubanSplit = useMemo(
    () => splitDoubanSuggestions(results, doubanResults),
    [results, doubanResults],
  )
  // 筛选/排序都在已有结果里做，不额外打一次搜索接口。
  // 搜索结果只有个位数时藏起这一行，别让两个人和一张小列表较劲。
  const resultTypeCounts = useMemo(() => {
    let movie = 0
    let tv = 0
    for (const item of results) {
      if (item.mediaType === 'tv') tv += 1
      else if (item.mediaType === 'movie') movie += 1
    }
    return { all: results.length, movie, tv }
  }, [results])
  const visibleResults = useMemo(() => {
    const filtered = resultType === 'all' ? results : results.filter(item => item.mediaType === resultType)
    if (resultSort === 'relevance') return filtered
    const list = [...filtered]
    if (resultSort === 'rating') {
      list.sort((a, b) => (Number(b.voteAverage) || 0) - (Number(a.voteAverage) || 0) || (Number(b.year) || 0) - (Number(a.year) || 0))
    } else {
      list.sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0) || (Number(b.voteAverage) || 0) - (Number(a.voteAverage) || 0))
    }
    return list
  }, [results, resultType, resultSort])
  const showResultFilters = results.length >= 4 && resultTypeCounts.movie > 0 && resultTypeCounts.tv > 0
  const searchEmpty =
    mode === 'remote' &&
    results.length === 0 &&
    localResults.length === 0 &&
    doubanSplit.extras.length === 0 &&
    !cmsLoading &&
    cmsResults.length === 0 &&
    cmsExtraResults.length === 0
  const railsVisible = (mode === 'idle' || searchEmpty) && railItems.length > 0
  const runningRailCarousel = useRailCarousel(runningRail.length, railsVisible && !catalogExpanded && !useCmsHome)
  const topRatedRailCarousel = useRailCarousel(
    topRatedRail.length,
    railsVisible && isAllGenre && !catalogExpanded && topRatedRail.length > 0 && !useCmsHome,
  )

  const cancelSuggestionFetch = () => {
    suggestRequestIdRef.current += 1
    suggestAbortRef.current?.abort()
    suggestAbortRef.current = null
  }

  const clearSearch = () => {
    cancelSuggestionFetch()
    searchAbortRef.current?.abort()
    cmsSearchAbortRef.current?.abort()
    cmsSearchAbortRef.current = null
    setQuery('')
    setSubmitted('')
    setMode('idle')
    setResults([])
    setResultType('all')
    setResultSort('relevance')
    setLocalResults([])
    setDoubanResults([])
    setCmsResults([])
    setCmsExtraResults([])
    setCmsSourceCount(0)
    setCmsExtraOpen(false)
    setCmsLoading(false)
    setCmsExpanded(false)
    setError('')
    // 清空后焦点仍留在输入框里：保持聚焦态，否则直接接着输入时建议与 / 键帽状态会对不上。
    setSearchFocus(true)
    setSuggestClosed(false)
    setSuggestActive(-1)
    setRemoteSuggestions([])
    setSuggestPendingKey(null)
    setMobileTab('home')
  }

  // 搜索历史只在真的有结果时落盘：搜错字/无结果不污染最近搜过。
  useEffect(() => {
    if (mode === 'loading') return
    const text = submitted.trim()
    if (!text || rememberedSearchRef.current === text) return
    const hasResult =
      results.length > 0 ||
      localResults.length > 0 ||
      doubanResults.length > 0 ||
      cmsResults.length > 0 ||
      cmsExtraResults.length > 0 ||
      cmsAdultResults.length > 0
    if (!hasResult) return
    rememberedSearchRef.current = text
    setRecentSearches(prev => {
      if (prev[0] === text) return prev
      const next = [text, ...prev.filter(item => item !== text)].slice(0, 6)
      writeRecentSearches(next)
      return next
    })
  }, [submitted, mode, results, localResults, doubanResults, cmsResults, cmsExtraResults, cmsAdultResults])

  const scrollBehavior = (): ScrollBehavior =>
    document.documentElement.classList.contains('reduce-motion') ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 'auto'
      : 'smooth'

  /** 「继续看」锚点：搜索空态/结果态先回到首页把 #recent 渲染出来，再滚到导航下方留出准确落点。 */
  const jumpToRecent = () => {
    const run = () => {
      const el = document.getElementById('recent')
      if (!el) return false
      const navHeight = document.querySelector('.nav')?.getBoundingClientRect().height ?? 0
      const top = el.getBoundingClientRect().top + window.scrollY - navHeight - 12
      window.scrollTo({ top: Math.max(0, top), behavior: scrollBehavior() })
      return true
    }
    if (run()) return
    if (mode !== 'idle') clearSearch()
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        if (!run()) window.setTimeout(run, 140)
      })
    })
  }

  const leaveSearch = () => {
    if (mode === 'idle') return
    clearSearch()
    setSearchFocus(false)
    searchInputRef.current?.blur()
  }

  const runHomeNav = (target: string) => {
    if (target === 'search') {
      setMobileTab('search')
      document.querySelector('.discover-toolbar')?.scrollIntoView({ behavior: scrollBehavior(), block: 'center' })
      window.setTimeout(() => searchInputRef.current?.focus({ preventScroll: true }), 220)
      return
    }
    if (target === 'rail') {
      const wasSearching = mode !== 'idle'
      leaveSearch()
      setMobileTab('list')
      if (wasSearching) {
        window.setTimeout(() => {
          document.getElementById('catalog-trending')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' })
        }, 120)
      } else {
        document.getElementById('catalog-trending')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' })
      }
      return
    }
    leaveSearch()
    setMobileTab('home')
    window.scrollTo({ top: 0, behavior: scrollBehavior() })
  }

  useEffect(() => {
    const onNav = (event: Event) => {
      const detail = (event as CustomEvent<string | undefined>).detail
      runHomeNav(typeof detail === 'string' ? detail : 'top')
    }
    window.addEventListener('only-us-home-nav', onNav)
    return () => window.removeEventListener('only-us-home-nav', onNav)
    // runHomeNav 依赖 mode/clearSearch；mode 变化时重绑定即可拿到最新状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  // 手机按下搜索：先主动收键盘，再把页面滚到结果起始处，键盘不会压住刚出来的结果。
  const submitSearch = async () => {
    const text = query.trim()
    if (!text) return
    const mobile = window.matchMedia('(max-width: 640px)').matches
    if (mobile) {
      ;(document.activeElement as HTMLElement | null)?.blur()
      window.requestAnimationFrame(() => {
        const anchor = document.querySelector('.discover-toolbar')
        if (!anchor) return
        // 顶部导航是浮层：滚到它下面，别把刚搜的词藏进导航底下。
        const navHeight = document.querySelector('.nav')?.getBoundingClientRect().height ?? 72
        const top = anchor.getBoundingClientRect().top + window.scrollY - navHeight - 8
        window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
      })
    }
    await runSearch(text)
  }

  const runSearch = async (rawQuery: string) => {
    const text = rawQuery.trim()
    if (!text) return

    searchAbortRef.current?.abort()
    const controller = new AbortController()
    searchAbortRef.current = controller
    const requestId = ++searchRequestIdRef.current

    setSubmitted(text)
    setMode('loading')
    setError('')
    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    detailRequestIdRef.current += 1
    setDetail(null)
    setDetailStatus('ready')
    setDetailError('')
    setResults([])
    setResultType('all')
    setResultSort('relevance')
    setDoubanResults([])
    setCmsResults([])
    setCmsAdultResults([])
    setCmsAdultOpen(false)
    setCmsAdultExpanded(false)
    setCmsExtraResults([])
    setCmsSourceCount(0)
    setCmsExtraOpen(false)
    setCmsLoading(true)
    setCmsExpanded(false)

    const mergedFilms = [...films, ...DEMO_FILMS]

    // 本机匹配是零网络延迟的：先把它摆出来，远程目录慢也不会让搜索看起来像卡死。
    const immediate = localMatches(text, films)
    setLocalResults(immediate)

    // 同一片名 24 小时内搜过：先把上次结果铺满屏，网络回来再用新的覆盖。
    // 弱网下这一步比「转圈 7 秒再报超时」有用得多。
    const cached = readCachedSearch(text)
    if (cached) {
      setResults(cached.results.map(item => attachLocalSources(item, mergedFilms)))
      setMode('remote')
      setLocalResults([])
    }

    // 豆瓣补充源独立跑：TMDB 卡住时它通常已经回来了，而且它挂了也不影响主搜索。
    doubanAbortRef.current?.abort()
    const doubanController = new AbortController()
    doubanAbortRef.current = doubanController
    void suggestDouban(text, doubanController.signal).then(items => {
      if (requestId !== searchRequestIdRef.current || controller.signal.aborted) return
      setDoubanResults(items)
    })

    // 采集站聚合搜索：跟 TMDB 并行跑，到了就渲染成海报墙；失败静默，不影响主搜索。
    cmsSearchAbortRef.current?.abort()
    const cmsController = new AbortController()
    cmsSearchAbortRef.current = cmsController
    void browseCms(text, cmsController.signal)
      .then(response => {
        if (requestId !== searchRequestIdRef.current || cmsController.signal.aborted) return
        const films = Array.isArray(response.films) ? response.films : []
        // 成人条目由服务端单独分桶，普通区前 12 条不混入；成人区默认折叠在页面后部。
        const adultRaw = Array.isArray(response.adultFilms)
          ? response.adultFilms
          : films.filter(film => film.isAdult)
        const normalFilms = Array.isArray(response.adultFilms) ? films.filter(film => !film.isAdult) : films
        const extras = normalFilms.filter(film => isCmsTrailerName(film.name))
        const main = normalFilms.filter(film => !isCmsTrailerName(film.name))
        const dedupeByName = (list: CmsBrowseFilm[], keepTrailers = false) => {
          const out: CmsBrowseFilm[] = []
          const seen = new Set<string>()
          for (const film of list.toSorted((a, b) => (b.siteCount ?? 0) - (a.siteCount ?? 0))) {
            if (!keepTrailers && isCmsTrailerName(film.name)) continue
            const nameKey = homeTitleKey(film.name)
            if (seen.has(nameKey)) continue
            seen.add(nameKey)
            out.push(film)
          }
          return out
        }
        const deduped = dedupeByName(main)
        const dedupedAdult = dedupeByName(adultRaw)
        setCmsResults(deduped)
        setCmsAdultResults(dedupedAdult)
        setCmsAdultOpen(false)
        setCmsAdultExpanded(false)
        setCmsExtraResults(extras)
        setCmsSourceCount(Array.isArray(response.sources) ? response.sources.length : 0)
        // 在线片源也补一次 TMDB/豆瓣核对，只把真实评分带到卡片上；核对失败保持无评分，不拿采集站分凑数。
        const recognizeItems: CmsRecognitionInput[] = deduped.slice(0, 30).map(film => ({
          key: film.key,
          name: film.name,
          year: film.year,
          episodeCount: film.episodeCount,
          ...(film.type ? { type: film.type } : {}),
          ...(film.lineCount ? { lineCount: film.lineCount } : {}),
          ...(film.siteCount ? { siteCount: film.siteCount } : {}),
        }))
        if (recognizeItems.length > 0) {
          void recognizeCmsFilms(recognizeItems, cmsController.signal)
            .then(recognized => {
              if (requestId !== searchRequestIdRef.current || cmsController.signal.aborted) return
              const matched = recognized.matches ?? {}
              if (Object.keys(matched).length === 0) return
              setCmsResults(previous =>
                previous.map(film => (matched[film.key] ? applyCmsRecognition(film, matched[film.key]) : film)),
              )
            })
            .catch(() => undefined)
        }
      })
      .catch(() => {
        // 采集站全挂时保留 TMDB/豆瓣/本机结果，不弹错误打扰。
      })
      .finally(() => {
        if (requestId !== searchRequestIdRef.current || cmsController.signal.aborted) return
        setCmsLoading(false)
        if (cmsSearchAbortRef.current === cmsController) cmsSearchAbortRef.current = null
      })

    const catalogPromise = searchCatalog(text, { language: 'zh-CN', signal: controller.signal }).then(
      response => ({ ok: true as const, response }),
      error => ({ ok: false as const, error }),
    )

    const catalog = await catalogPromise
    if (requestId !== searchRequestIdRef.current || controller.signal.aborted) return
    searchAbortRef.current = null

    if (catalog.ok) {
      const mapped = catalog.response.results.map(item => attachLocalSources(item, mergedFilms))
      writeCachedSearch(text, catalog.response)
      setResults(mapped)
      setMode('remote')
      setLocalResults(mapped.length === 0 ? immediate : [])
      return
    }

    // 有上次结果就留在屏幕上：网络慢不等于片库没了。
    if (cached) {
      setError('网络有点慢，先显示上次的搜索结果')
      return
    }

    const fallback = localMatches(text, films)
    setLocalResults(fallback)
    setMode('local')
    if (catalog.error instanceof CatalogApiError && catalog.error.code === 'provider_not_configured') {
      setError('TMDB 未配置，已回退搜索本机片库。')
    } else if (
      catalog.error instanceof CatalogApiError &&
      (catalog.error.status === 404 || catalog.error.code === 'invalid_response')
    ) {
      setError('聚合搜索服务暂不可用，已回退搜索本机片库。')
    } else {
      setError(catalog.error instanceof Error ? catalog.error.message : '搜索失败，已回退搜索本机片库。')
    }
  }

  // 地址栏同步：进详情写 /m/:id，退出回到 /（保留 ?room=，房间链接不能破）。
  const pushDetailUrl = (id: string) => {
    const next = detailPathOf(id) + window.location.search
    if (window.location.pathname + window.location.search === next) return
    window.history.pushState({ film: id }, '', next)
  }

  const restoreListUrl = () => {
    if (!parseDetailPath(window.location.pathname)) return
    window.history.replaceState(window.history.state, '', `/${window.location.search}`)
  }

  const openDetailById = async (tmdbId: number, mediaType: 'movie' | 'tv') => {
    const cacheKey = `${mediaType}:${tmdbId}:zh-CN`
    const cached = detailCacheRef.current.get(cacheKey)
    if (cached) {
      setDetail(attachLocalSources(cached, allFilms))
      setDetailStatus('ready')
      setDeepError('')
      return
    }
    detailAbortRef.current?.abort()
    const controller = new AbortController()
    detailAbortRef.current = controller
    const requestId = ++detailRequestIdRef.current
    setDeepLoading(true)
    setDeepError('')
    setDetailStatus('loading')
    try {
      const data = await loadDetailCached(cacheKey, tmdbId, mediaType)
      if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return
      setDetail(attachLocalSources(data, allFilms))
      setDetailStatus('ready')
    } catch (err) {
      if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return
      setDeepError(
        err instanceof CatalogApiError && err.status === 404
          ? '这部片在片库里找不到了，可能已下架。'
          : err instanceof Error ? err.message : '影片详情加载失败',
      )
      setDetailStatus('error')
    } finally {
      if (detailAbortRef.current === controller) detailAbortRef.current = null
      if (requestId === detailRequestIdRef.current) setDeepLoading(false)
    }
  }

  // 深链冷启动 + 返回键：URL 里没有 /m/ 就关掉详情，不写 history。
  useEffect(() => {
    const parsed = parseDetailPath(window.location.pathname)
    if (parsed) void openDetailById(parsed.tmdbId, parsed.mediaType)
    const onPopState = () => {
      if (parseDetailPath(window.location.pathname)) return
      detailAbortRef.current?.abort()
      detailAbortRef.current = null
      detailRequestIdRef.current += 1
      setDetail(null)
      setDetailStatus('ready')
      setDeepLoading(false)
      setDeepError('')
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const openDetail = async (item: CatalogFilm, trigger?: HTMLButtonElement) => {
    // 上一部还在退场动画里：立刻取消退场，别让旧定时器把刚打开的新详情关掉。
    if (detailCloseTimerRef.current !== null) {
      window.clearTimeout(detailCloseTimerRef.current)
      detailCloseTimerRef.current = null
    }
    setDetailClosing(false)
    const knownType = item.mediaType === 'movie' || item.mediaType === 'tv' ? item.mediaType : null
    // 没有合法 TMDB 身份（CMS 片、人物脏数据）就别去请求详情接口——它只认 movie/tv，
    // 注定 400。直接开本地详情，让用户选线路或填地址进房。
    // 采集站卡片即使已用 TMDB/豆瓣核对过资料，片源仍走 CMS 本地详情（不能跳 TMDB 详情把线路丢掉）。
    if (item.provider === 'cms' || !knownType || !Number.isFinite(item.tmdbId) || item.tmdbId <= 0) {
      if (trigger) detailReturnFocus.current = trigger
      detailAbortRef.current?.abort()
      detailAbortRef.current = null
      detailRequestIdRef.current += 1
      setDetailError('')
      setDetail(
        attachLocalSources(
          {
            ...item,
            sourceNote:
              item.provider === 'cms'
                ? '来自全网采集站聚合，选一条线路就能和 TA 一起看。'
                : '这部片没有 TMDB 资料，直接选线路或填播放地址进房。',
          },
          allFilms,
        ),
      )
      setDetailStatus('ready')
      return
    }
    if (trigger) detailReturnFocus.current = trigger
    pushDetailUrl(item.id)
    const cacheKey = `${knownType}:${item.tmdbId}:zh-CN`
    const cached = detailCacheRef.current.get(cacheKey)

    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    const requestId = ++detailRequestIdRef.current

    setDetailError('')
    if (cached) {
      setDetail(attachLocalSources(cached, allFilms))
      setDetailStatus('ready')
      return
    }

    // 先开页中页，让用户立即看到片名和填源入口；完整资料在后台补。
    const preview: CatalogDetail = {
      ...item,
      sourceNote: '正在加载完整详情…',
    }
    setDetail(attachLocalSources(preview, allFilms))
    setDetailStatus('loading')

    const controller = new AbortController()
    detailAbortRef.current = controller
    try {
      const data = await loadDetailCached(cacheKey, item.tmdbId, knownType)
      if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return
      setDetail(attachLocalSources(data, allFilms))
      setDetailStatus('ready')
    } catch (err) {
      if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return
      setDetailStatus('error')
      setDetailError(err instanceof Error ? err.message : '影片详情加载失败')
    } finally {
      if (detailAbortRef.current === controller) detailAbortRef.current = null
    }
  }

  // 详情页开到哪条源，就把那台片源服务器提前连上：用户读简介的这几秒足够完成 DNS/TCP/TLS，
  // 点「一起看」进房时少一到两个往返。只连已选定的源，不发探测。
  useEffect(() => {
    if (!detail) return
    const withSources = detail as CatalogDetail & { url?: string; localSources?: PlaybackSource[] }
    warmSourceHosts([withSources.url, ...(withSources.localSources ?? []).map(s => s.url)])
  }, [detail])

  const openCmsFilm = (film: CmsBrowseFilm, adult = false, trigger?: HTMLButtonElement) => {
    const isAdult = adult || Boolean(film.isAdult)
    void openDetail({ ...cmsBrowseToCatalog(film), ...(isAdult ? { isAdult: true } : {}) }, trigger)
  }

  // 1.9.27：静态首包卡片（index.html 内联 #fp-home）先记录待打开 key，React 接管后消费并自动进详情。
  useEffect(() => {
    const win = window as typeof window & { __ouPendingFilmKey?: string }
    const consumePendingFilm = () => {
      const key = win.__ouPendingFilmKey
      if (!key) return
      const film = homeCmsFilms.find(item => item.key === key)
      if (!film) return
      delete win.__ouPendingFilmKey
      openCmsFilm(film)
    }
    consumePendingFilm()
    window.addEventListener('ou:open-film', consumePendingFilm)
    return () => window.removeEventListener('ou:open-film', consumePendingFilm)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [homeCmsFilms])

  const finalizeCloseDetail = () => {
    cancelDetailClose()
    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    detailRequestIdRef.current += 1
    doubanDetailAbortRef.current?.abort()
    doubanDetailAbortRef.current = null
    doubanDetailRequestIdRef.current += 1
    doubanLoadedIdRef.current = null
    const returnFocus = detailReturnFocus.current
    pendingFocusRef.current = returnFocus
    restoreListUrl()
    setDetail(null)
    setDetailStatus('ready')
    setDetailError('')
    setDoubanDetail(null)
    setDeepLoading(false)
    setDeepError('')
  }

  const suggestOpen = (suggestions.length > 0 || suggestLoading || suggestEmptyReady) && searchFocus && !suggestClosed && mode === 'idle'
  const chooseSuggestion = (item: CatalogFilm) => {
    cancelSuggestionFetch()
    setQuery(item.title)
    setRemoteSuggestions([])
    setSuggestPendingKey(null)
    setSearchFocus(false)
    setSuggestClosed(true)
    setSuggestActive(-1)
    void runSearch(item.title)
  }
  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (suggestOpen && suggestions.length > 0) {
        event.preventDefault()
        setSuggestActive(previous => {
          const total = suggestions.length
          if (event.key === 'ArrowDown') return previous < total - 1 ? previous + 1 : 0
          return previous > 0 ? previous - 1 : total - 1
        })
        return
      }
      // Esc 收起建议后，再按 ↓ 或点一下输入框都能把它叫回来，不用删字重打。
      if (event.key === 'ArrowDown' && suggestions.length > 0 && searchFocus && mode === 'idle') {
        event.preventDefault()
        setSuggestClosed(false)
        setSuggestActive(0)
      }
      return
    }
    if (event.key === 'Escape') {
      if (suggestOpen) {
        event.preventDefault()
        setSuggestClosed(true)
        setSuggestActive(-1)
        return
      }
      if (query) {
        event.preventDefault()
        clearSearch()
        window.requestAnimationFrame(() => searchInputRef.current?.focus())
        return
      }
      event.currentTarget.blur()
      return
    }
    if (event.key === 'Enter' && suggestOpen && suggestActive >= 0 && suggestions[suggestActive]) {
      event.preventDefault()
      chooseSuggestion(suggestions[suggestActive])
    }
  }
  const syncChipFade = useCallback(() => {
    const rail = chipsRef.current
    if (!rail) return
    const left = rail.scrollLeft > 2
    const right = rail.scrollLeft + rail.clientWidth < rail.scrollWidth - 2
    const next = left && right ? 'both' : left ? 'left' : right ? 'right' : 'none'
    setChipFade(previous => (previous === next ? previous : next))
  }, [])
  const syncGenreChipFade = useCallback(() => {
    const rail = genreChipsRef.current
    if (!rail) return
    const maxScroll = Math.max(0, rail.scrollWidth - rail.clientWidth)
    const overflow = maxScroll > 2
    setGenreOverflow(previous => (previous === overflow ? previous : overflow))
    if (!overflow) {
      setGenreChipFade(previous => (previous === 'none' ? previous : 'none'))
      return
    }
    const left = rail.scrollLeft > 2
    const right = rail.scrollLeft < maxScroll - 2
    const next = left && right ? 'both' : left ? 'left' : right ? 'right' : 'none'
    setGenreChipFade(previous => (previous === next ? previous : next))
  }, [])
  useEffect(() => {
    if (mode !== 'idle') return
    const rail = chipsRef.current
    if (!rail) return
    syncChipFade()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncChipFade) : null
    observer?.observe(rail)
    window.addEventListener('resize', syncChipFade)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', syncChipFade)
    }
  }, [mode, activeGenre, isNarrow, useCmsHome, syncChipFade])
  useEffect(() => {
    if (mode !== 'idle') return
    const rail = genreChipsRef.current
    if (!rail) return
    syncGenreChipFade()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncGenreChipFade) : null
    observer?.observe(rail)
    rail.addEventListener('scroll', syncGenreChipFade, { passive: true })
    window.addEventListener('resize', syncGenreChipFade)
    return () => {
      observer?.disconnect()
      rail.removeEventListener('scroll', syncGenreChipFade)
      window.removeEventListener('resize', syncGenreChipFade)
    }
  }, [mode, activeGenre, isNarrow, useCmsHome, homeGenreOptions.length, syncGenreChipFade])
  const closeDetail = () => {
    // 正在退场的 200ms 里再按一次 Esc / 点遮罩不重复触发。
    if (detailCloseTimerRef.current !== null) return
    const reduceMotion =
      typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    if (reduceMotion) {
      finalizeCloseDetail()
      return
    }
    setDetailClosing(true)
    detailCloseTimerRef.current = window.setTimeout(() => {
      detailCloseTimerRef.current = null
      finalizeCloseDetail()
    }, 200)
  }

  const retryDetail = () => {
    if (detail) void openDetail(detail)
  }

  return (
    <section className={`discover-panel${mode === 'idle' ? '' : ' is-searching'}${searchFocus ? ' is-search-focus' : ''}`} id="discover" aria-label="影视搜索">
      {mode === 'idle' && heroItems.length === 0 && (homeCmsLoading || trendingLoading) && (
        <div className="hero hero-skeleton" aria-hidden="true" />
      )}
      {mode === 'idle' && heroItems.length > 0 && (
        <HeroCarousel
          items={heroItems}
          onOpen={item => void openDetail(item)}
          inert={Boolean(detail) || deepLoading}
        />
      )}

      <div className={`discover-toolbar${joinOpen ? ' is-joining' : ''}`}>
        <div className="discover-search">
          <form
            className="discover-form"
            onSubmit={event => {
              event.preventDefault()
              setSearchFocus(false)
              void submitSearch()
            }}
          >
            <div className={`search-field${query ? ' has-value' : ''}`}>
              <div className="search-input-shell">
              <input
                ref={searchInputRef}
                value={query}
                role="combobox"
                aria-haspopup="listbox"
                aria-expanded={suggestOpen}
                aria-controls={suggestOpen ? 'search-suggest-list' : undefined}
                aria-autocomplete="list"
                aria-activedescendant={
                  suggestOpen && suggestActive >= 0 && suggestions[suggestActive]
                    ? `search-option-${suggestions[suggestActive].id}`
                    : undefined
                }
                onChange={event => {
                  cancelSuggestionFetch()
                  setQuery(event.target.value)
                  setRemoteSuggestions([])
                  setSuggestPendingKey(null)
                  setSuggestClosed(false)
                  setSuggestActive(-1)
                }}
                onFocus={() => {
                  setSearchFocus(true)
                  setMobileTab('search')
                  setSuggestClosed(false)
                }}
                onClick={() => {
                  if (query && suggestClosed) {
                    setSuggestClosed(false)
                    setSuggestActive(-1)
                  }
                }}
                onBlur={() =>
                  window.setTimeout(() => {
                    setSearchFocus(false)
                    if (mode === 'idle' && !query.trim()) setMobileTab('home')
                  }, 120)
                }
                onKeyDown={handleSearchKeyDown}
                placeholder="搜索电影或剧集"
                aria-label="搜索影视"
                autoComplete="off"
              />
              {query ? (
                <button
                  type="button"
                  className="search-clear-inline"
                  aria-label="清空搜索"
                  title="清空搜索"
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => {
                    clearSearch()
                    window.requestAnimationFrame(() => searchInputRef.current?.focus())
                  }}
                >
                  <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
                    <path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
                  </svg>
                </button>
              ) : (
                !searchFocus && <kbd className="search-kbd" aria-hidden="true">/</kbd>
              )}
              </div>
              {suggestOpen && (
                <div
                  className="search-suggest"
                  id="search-suggest-list"
                  role="listbox"
                  aria-label="搜索建议"
                  aria-busy={suggestLoading || undefined}
                >
                  {suggestions.map((item, position) => (
                    <button
                      key={item.id}
                      id={`search-option-${item.id}`}
                      type="button"
                      role="option"
                      aria-selected={position === suggestActive}
                      className={position === suggestActive ? 'is-active' : undefined}
                      onMouseDown={event => event.preventDefault()}
                      onMouseEnter={() => setSuggestActive(position)}
                      onClick={() => chooseSuggestion(item)}
                    >
                      <span>{item.title}</span>
                      <em>{suggestionMeta(item)}</em>
                    </button>
                  ))}
                  {suggestLoading && suggestions.length < SUGGEST_LIMIT && (
                    <div className="search-suggest-status" role="status" aria-live="polite">
                      <i aria-hidden="true" />
                      正在找更多…
                    </div>
                  )}
                  {suggestions.length === 0 && !suggestLoading && suggestEmptyReady && (
                    <div className="search-suggest-empty" role="status" aria-live="polite">
                      <strong>没找到「{query.trim()}」</strong>
                      <p>检查一下错别字，或者试试更短的片名。</p>
                      {emptyTitleSuggestions.length > 0 && (
                        <div className="search-suggest-guess">
                          <span>你是不是要找：</span>
                          {emptyTitleSuggestions.map(title => (
                            <button
                              key={title}
                              type="button"
                              onMouseDown={event => event.preventDefault()}
                              onClick={() => {
                                setQuery(title)
                                setSuggestClosed(true)
                                setSearchFocus(false)
                                void runSearch(title)
                              }}
                            >
                              {title}
                            </button>
                          ))}
                        </div>
                      )}
                      <button
                        type="button"
                        className="search-empty-cta"
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => {
                          setSearchFocus(false)
                          setSuggestClosed(true)
                          void submitSearch()
                        }}
                      >
                        直接搜索「{query.trim()}」
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
            <button className="primary" type="submit" disabled={!query.trim() || mode === 'loading'} aria-busy={mode === 'loading' ? 'true' : undefined}>
              {mode === 'loading' ? '搜索中' : '搜索'}
            </button>
          </form>

          {onJoinRoom &&
            (joinOpen ? (
              <form className="join-form" onSubmit={submitJoin}>
                <input
                  ref={joinInputRef}
                  value={joinCode}
                  onChange={event => {
                    setJoinCode(event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))
                    setJoinError('')
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Escape') {
                      setJoinOpen(false)
                      setJoinError('')
                    }
                  }}
                  autoFocus
                  autoComplete="off"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  enterKeyHint="go"
                  spellCheck={false}
                  maxLength={6}
                  placeholder="6 位房码"
                  aria-label="输入房码进房"
                  aria-describedby={joinError ? 'join-code-help join-code-error' : 'join-code-help'}
                  aria-invalid={Boolean(joinError)}
                />
                <button type="submit" className="join-submit" disabled={joinCode.length !== 6}>
                  进房
                </button>
                <button
                  type="button"
                  className="join-cancel"
                  onClick={() => {
                    setJoinOpen(false)
                    setJoinError('')
                  }}
                >
                  取消
                </button>
                <span id="join-code-help" className="join-help">
                  <DuoMark size={14} className="join-help-mark" />
                  6 位字母数字，在 TA 发来的邀请链接或消息里；输错或房间过期都会提示。
                </span>
                {joinError ? <span id="join-code-error" className="join-error" role="alert">{joinError}</span> : null}
              </form>
            ) : (
              <button className="join-entry" type="button" onClick={() => setJoinOpen(true)}>
                <DuoMark size={18} className="join-duo-mark" />
                <span className="join-entry-label">TA 给了房码？</span>
                <em>直接进房</em>
              </button>
            ))}
        </div>
      </div>

      {mode === 'idle' && recentSearches.length > 0 && (
        <div className="recent-searches" aria-label="最近搜过">
          <span>最近搜过</span>
          {recentSearches.map(item => (
            <button key={item} type="button" className="recent-search-chip" onClick={() => { setQuery(item); void runSearch(item) }}>
              {item}
            </button>
          ))}
          <button
            type="button"
            className="recent-search-clear"
            aria-label="清空最近搜过"
            onClick={() => { setRecentSearches([]); writeRecentSearches([]) }}
          >
            清空
          </button>
        </div>
      )}

      {mode === 'idle' && useCmsHome && (
        <div className="home-filters" id="home-filter-results" aria-label="选片筛选">
          <div className="home-filter-row" role="group" aria-label="一级类型">
            <span className="home-filter-label">类型</span>
            <div className="genre-chips" ref={chipsRef} data-fade={chipFade} onScroll={syncChipFade}>
              {HOME_CATEGORIES.map(cat => {
                const count = homeFacetCounts.categories[cat] ?? 0
                const disabled = cat !== '全部' && count < 8
                return (
                  <button
                    key={cat}
                    type="button"
                    className={`genre-chip${activeCategory === cat ? ' is-active' : ''}`}
                    aria-pressed={activeCategory === cat}
                    disabled={disabled}
                    title={disabled ? `${cat}可播片不足 8 部，暂不可选` : undefined}
                    onClick={() => applyHomeFilters({ category: cat })}
                  >
                    {cat}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="home-filter-row" role="group" aria-label="题材">
            <span className="home-filter-label">题材</span>
            <div className="genre-chips" ref={genreChipsRef} data-fade={genreChipFade} onScroll={syncGenreChipFade}>
              <button
                type="button"
                className={`genre-chip${activeGenre === '全部' ? ' is-active' : ''}`}
                aria-pressed={activeGenre === '全部'}
                onClick={() => applyHomeFilters({ genre: '全部' })}
              >
                全部题材
              </button>
              {homeGenreOptions.map(genre => {
                const count = homeFacetCounts.genres[genre] ?? 0
                const disabled = count === 0 && activeGenre !== genre
                return (
                  <button
                    key={genre}
                    type="button"
                    className={`genre-chip${activeGenre === genre ? ' is-active' : ''}`}
                    aria-pressed={activeGenre === genre}
                    disabled={disabled}
                    title={disabled ? '当前类型下暂无可播片' : undefined}
                    onClick={() => applyHomeFilters({ genre })}
                  >
                    {genre}
                  </button>
                )
              })}
            </div>
            {genreOverflow && (
              <button
                type="button"
                className="home-genre-more"
                aria-label="题材还有更多，点击查看更多题材"
                onClick={() => {
                  const rail = genreChipsRef.current
                  if (!rail) return
                  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
                  const atEnd = rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 4
                  if (atEnd) {
                    rail.scrollTo({ left: 0, behavior: reduceMotion ? 'auto' : 'smooth' })
                  } else {
                    rail.scrollBy({ left: Math.round(rail.clientWidth * 0.65), behavior: reduceMotion ? 'auto' : 'smooth' })
                  }
                }}
              >
                {genreChipFade === 'left' ? '‹ 回开头' : '更多 ›'}
              </button>
            )}
          </div>

          {hasHomeFilter && (
            <button type="button" className="home-filter-reset" onClick={resetHomeFilters}>
              清空筛选
            </button>
          )}
        </div>
      )}

      {mode === 'idle' && !homeCmsPending && !homeCmsFailed && !useCmsHome && (
        <div
          className="genre-chips"
          role="group"
          aria-label="影片类型"
          ref={chipsRef}
          data-fade={chipFade}
          onScroll={syncChipFade}
        >
          {GENRE_TAGS.map(tag => (
            <button
              key={tag}
              type="button"
              className={`genre-chip${activeGenre === tag ? ' is-active' : ''}`}
              aria-pressed={activeGenre === tag}
              onClick={event => {
                const chip = event.currentTarget
                const rail = chipsRef.current
                if (rail) {
                  const chipRect = chip.getBoundingClientRect()
                  const railRect = rail.getBoundingClientRect()
                  if (chipRect.left < railRect.left + 2 || chipRect.right > railRect.right - 2) {
                    chip.scrollIntoView({
                      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
                      inline: 'center',
                      block: 'nearest',
                    })
                  }
                }
                void selectGenre(tag)
              }}
            >
              {tag}
            </button>
          ))}
        </div>
      )}

      {error && <p className={`discover-error${mode === 'local' ? ' is-warning' : ''}`}>{error}</p>}

      {mode === 'loading' && (
        <div className="catalog-section catalog-search-loading" role="status" aria-live="polite">
          <div className="catalog-trending-head">
            <div>
              <h3>正在搜索「{submitted}」</h3>
              <p>本机结果已经先列出来，远程目录继续加载。</p>
            </div>
            <span className="catalog-search-spinner" aria-hidden="true" />
          </div>
          <div className="catalog-grid" aria-hidden="true">
            {[0, 1, 2, 3].map(index => (
              <div className="catalog-skeleton-card" key={index}>
                <i className="catalog-skeleton-cover" />
                <div className="catalog-skeleton-body">
                  <i />
                  <i />
                  <i />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {mode === 'loading' && localResults.length > 0 && (
        <LocalFilmGrid films={localResults} onPlay={onPlay} title="本机片库先给你" />
      )}

      {searchEmpty && (
        <div className="discover-empty" role="status">
          <strong>没有找到「{submitted}」</strong>
          <span>换中文名、英文名或原名再试；也可以直接从下面的热门里挑一部。</span>
        </div>
      )}

      {mode === 'idle' && homeCmsPending && <HomeRailsSkeleton narrow={isNarrow} />}

      {mode === 'idle' && homeCmsFailed && (
        <div className="discover-empty home-cms-error" role="alert">
          <strong>{homeCmsError || '首页片单暂时没加载出来'}</strong>
          <span>没有拿旧热门糊弄你；检查一下网络，再重新加载一次。</span>
          <button
            type="button"
            onClick={() => {
              setHomeCmsLoading(true)
              setHomeCmsError('')
              setHomeCmsReloadKey(key => key + 1)
            }}
          >
            重新加载
          </button>
        </div>
      )}

      {mode === 'idle' && useCmsHome && hasHomeFilter && railItems.length === 0 && (
        <div className="home-filter-empty" role="status">
          <strong>这个组合暂时没有可播片</strong>
          <span>换个筛选条件，或者直接看全部可播片。</span>
          <button type="button" onClick={resetHomeFilters}>看全部可播片</button>
        </div>
      )}

      {(mode === 'idle' || searchEmpty) &&
        !homeCmsPending &&
        !(mode === 'idle' && homeCmsFailed) &&
        (railItems.length > 0 || topRatedRail.length > 0 || (isAllGenre && unknownRailCatalog.length > 0)) && (
        <section className="home-rails" id="catalog-trending" aria-label={isAllGenre ? homeRailTitle : `${activeGenre}电影`}>
          {railItems.length > 0 && (
          <RevealRail className="home-rail">
            <div className="rail-head">
              <div>
                <h3>{useCmsHome ? homeRailTitle : isAllGenre ? homeRailTitle : `「${activeGenre}」电影`}</h3>
                <p>
                  {searchEmpty
                    ? '先从热门里挑一部'
                    : isAllGenre
                      ? useCmsHome
                        ? `TMDB / 豆瓣已收录，点开就能选源开播${homeCmsUnratedCount > 0 ? `（${homeCmsUnratedCount} 部暂无评分）` : ''}`
                        : '今天大家在看什么'
                      : useCmsHome
                        ? '只列 TMDB / 豆瓣已收录的片子'
                        : '按热度排序'}
                </p>
              </div>
              <div className="rail-actions">
                {recentCount > 0 && (
                  <button
                    className="catalog-recent-link"
                    type="button"
                    onClick={jumpToRecent}
                  >
                    继续看 {recentCount}
                  </button>
                )}
                <span className="rail-count">
                  {useCmsHome
                    ? homeCmsLoading
                      ? '更新中'
                      : `${railItems.length} 部`
                    : !isAllGenre && discoverLoading
                      ? '加载中'
                      : isAllGenre && trendingLoading
                        ? '刷新中'
                        : `${railItems.length} 部`}
                </span>
                {railItems.length > runningRail.length && (
                  <button
                    className="rail-more"
                    type="button"
                    aria-expanded={catalogExpanded}
                    onClick={() => setCatalogExpanded(value => !value)}
                  >
                    {catalogExpanded ? '收起' : '展开全部'}
                  </button>
                )}
                {!useCmsHome && (
                  <RailNav
                    show={runningRailCarousel.showNav}
                    trackId={runningRailCarousel.trackId}
                    label={isAllGenre ? homeRailTitle : `${activeGenre}电影`}
                    prevDisabled={runningRailCarousel.prevDisabled}
                    nextDisabled={runningRailCarousel.nextDisabled}
                    onPrev={runningRailCarousel.prev}
                    onNext={runningRailCarousel.next}
                  />
                )}
              </div>
            </div>
            {useCmsHome ? (
              <div className="catalog-grid rail-grid home-cms-grid" role="list" aria-label={isAllGenre ? `${homeRailTitle}影片` : `${activeGenre}电影`}>
                {(catalogExpanded ? railItems : runningRail).map((item, index) => (
                  <CatalogResultCard
                    key={item.id}
                    item={item}
                    index={index}
                    priority={index < 3}
                    onOpen={trigger => void openDetail(item, trigger)}
                    onPrefetch={() => prefetchDetail(item)}
                  />
                ))}
              </div>
            ) : catalogExpanded ? (
              <>
                <div className="catalog-grid rail-grid">
                  {railItems.map((item, index) => (
                    <CatalogResultCard
                      key={item.id}
                      item={item}
                      index={index}
                      onOpen={trigger => void openDetail(item, trigger)}
                      onPrefetch={() => prefetchDetail(item)}
                    />
                  ))}
                </div>
                {canLoadMore && (
                  <div className="catalog-page-more" aria-live="polite">
                    <button
                      className="catalog-more-btn catalog-page-more-btn"
                      type="button"
                      disabled={catalogMoreLoading}
                      onClick={() => void loadMoreCatalog()}
                    >
                      {catalogMoreLoading ? '正在加载…' : '加载更多'}
                    </button>
                    {catalogMoreError && (
                      <p className="catalog-page-more-error" role="alert">{catalogMoreError}</p>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div
                className="rail-track"
                role="list"
                aria-label={isAllGenre ? `${homeRailTitle}影片` : `${activeGenre}电影`}
                ref={runningRailCarousel.trackRef}
                {...runningRailCarousel.trackProps}
              >
                {runningRail.map((item, index) => (
                  <CatalogResultCard
                    key={item.id}
                    item={item}
                    index={index}
                    priority
                    onOpen={trigger => void openDetail(item, trigger)}
                    onPrefetch={() => prefetchDetail(item)}
                  />
                ))}
              </div>
            )}
          </RevealRail>
          )}

          {isAllGenre && (useCmsHome ? (homeCmsCatalog.length > 0 || topRatedRail.length > 0) : topRatedRail.length > 0) && (
            <RevealRail className="home-rail">
              <div className="rail-head">
                <div>
                  <h3>{useCmsHome ? '高分推荐' : '高分精选'}</h3>
                  <p>{useCmsHome ? '只取 TMDB / 豆瓣真实评分 ≥ 7.0，按分从高到低；不足不凑数' : '先把评分高的看了'}</p>
                </div>
                <div className="rail-actions">
                  <span className="rail-count">{topRatedRail.length} 部</span>
                  {useCmsHome && topRatedRail.length > topRatedPreview && (
                    <button
                      className="rail-more"
                      type="button"
                      aria-expanded={topRatedExpanded}
                      onClick={() => setTopRatedExpanded(value => !value)}
                    >
                      {topRatedExpanded ? '收起' : '展开全部'}
                    </button>
                  )}
                  {!useCmsHome && (
                    <RailNav
                      show={topRatedRailCarousel.showNav}
                      trackId={topRatedRailCarousel.trackId}
                      label="高分精选"
                      prevDisabled={topRatedRailCarousel.prevDisabled}
                      nextDisabled={topRatedRailCarousel.nextDisabled}
                      onPrev={topRatedRailCarousel.prev}
                      onNext={topRatedRailCarousel.next}
                    />
                  )}
                </div>
              </div>
              {useCmsHome ? (
                topRatedRail.length > 0 ? (
                  <div className="catalog-grid rail-grid home-cms-grid home-high-grid" role="list" aria-label="高分推荐影片">
                    {visibleTopRatedRail.map((item, index) => (
                      <CatalogResultCard
                        key={item.id}
                        item={item}
                        index={index}
                        onOpen={trigger => void openDetail(item, trigger)}
                        onPrefetch={() => prefetchDetail(item)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="home-high-empty" role="status">
                    <strong>暂无 TMDB / 豆瓣评分 ≥ 7.0 的已核对影视剧</strong>
                    <span>当前片单评分还没出来，不拿 6.x 或未核对条目凑数；有真实评分后会自动补上。</span>
                  </div>
                )
              ) : (
                <div
                  className="rail-track"
                  role="list"
                  aria-label="高分精选影片"
                  ref={topRatedRailCarousel.trackRef}
                  {...topRatedRailCarousel.trackProps}
                >
                  {topRatedRail.map((item, index) => (
                    <CatalogResultCard
                      key={item.id}
                      item={item}
                      index={index}
                      onOpen={trigger => void openDetail(item, trigger)}
                      onPrefetch={() => prefetchDetail(item)}
                    />
                  ))}
                </div>
              )}
            </RevealRail>
          )}

          {isAllGenre && unknownRailCatalog.length > 0 && (
            <RevealRail className="home-rail home-unknown-rail">
              <div className="rail-head">
                <div>
                  <h3>片源站新上 · 未收录</h3>
                  <p>TMDB / 豆瓣暂无档案，只展示片源，不进「今晚可看」和「高分推荐」</p>
                </div>
                <div className="rail-actions">
                  <span className="rail-count">{unknownRailCatalog.length} 部</span>
                  {unknownRailCatalog.length > unknownPreview && (
                    <button
                      className="rail-more"
                      type="button"
                      aria-expanded={unknownExpanded}
                      onClick={() => setUnknownExpanded(value => !value)}
                    >
                      {unknownExpanded ? '收起' : '展开全部'}
                    </button>
                  )}
                </div>
              </div>
              <div className="catalog-grid rail-grid home-cms-grid home-unknown-grid" role="list" aria-label="未收录 TMDB 豆瓣的片源">
                {visibleUnknownRail.map((item, index) => (
                  <CatalogResultCard
                    key={item.id}
                    item={item}
                    index={index}
                    onOpen={trigger => void openDetail(item, trigger)}
                    onPrefetch={() => prefetchDetail(item)}
                  />
                ))}
              </div>
            </RevealRail>
          )}

          {isNarrow && !catalogExpanded && railItems.length > runningRail.length && (
            <button
              className="catalog-more-btn"
              type="button"
              aria-expanded={catalogExpanded}
              onClick={() => setCatalogExpanded(true)}
            >
              展开全部
            </button>
          )}
        </section>
      )}

      {mode === 'idle' && !useCmsHome && !homeCmsPending && !homeCmsFailed && !isAllGenre && discoverLoading && railItems.length === 0 && (
        <div className="catalog-section catalog-search-loading" role="status" aria-live="polite">
          <div className="catalog-trending-head">
            <div>
              <h3>正在找「{activeGenre}」片</h3>
              <p>按热度排序，稍等。</p>
            </div>
          </div>
          <div className="catalog-grid" aria-hidden="true">
            {[0, 1, 2, 3].map(index => (
              <div className="catalog-skeleton-card" key={index}>
                <i className="catalog-skeleton-cover" />
                <div className="catalog-skeleton-body">
                  <i />
                  <i />
                  <i />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {mode === 'idle' && !useCmsHome && !isAllGenre && !discoverLoading && discoverError && (
        <p className="discover-error is-warning">{discoverError}</p>
      )}

      {mode === 'idle' && !useCmsHome && !trendingLoading && trendingError && (
        <p className="discover-error is-warning">{trendingError}</p>
      )}

      {/* 继续看放到海报墙之后：首屏纯给 hero、类型和海报，历史只当第二屏的快捷入口。 */}
      {mode === 'idle' && librarySlot}

      {mode === 'remote' && results.length > 0 && (
        <>
          <div className="search-result-head">
            <div>
              <strong>影视资料</strong>
              <span>
                「{submitted}」{visibleResults.length === results.length
                  ? `${results.length} 部`
                  : `${visibleResults.length} / ${results.length} 部`}
              </span>
            </div>
            <button type="button" className="search-clear" onClick={clearSearch}>
              清除搜索
            </button>
          </div>
          {showResultFilters && (
            <div className="search-result-tools">
              <div className="search-type-tabs" role="group" aria-label="按类型筛选">
                {(['all', 'movie', 'tv'] as const).map(type => (
                  <button
                    key={type}
                    type="button"
                    className={resultType === type ? 'is-active' : ''}
                    aria-pressed={resultType === type}
                    onClick={() => setResultType(type)}
                  >
                    {RESULT_TYPE_LABELS[type]}
                    <span>{resultTypeCounts[type]}</span>
                  </button>
                ))}
              </div>
              <label className="search-sort">
                <span>排序</span>
                <select
                  value={resultSort}
                  onChange={event => setResultSort(event.target.value as ResultSort)}
                  aria-label="搜索结果排序"
                >
                  {(Object.keys(RESULT_SORT_LABELS) as ResultSort[]).map(sort => (
                    <option key={sort} value={sort}>
                      {RESULT_SORT_LABELS[sort]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          {visibleResults.length > 0 ? (
            <div className="catalog-grid search-result-grid home-cms-grid">
              {visibleResults.map((item, index) => (
                <CatalogResultCard
                  key={item.id}
                  item={item}
                  index={index}
                  onOpen={trigger => void openDetail(item, trigger)}
                    onPrefetch={() => prefetchDetail(item)}
                />
              ))}
            </div>
          ) : (
            <div className="search-filter-empty" role="status">
              <strong>没有符合当前筛选的{resultType === 'tv' ? '剧集' : '电影'}</strong>
              <button type="button" onClick={() => setResultType('all')}>
                看全部 {results.length} 部
              </button>
            </div>
          )}
        </>
      )}

      {mode !== 'loading' && doubanSplit.extras.length > 0 && resultType === 'all' && resultSort === 'relevance' && (
        <section className="db-strip" aria-label="豆瓣补充结果" data-reveal="block">
          <div className="db-strip-head">
            <h3>豆瓣补充 · {doubanSplit.extras.length} 条</h3>
            <span>这些 TMDB 没收录，点开看评分和热评</span>
          </div>
          <div className="db-strip-row">
            {doubanSplit.extras.map(item => (
              <button className="db-chip" type="button" key={item.id} onClick={() => setDoubanOpen(item)}>
                {item.poster ? (
                  <img src={item.poster} alt="" loading="lazy" decoding="async" />
                ) : (
                  <span className="db-chip-fallback">{item.title.slice(0, 1)}</span>
                )}
                <strong>{item.title}</strong>
                <em>{[item.year, item.episode ? `${item.episode} 集` : ''].filter(Boolean).join(' · ')}</em>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 顺序按影牛的页面逻辑：影视资料（TMDB）→ 豆瓣补充 → 在线片源 → 折叠的 18+ 独立分区。 */}
      {mode !== 'idle' && submitted && (cmsLoading || cmsResults.length > 0) && (
        <CmsSearchSection
          query={submitted}
          films={cmsResults}
          loading={cmsLoading}
          expanded={cmsExpanded}
          onToggle={() => setCmsExpanded(value => !value)}
          onOpen={(film, adult, trigger) => openCmsFilm(film, adult, trigger)}
          previewCount={CMS_SEARCH_PREVIEW(isNarrow)}
          narrow={isNarrow}
          sourceCount={cmsSourceCount}
        />
      )}

      {mode !== 'idle' && submitted && cmsExtraResults.length > 0 && (
        <div className="search-cms-extra">
          <button
            type="button"
            className="adult-optin-btn"
            aria-expanded={cmsExtraOpen}
            onClick={() => setCmsExtraOpen(value => !value)}
          >
            {cmsExtraOpen ? '收起预告 / 解说' : `预告 / 解说 / 花絮（${cmsExtraResults.length} 条）`}
          </button>
        </div>
      )}

      {mode !== 'idle' && submitted && cmsExtraOpen && cmsExtraResults.length > 0 && (
        <CmsSearchSection
          query={submitted}
          films={cmsExtraResults}
          loading={false}
          expanded={cmsExpanded}
          onToggle={() => setCmsExpanded(value => !value)}
          onOpen={(film, adult, trigger) => openCmsFilm(film, adult, trigger)}
          previewCount={CMS_SEARCH_PREVIEW(isNarrow)}
          narrow={isNarrow}
        />
      )}

      {mode !== 'idle' && submitted && cmsAdultResults.length > 0 && (
        <div className="adult-optin">
          <button
            type="button"
            className="adult-optin-btn"
            aria-expanded={cmsAdultOpen}
            aria-controls="search-adult-section"
            onClick={() => setCmsAdultOpen(value => !value)}
          >
            <span className="cms-adult-pill">18+</span>
            {cmsAdultOpen ? '收起成人内容' : `显示成人内容（${cmsAdultResults.length} 部）`}
          </button>
          <span className="adult-optin-hint">
            {cmsAdultOpen ? '再次点击可收起' : '默认折叠并排在普通片源之后，点开才显示'}
          </span>
        </div>
      )}

      {mode !== 'idle' && submitted && cmsAdultOpen && cmsAdultResults.length > 0 && (
        <div id="search-adult-section">
          <CmsSearchSection
            query={submitted}
            films={cmsAdultResults}
            loading={false}
            expanded={cmsAdultExpanded}
            onToggle={() => setCmsAdultExpanded(value => !value)}
            onOpen={(film, adult, trigger) => openCmsFilm(film, adult, trigger)}
            previewCount={CMS_SEARCH_PREVIEW(isNarrow)}
            narrow={isNarrow}
            adult
          />
        </div>
      )}

      {mode !== 'loading' && localResults.length > 0 && (
        <LocalFilmGrid
          films={localResults}
          onPlay={onPlay}
          title={mode === 'local' ? '本机片库结果' : '没有远程结果，试试本机片库'}
        />
      )}

      {doubanOpen && (
        <DoubanPanel
          item={doubanOpen}
          onPlay={onPlay}
          onSaveFilm={onSaveFilm}
          onClose={() => setDoubanOpen(null)}
        />
      )}

      {detail && (
        <CatalogDetailModal
          detail={detail}
          films={allFilms}
          progress={progress}
          douban={doubanDetail}
          onPlay={(film, source) => {
            // 从详情直接开播：先把地址栏还原成首页，进房时才不会写成 /m/x?room=…
            restoreListUrl()
            onPlay(film, source)
          }}
          onPlaySolo={
            onPlaySolo
              ? (film, source) => {
                  restoreListUrl()
                  onPlaySolo(film, source)
                }
              : undefined
          }
          onSaveFilm={onSaveFilm}
          onOpenFilm={item => void openDetail(item)}
          onClose={closeDetail}
          status={detailStatus}
          detailError={detailError}
          onRetry={retryDetail}
          closing={detailClosing}
        />
      )}

      {!detail && deepLoading && (
        <DetailStateDialog kind="loading" onClose={closeDetail} />
      )}

      {!detail && !deepLoading && deepError && (
        <DetailStateDialog kind="error" error={deepError} onClose={closeDetail} />
      )}

      {mode === 'local' && localResults.length === 0 && (
        <div className="discover-empty">
          <strong>本机也没有匹配的影片</strong>
          <span>先在「来源管理」添加你有权使用的播放源。</span>
        </div>
      )}

      <nav className="mobile-tabbar" aria-label="手机主导航">
        <button
          type="button"
          className={mobileTab === 'home' ? 'is-active' : undefined}
          aria-current={mobileTab === 'home' ? 'page' : undefined}
          onClick={() => runHomeNav('top')}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path d="M4 10.5 12 4l8 6.5V20h-5.5v-5.5h-5V20H4v-9.5Z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
          </svg>
          <span>首页</span>
        </button>
        <button
          type="button"
          className={mobileTab === 'search' ? 'is-active' : undefined}
          aria-current={mobileTab === 'search' ? 'page' : undefined}
          onClick={() => runHomeNav('search')}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="5.8" fill="none" stroke="currentColor" strokeWidth="1.8" />
            <path d="m15 15 4.4 4.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
          <span>搜索</span>
        </button>
        <button
          type="button"
          className={mobileTab === 'list' ? 'is-active' : undefined}
          aria-current={mobileTab === 'list' ? 'page' : undefined}
          onClick={() => runHomeNav('rail')}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <rect x="3" y="5" width="18" height="14" rx="3" fill="none" stroke="currentColor" strokeWidth="1.7" />
            <path d="M10 9.3v5.4l4.8-2.7z" fill="currentColor" />
          </svg>
          <span>今晚看</span>
        </button>
        <button type="button" onClick={() => onOpenSettings?.()}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path d="M4 7h9M18 7h2M4 17h2M11 17h9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            <circle cx="15.5" cy="7" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.7" />
            <circle cx="8.5" cy="17" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.7" />
          </svg>
          <span>设置</span>
        </button>
      </nav>
    </section>
  )
}
