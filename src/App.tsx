import { useEffect, useMemo, useRef, useState } from 'react'
import { Toaster, toast } from 'sonner'
import * as Dialog from '@radix-ui/react-dialog'
import { Player } from './components/Player'
import { ResumePromptDialog } from './components/ResumePromptDialog'
import { DiscoverPanel } from './components/DiscoverPanel'
import { InstallButton } from './components/InstallButton'
import { AdminPanel } from './components/AdminPanel'
import { SettingsSheet } from './components/SettingsSheet'
import { APP_VERSION } from './version'
import { DEMO_FILMS, defaultSource, filmUrl, sourcesOf, type Film, type FilmSource } from './lib/library'
import { prefetchHls } from './lib/hls-prefetch'
import {
  cmsLineIdOf,
  isLineBad,
  isLineLocked,
  isLineWatermarked,
  lineHealthOf,
  lineSpeedLabel,
  type LineSpeedLabel,
  linePreferenceScore,
  setLineWatermarked,
  markLineVersionMismatch,
} from './lib/line-probe'
import { rememberLine } from './lib/last-line'
import { isLineBlocked, lineCleanlinessOf, lineTrustLabel, refreshLineCleanliness, registerLineSource } from './lib/line-cleanliness'
import { submitFeedback } from './lib/feedback'
import { useRoom, type LinkState } from './lib/use-room'
import { applySystemMotionPreference, usePreferences } from './lib/prefs'
import { installGlobalDiagnostics, reportDiagnostic } from './lib/telemetry'
import { isCmsApi, parseHttpUrl, titleFromUrl } from './lib/sources'
import {
  deleteFilm,
  listFilms,
  listProgress,
  saveFilm,
  saveProgress,
  type DiagnosticRecord,
  type PlaybackProgress,
} from './lib/db'
import type { RoomTakeover, SyncEvent } from './lib/types'
import { guestTakeoverDecision, takeoverNoticeText, type GuestTakeoverReason } from './lib/takeover'
import { buildLineEpisodeMeta, seriesPlayableEpisodeCount, EMPTY_LINE_META } from './lib/episodes'
import { filmLineCanAttempt, filmLineTrustOf, hasFreshFirstFrameProbe, hasVerifiedFilmLine } from './lib/playback-trust'
import {
  buildCmsPlayable,
  cmsLineOptions,
  findCmsEpisode,
  parseCmsFilmId,
  parseCmsSourceId,
  alignLineIndex,
  searchCms,
} from './lib/cms'

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/**
 * 随机字节。crypto.getRandomValues 只在安全上下文（https / localhost）里存在，
 * 局域网 IP、应用内浏览器、部分电视与车机 WebView 上会是 undefined——
 * 没有兜底的话建房会直接抛错，用户点「创建房间」毫无反应。
 */
function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  const webCrypto = globalThis.crypto
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    webCrypto.getRandomValues(bytes)
    return bytes
  }
  for (let index = 0; index < length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  return bytes
}

function makeCode(): string {
  return Array.from(randomBytes(6), byte => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('')
}

function normalizeCode(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6)
}

/** 只有建房那一端会记住自己是房主；加入者永远拿不到解散入口。 */
function roomHostKey(code: string): string {
  return `only-us-host-${code}`
}

function buildTakeover(peerId: string, baseVersion: number, reason: string): RoomTakeover {
  return { peerId, at: Date.now(), baseVersion, reason: reason.slice(0, 200) }
}

/**
 * execCommand('copy') 兜底。异步剪贴板在下面这些环境里会 reject 甚至不存在：
 * 应用内浏览器（微信 / QQ / 钉钉）、非安全上下文、iframe 未授权 clipboard-write、
 * 页面失焦、用户拒绝剪贴板权限。这些场景下只有老接口还能真的把链接写进剪贴板。
 */
function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false
  let area: HTMLTextAreaElement | null = null
  const selection = document.getSelection()
  const savedRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
  try {
    area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.setAttribute('aria-hidden', 'true')
    // 必须在视口内可聚焦，但又要完全看不见：固定定位到屏幕外 + 透明。
    area.style.position = 'fixed'
    area.style.top = '0'
    area.style.left = '-9999px'
    area.style.opacity = '0'
    area.style.fontSize = '16px'
    document.body.appendChild(area)
    area.focus({ preventScroll: true })
    area.select()
    area.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    return Boolean(ok)
  } catch {
    return false
  } finally {
    if (area?.parentNode) area.parentNode.removeChild(area)
    if (savedRange && selection) {
      selection.removeAllRanges()
      selection.addRange(savedRange)
    }
  }
}

/**
 * 复制文本：异步剪贴板 → execCommand → 抛错（由调用方展示可手动复制的链接）。
 * 绝不静默失败：拿不到链接时用户必须看得到链接本身。
 */
async function copyText(text: string): Promise<void> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      /* 权限被拒 / 页面失焦 / iframe 策略禁止：继续走老接口 */
    }
  }
  if (legacyCopy(text)) return
  throw new Error('copy unavailable')
}

function makeSourceId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `s-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function makeFilmId(): string {
  if (typeof crypto.randomUUID === 'function') return `film-${crypto.randomUUID()}`
  return `film-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/**
 * 房间链路横幅。断网时用户最需要两件东西：
 * 1. 知道“是我这边断了，不是 TA 走了”；
 * 2. 超过 15 秒还没自己恢复，给一个能点的按钮。
 * 平时不存在，不占像素。
 */
function LinkBar({ link, since, onRetry }: { link: LinkState; since: number; onRetry: () => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (link === 'ok') return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [link])
  if (link === 'ok') return null
  const seconds = since ? Math.max(0, Math.round((now - since) / 1000)) : 0
  return (
    <div className={`link-bar is-${link}`} role="status" aria-live="polite">
      <i aria-hidden="true" />
      {link === 'weak' ? (
        <span>网络不稳 · 正在自动重试</span>
      ) : (
        <span>
          你掉线了 · 正在重连{seconds >= 3 ? `（${seconds} 秒）` : '…'}
        </span>
      )}
      {link === 'lost' && seconds >= 15 ? (
        <button type="button" onClick={onRetry}>
          重新连接
        </button>
      ) : null}
    </div>
  )
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

/** 片源名里混着采集站技术标识：只留看得懂的中文段。 */
function shortSourceName(name: string): string {
  const parts = name.split(' · ').filter(part => /[\u4e00-\u9fa5]/.test(part))
  return parts.length > 0 ? parts.join(' · ') : name
}

/** 线路 chip 只留站点名：`金鹰资源 · 预告片` → `金鹰资源`，房主和加入者的标签才对得上。 */
function lineChipName(name: string): string {
  const base = name.split(' · ')[0]?.trim()
  return base || name
}

/** 继续看按「同一部片」归并：统一按清理后的片名，避免同剧不同集/CMS 双 key 各占一张卡。 */
function continueFilmKey(film: Film): string {
  const title = film.title
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
    .replace(/(完结季|完结篇|完结版|完结|大结局|全集|合集|完整版|未删减版)$/u, '')
    .replace(/(第[一二三四五六七八九十\d]+季|season\d+)$/i, '')
    .replace(/[（(]?\d{4}[）)]?$/u, '')
  return `title:${title}`
}

/** 房间侧栏线路标签：与详情/本机片源共用 lineSpeedLabel，按影片 × 线路读真实可播账本，不额外发探测。 */
function roomLineHealthTag(lineId: string, filmKey?: string): LineSpeedLabel | null {
  return lineSpeedLabel(lineId, filmKey)
}

/** 房间侧栏默认只露当前线路 + 健康度前 2；其余线路收进「更多线路（N）」。 */
const ROOM_LINE_PREVIEW_LIMIT = 3
function previewRoomLines<T>(
  items: T[],
  currentKey: string | undefined,
  keyOf: (item: T) => string,
  scoreOf: (item: T) => number,
): { visible: T[]; hiddenCount: number } {
  if (items.length <= ROOM_LINE_PREVIEW_LIMIT) return { visible: items, hiddenCount: 0 }
  const current = currentKey ? items.find(item => keyOf(item) === currentKey) : undefined
  const rest = items
    .filter(item => item !== current)
    .map((item, index) => ({ item, index, score: scoreOf(item) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(entry => entry.item)
  const slots = ROOM_LINE_PREVIEW_LIMIT - (current ? 1 : 0)
  const visible = [...(current ? [current] : []), ...rest.slice(0, slots)]
  return { visible, hiddenCount: items.length - visible.length }
}

function ContinueCard({
  film,
  time,
  duration,
  onContinue,
  onRemove,
}: {
  film: Film
  time: number
  duration: number
  onContinue: () => void
  onRemove: () => void
}) {
  const percent = duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0
  const showTrack = percent >= 1
  const [posterBroken, setPosterBroken] = useState(false)
  const started = time >= 3
  return (
    <div className="continue-card" data-reveal="card">
      <button className="continue-main" type="button" onClick={onContinue}>
        <span
          className="continue-cover"
          style={{ background: `linear-gradient(135deg, ${film.tone[0]}, ${film.tone[1]})` }}
        >
          {film.poster && !posterBroken ? (
            <img src={film.poster} alt="" loading="lazy" decoding="async" onError={() => setPosterBroken(true)} />
          ) : (
            <span className="film-cover-fallback" aria-hidden="true">{film.title.slice(0, 1)}</span>
          )}
          {showTrack && (
            <span className="continue-track" aria-hidden="true"><i style={{ width: `${percent}%` }} /></span>
          )}
        </span>
        <span className="continue-meta">
          <strong>{film.title}</strong>
          <span>
            {started ? (
              <>看到 {formatClock(time)}{duration > 0 && <span className="continue-total"> / {formatClock(duration)}</span>}</>
            ) : (
              '已保存 · 从头播放'
            )}
          </span>
        </span>
      </button>
      <button
        className="continue-remove"
        type="button"
        onClick={onRemove}
        aria-label={`从片库移除《${film.title}》`}
        title="从片库移除"
      >
        <svg viewBox="0 0 12 12" width="9" height="9" aria-hidden="true">
          <path d="M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  )
}

function App() {
  const params = new URLSearchParams(window.location.search)
  const initialCode = normalizeCode(params.get('room') ?? '')

  // 邀请链接直接进房：?room=CODE 已携带房码，不再让用户多点一次“加入”。
  // /admin 路径进后台控制台（owner 专用，不在主导航暴露）。
  // /m/:id 是详情深链：它带 ?room= 时也要先看片，房码留在 state 里，点「和 TA 一起看」再进房。
  const isAdminPath = window.location.pathname.replace(/\/+$/, '') === '/admin'
  const isDetailPath = /^\/m\//.test(window.location.pathname)
  const [view, setView] = useState<'landing' | 'room' | 'admin'>(
    isAdminPath ? 'admin' : !isDetailPath && initialCode.length === 6 ? 'room' : 'landing',
  )
  const [code, setCode] = useState(initialCode)
  // 单人观看：默认双人；仅详情页点「自己先看」进入，静默房间复用现有 Player。
  const [solo, setSolo] = useState(false)
  const [codeError, setCodeError] = useState('')
  // 只有本地新开房才允许服务端建空房间；输错房码/过期链接必须被明确拒绝。
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [films, setFilms] = useState<Film[]>([])
  const [libraryUndo, setLibraryUndo] = useState<{ film: Film; progress?: PlaybackProgress } | null>(null)
  // 房码胶囊和「分享」是两个独立入口，共用同一个布尔值会互相把「已复制」状态串过去。
  const [copied, setCopied] = useState<'' | 'pill' | 'share'>('')
  // 自动复制失败时，把链接摊开让用户手动复制——不能点了没反应。
  const [inviteFallback, setInviteFallback] = useState('')
  // 空房间里「复制房码」是独立动作：只发改 6 位码，不发长链接。
  const [copiedCode, setCopiedCode] = useState(false)
  const [localSourceId, setLocalSourceId] = useState('')
  const [roomFailoverNotice, setRoomFailoverNotice] = useState('')
  const [playFailureOpen, setPlayFailureOpen] = useState(false)
  const [playFailureLines, setPlayFailureLines] = useState<Array<{ sourceId: string; name: string; reason: string }>>([])
  const [failoverPref, setFailoverPref] = useState<'clean' | 'fast' | ''>(() => {
    try {
      const raw = window.localStorage.getItem('only-us-failover-pref')
      return raw === 'clean' || raw === 'fast' ? raw : ''
    } catch { return '' }
  })
  const [cleanChoice, setCleanChoice] = useState<{ fromId: string; fromName: string; toId: string; toName: string; source?: FilmSource; takeoverReason?: GuestTakeoverReason } | null>(null)
  const saveFailoverPref = (value: 'clean' | 'fast') => {
    setFailoverPref(value)
    try { window.localStorage.setItem('only-us-failover-pref', value) } catch { /* ignore */ }
  }
  const playFailureReasonRef = useRef('')
  const [appPrefs] = usePreferences()
  const appPrefsRef = useRef(appPrefs)
  appPrefsRef.current = appPrefs
  const roomAutoAttemptsRef = useRef<{ key: string; attempts: Array<{ lineId: string; sourceId: string; name: string; reason: string }> }>({ key: '', attempts: [] })
  const [progress, setProgress] = useState<PlaybackProgress[]>([])
  const [pendingStart, setPendingStart] = useState<{ film: Film; source?: FilmSource; time: number } | null>(null)
  const [resumePrompt, setResumePrompt] = useState<{
    film: Film
    source?: FilmSource
    time: number
    mode: 'film' | 'solo'
  } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [leaveConfirm, setLeaveConfirm] = useState(false)
  // 建房者才能解散房间；身份记在 sessionStorage，刷新页面也还认得自己是房主。
  const [isHost, setIsHost] = useState(
    () => initialCode.length === 6 && window.sessionStorage.getItem(roomHostKey(initialCode)) === '1',
  )
  const [dissolveConfirm, setDissolveConfirm] = useState(false)
  // 房间右栏默认看选集，点「详情」切到简介。
  const [sidePanel, setSidePanel] = useState<'episodes' | 'info'>('episodes')
  const [linesExpandedFor, setLinesExpandedFor] = useState<string | null>(null)
  const [, refreshWatermark] = useState(0)
  // 首页导航浮在影片大图上：页面顶上时透明，滚过之后变成毛玻璃，保证字能看清。
  const [navSolid, setNavSolid] = useState(false)
  useEffect(() => {
    const sync = () => setNavSolid(window.scrollY > 40)
    sync()
    window.addEventListener('scroll', sync, { passive: true })
    return () => window.removeEventListener('scroll', sync)
  }, [])

  // 动效偏好跟随系统「减弱动态效果」，不再单独占一个站内开关。
  useEffect(() => applySystemMotionPreference(), [])

  // 全局兜底：JS 崩了、Promise 没人接，也要留一条痕迹，否则用户只会说"白屏了"。
  useEffect(() => {
    installGlobalDiagnostics(() => ({ roomCode: code || undefined, version: APP_VERSION }))
  }, [code])

  const openSettings = () => {
    setSettingsOpen(true)
  }

  const runHomeNav = (target: 'top' | 'search' | 'rail') => {
    window.dispatchEvent(new CustomEvent('only-us-home-nav', { detail: target }))
  }

  // 手机上键盘弹起会遮住输入框（iPhone 上固定定位的容器不会自己变矮，页面也不会自动让位）。
  // 输入框获得焦点后，等键盘动画结束：弹层收矮并抬到键盘上方；普通页面（首页搜索框）直接把页面滚上去。
  useEffect(() => {
    if (!window.matchMedia('(max-width: 640px)').matches) return
    const keepVisible = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)) return
      const overlay = target.closest<HTMLElement>('.settings-sheet, .catalog-modal')
      const backdrop = overlay?.parentElement as HTMLElement | null
      const reset = () => {
        if (overlay) overlay.style.maxHeight = ''
        if (backdrop) backdrop.style.paddingBottom = ''
      }
      const timer = window.setTimeout(() => {
        const visible = window.visualViewport?.height
        if (overlay && backdrop && visible && visible < window.innerHeight) {
          // iPhone：键盘盖住的是布局视口的下半部分，固定定位的弹层不会自己让开，这里手动抬到键盘上方。
          overlay.style.maxHeight = `${Math.round(visible * 0.96)}px`
          backdrop.style.paddingBottom = `${Math.round(window.innerHeight - visible)}px`
        }
        requestAnimationFrame(() => {
          const rect = target.getBoundingClientRect()
          if (!visible) {
            target.scrollIntoView({ block: 'center', behavior: 'smooth' })
            return
          }
          if (overlay) {
            target.scrollIntoView({ block: 'center', behavior: 'smooth' })
            return
          }
          // 普通页面：把输入框挪到可视区上三分之一处，离键盘留出余量。
          const desiredTop = Math.round(visible * 0.35)
          if (rect.top > desiredTop) {
            window.scrollBy({ top: rect.top - desiredTop, behavior: 'smooth' })
          }
        })
      }, 320)
      target.addEventListener('blur', () => {
        window.clearTimeout(timer)
        reset()
      }, { once: true })
    }
    document.addEventListener('focusin', keepVisible)
    return () => document.removeEventListener('focusin', keepVisible)
  }, [])
  const roomStageRef = useRef<HTMLElement | null>(null)
  const playerTimeRef = useRef(0)
  const playerDurationRef = useRef(0)
  const roomIssueHandledRef = useRef('')
  const roomFailoverTimerRef = useRef<number | null>(null)
  const guestTakeoverTimerRef = useRef<number | null>(null)
  const conflictNoticeRef = useRef(0)
  const roomGuardRef = useRef({ isHost: false, solo: false, peerCount: 0, hostLastSeenAt: null as number | null, version: 0 })
  const roomLineHistoryRef = useRef<string[]>([])
  const lineDurationsRef = useRef<Map<string, number>>(new Map())
  const pendingVersionShiftRef = useRef<{ from: string; to: string; oldDuration: number } | null>(null)
  const lastProgressSaveRef = useRef<Record<string, number>>({})
  const autoSavedRef = useRef<Set<string>>(new Set())
  // 只有本地新开房才允许服务端建空房间；输错房码/过期链接必须被明确拒绝，而不是静默进空房。
  const room = useRoom(view === 'room' ? code : null, creatingRoom)
  useEffect(() => {
    roomGuardRef.current = { isHost, solo, peerCount: room.peerCount, hostLastSeenAt: room.hostLastSeenAt, version: room.version }
  }, [isHost, solo, room.peerCount, room.hostLastSeenAt, room.version])
  const roomStateRef = useRef(room.state)
  useEffect(() => {
    void refreshLineCleanliness().then(() => refreshWatermark(value => value + 1))
  }, [])
  // 进房先核验房码：服务端确认房间存在/创建成功前，不展示可分享的房码与邀请入口。
  const roomChecking = view === 'room' && !room.ready && !room.gone && room.status !== 'error'
  const roomUnavailable = view === 'room' && (room.gone || room.status === 'error')
  const canShareRoom = view === 'room' && room.ready && !room.gone

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [loaded, savedProgress] = await Promise.all([listFilms(), listProgress()])
        if (cancelled) return
        setFilms(loaded)
        setProgress(savedProgress)
      } catch {
        // 本机库读失败时保持空库，首页在线目录照常可用。
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const allFilms = useMemo(() => [...films, ...DEMO_FILMS], [films])

  useEffect(() => {
    roomStateRef.current = room.state
  }, [room.state])

  useEffect(() => () => {
    if (roomFailoverTimerRef.current !== null) window.clearTimeout(roomFailoverTimerRef.current)
    if (guestTakeoverTimerRef.current !== null) window.clearTimeout(guestTakeoverTimerRef.current)
  }, [])

  const active = useMemo<Film | null>(() => {
    if (!room.state.url && !room.state.filmId) return null
    if (room.state.filmId) {
      const byId = allFilms.find(film => film.id === room.state.filmId)
      if (byId) return byId
    }
    // 加入者本机没有采集站索引：用房间带来的线路清单还原「在线片源」，
    // 否则会退化成「我的片源 · 默认源」，选集消失、也换不了线。
    const shared = room.state.sourceList
    if (room.state.filmId.startsWith('cms-') && shared && shared.length > 0) {
      const sources: FilmSource[] = shared.map(item => ({
        id: item.id,
        filmId: room.state.filmId,
        name: item.name,
        url: item.url,
        proxyUrl: item.proxyUrl,
        directUrl: item.directUrl,
        type: 'hls',
        priority: 0,
        createdAt: 0,
        updatedAt: 0,
        lastCheckStatus: 'unknown',
      }))
      return {
        id: room.state.filmId,
        title: room.state.title || '在线片源',
        subtitle: '在线片源',
        url: room.state.url,
        license: '在线片源',
        note: '跟随房间加载',
        tone: ['var(--accent-violet)', 'var(--info)'],
        sources,
        defaultSourceId: room.state.sourceId || sources[0]?.id,
      }
    }
    const byUrl = allFilms.find(film => sourcesOf(film).some(source => source.url === room.state.url))
    if (byUrl) return byUrl
    return {
      id: 'custom',
      title: room.state.title || '自定义片源',
      subtitle: '外部直链',
      url: room.state.url,
      license: '外部片源',
      note: '由房内成员加载',
      tone: ['var(--ink-sub)', 'var(--bg-3)'],
    }
  }, [allFilms, room.state.url, room.state.title, room.state.filmId, room.state.sourceList, room.state.sourceId])

  const activeSource = useMemo<FilmSource | undefined>(() => {
    if (!active) return undefined
    const list = sourcesOf(active)
    return list.find(source => source.id === room.state.sourceId) ?? defaultSource(active)
  }, [active, room.state.sourceId])

  // 房间页只讲人话：「苹果CMS 聚合」这类来源标识对用户没有意义。
  const activeLabel = active ? (active.license === '苹果CMS 聚合' ? '在线片源' : active.license) : ''

  const playingSourceId = useMemo(() => {
    if (localSourceId && active && sourcesOf(active).some(source => source.id === localSourceId)) {
      return localSourceId
    }
    return room.state.sourceId
  }, [localSourceId, active, room.state.sourceId])

  // 聚合片的地址会随源站策略变化（直连/代理）：进房时按索引重建一次，
  // 旧片库里存的代理地址才不会一直 502。
  const activeSources = useMemo<FilmSource[]>(() => {
    if (!active) return []
    if (active.cms && active.cmsEpisode) {
      // 房间状态里的当前地址若已经是代理路径，重建索引时保持同一条线代理优先，
      // 否则 Player 会按 id 匹配回直连地址，白白多撞一次 403 再回退。
      const currentSourceId = room.state.sourceId || ''
      const preferProxy = /\/api\/hls(?:\?|$)/.test(room.state.url || '') && currentSourceId.startsWith('cms-')
      const playable = buildCmsPlayable(active.cms, active.cmsEpisode.lineId, active.cmsEpisode.index, { preferProxy })
      if (playable?.film.sources?.length) return playable.film.sources
    }
    return sourcesOf(active)
  }, [active, room.state.sourceId, room.state.url])

  // 三处片源文案（顶部状态 / 错误卡 / 右栏当前片源）都取本机真正在用的线路，自动换线后立刻一致。
  const playingSource = useMemo<FilmSource | undefined>(() => {
    return (
      activeSources.find(source => source.id === playingSourceId) ??
      activeSources.find(source => source.id === activeSource?.id) ??
      activeSource
    )
  }, [activeSources, playingSourceId, activeSource])

  const playingSourceName = playingSource?.name
    ? shortSourceName(playingSource.name)
    : activeSource?.name
      ? shortSourceName(activeSource.name)
      : ''

  const progressByFilm = useMemo(() => {
    const map = new Map<string, PlaybackProgress>()
    for (const item of progress) {
      if (item.completed || item.time < 3) continue
      map.set(item.filmId, item)
    }
    return map
  }, [progress])

  const progressByFilmAll = useMemo(() => {
    const map = new Map<string, PlaybackProgress>()
    for (const item of progress) map.set(item.filmId, item)
    return map
  }, [progress])

  // 本机片库里的所有影片都保留直链；按最近观看时间排在前面。
  const savedFilms = useMemo(() => {
    return films.toSorted((a, b) => {
      const aProgress = progressByFilmAll.get(a.id)?.updatedAt ?? 0
      const bProgress = progressByFilmAll.get(b.id)?.updatedAt ?? 0
      return bProgress - aProgress || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })
  }, [films, progressByFilmAll])

  // 继续看展示层按剧归并：只收「真实看过（有 >=3 秒且已 5 秒确认的进度）」的片，
  // 开播失败只入片库不写进度，不能污染继续看；同一部剧不同集保留最近观看的一条。
  const continueFilms = useMemo(() => {
    const seen = new Set<string>()
    const merged: Film[] = []
    for (const film of savedFilms) {
      if (!progressByFilm.has(film.id)) continue
      const key = continueFilmKey(film)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(film)
    }
    return merged
  }, [savedFilms, progressByFilm])

  // 房间加载的任何直链都会自动落进本机片库，B 端看过也不会丢源。
  useEffect(() => {
    if (view !== 'room' || !room.state.url) return
    // 采集站聚合片由房间自带的线路身份还原；落成本机「默认源」只会把身份降级、污染片库。
    if (parseCmsFilmId(room.state.filmId)) return
    const parsed = parseHttpUrl(room.state.url)
    if (!parsed || isCmsApi(parsed)) return
    // 在线片源的真实地址由聚合结果自己落库（含线路/剧集索引），这里不再存一份重复的“自定义直链”。
    if (parsed.pathname === '/api/hls') return
    const normalized = parsed.toString()
    if (autoSavedRef.current.has(normalized)) return
    if (allFilms.some(film => sourcesOf(film).some(source => source.url === normalized))) return

    autoSavedRef.current.add(normalized)
    const now = Date.now()
    const filmId = makeFilmId()
    const source: FilmSource = {
      id: makeSourceId(),
      filmId,
      name: '默认源',
      url: normalized,
      type: 'auto',
      priority: 0,
      createdAt: now,
      updatedAt: now,
      lastCheckStatus: 'unknown',
    }
    const film: Film = {
      id: filmId,
      title: room.state.title || active?.title || titleFromUrl(parsed),
      subtitle: '自动保存的直链',
      url: normalized,
      license: '我的片源',
      note: '看过即保存，可直接重开',
      tone: active?.tone ?? ['var(--accent-violet)', 'var(--info)'],
      poster: active?.poster,
      sources: [source],
      defaultSourceId: source.id,
      createdAt: now,
      updatedAt: now,
      tmdbId: active?.tmdbId,
      mediaType: active?.mediaType,
      originalTitle: active?.originalTitle,
      year: active?.year,
      overview: active?.overview,
      backdrop: active?.backdrop,
      genres: active?.genres,
      runtime: active?.runtime,
    }
    void saveFilm(film)
      .then(saved => {
        setFilms(previous => [saved, ...previous.filter(item => item.id !== saved.id)])
      })
      .catch(err => {
        reportDiagnostic({ stage: 'runtime', reason: err instanceof Error ? err.message : '直链自动保存失败' })
      })
  }, [active, allFilms, room.state.filmId, room.state.title, room.state.url, view])

  // B 端进房时本机没有这部聚合片的线路/剧集索引，按片名回查一次补全，房间页两边都能切线路、切集。
  const cmsHydrateRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (view !== 'room') return
    const parsed = parseCmsFilmId(room.state.filmId)
    if (!parsed) return
    if (allFilms.some(film => film.id === room.state.filmId && film.cms)) return
    const title = room.state.title
    if (!title || cmsHydrateRef.current.has(parsed.key)) return
    cmsHydrateRef.current.add(parsed.key)

    let cancelled = false
    void searchCms(title)
      .then(async result => {
        if (cancelled) return
        const hit = result.films.find(film => film.key === parsed.key)
        const episode = hit ? findCmsEpisode(hit, parsed.episode) : null
        if (!hit || !episode) return
        const playable = buildCmsPlayable(hit, episode.line.id, episode.index)
        if (!playable) return
        const saved = await saveFilm(playable.film)
        if (cancelled) return
        setFilms(previous => [saved, ...previous.filter(item => item.id !== saved.id)])
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [allFilms, room.state.filmId, room.state.title, view])


  const resumeTimeOf = (filmId: string): number => {
    const saved = progressByFilm.get(filmId)
    if (!saved) return 0
    // 已经看到片尾附近就当看完，从头开始，不再往前 5 秒。
    if (saved.duration > 0 && saved.time >= saved.duration - 5) return 0
    return saved.time
  }

  const persistProgress = (filmId: string, sourceId: string | undefined, time: number, duration: number, force = false) => {
    if (!filmId || filmId === 'custom' || time < 3 || !Number.isFinite(duration) || duration <= 0) return
    const key = `${filmId}:${sourceId ?? ''}`
    const now = Date.now()
    if (!force && now - (lastProgressSaveRef.current[key] ?? 0) < 4500) return
    lastProgressSaveRef.current[key] = now
    const record: PlaybackProgress = {
      filmId,
      sourceId,
      time,
      duration,
      updatedAt: now,
      completed: duration > 0 && time >= duration - 3,
    }
    void saveProgress(record)
      .then(() => {
        setProgress(previous => [record, ...previous.filter(item => item.filmId !== record.filmId)])
      })
      .catch(err => {
        reportDiagnostic({ stage: 'runtime', reason: err instanceof Error ? err.message : '播放进度写入失败' })
      })
  }

  const enterRoom = (nextCode: string, push = true, isCreating = false, soloMode = false): boolean => {
    const normalized = normalizeCode(nextCode)
    if (normalized.length !== 6) {
      setCodeError('房码是 6 位字母或数字')
      return false
    }
    setCreatingRoom(isCreating)
    setSolo(soloMode)
    setCodeError('')
    const host = Boolean(isCreating) || Boolean(window.sessionStorage.getItem(roomHostKey(normalized)))
    if (isCreating) window.sessionStorage.setItem(roomHostKey(normalized), '1')
    setIsHost(host)
    setCode(normalized)
    setView('room')
    // 单人观看不把房号写进地址栏：刷新回默认双人首页，也不会被误当成邀请链接；返回键仍能回首页。
    if (soloMode) {
      const state = { solo: true }
      if (push) window.history.pushState(state, '', window.location.pathname)
      else window.history.replaceState(state, '', window.location.pathname)
    } else if (push) {
      // pushState 让返回键回到首页，而不是直接退出站点；从等待页挑片回房时用 replace，避免堆历史。
      window.history.pushState({ room: normalized }, '', `${window.location.pathname}?room=${normalized}`)
    } else {
      window.history.replaceState({ room: normalized }, '', `${window.location.pathname}?room=${normalized}`)
    }
    // 从首页热点区点进来时页面还停在原来的滚动位置，会把播放页画面顶上裁掉一截。
    window.scrollTo(0, 0)
    return true
  }

  const createRoom = () => {
    const nextCode = makeCode()
    enterRoom(nextCode, true, true)
  }

  const createSoloRoom = () => {
    const nextCode = makeCode()
    enterRoom(nextCode, true, true, true)
  }

  // 只清页面态、不碰 history——浏览器返回键由 popstate 调用，不能再 replaceState 一次。
  const resetRoomState = () => {
    // 真退出（点返回/浏览器回退）：房间里只剩自己时让服务端立刻回收房号。
    room.leaveRoom()
    if (active) {
      persistProgress(active.id, playingSourceId || activeSource?.id, playerTimeRef.current, playerDurationRef.current, true)
    }
    setView('landing')
    setSolo(false)
    setPendingStart(null)
    setCopied('')
    setCopiedCode(false)
    setInviteFallback('')
    setLocalSourceId('')
    setCodeError('')
    setSettingsOpen(false)
    // 退房后不能把旧房码留在内存里：详情页再次「和 TA 一起看」会误把旧房码当成当前房间去 join。
    setCode('')
    setCreatingRoom(false)
    window.scrollTo(0, 0)
  }

  const leaveRoom = () => {
    setLeaveConfirm(false)
    if (normalizeCode(code).length === 6) window.sessionStorage.removeItem(roomHostKey(normalizeCode(code)))
    setIsHost(false)
    resetRoomState()
    window.history.replaceState({}, '', window.location.pathname)
  }

  // 手机点左上角 logo 就退房，TA 那边立刻变空房。只有自己一个人时不啰嗦，人多才拦一下。
  const requestLeave = () => {
    if (!solo && room.peerCount > 0) {
      setLeaveConfirm(true)
      return
    }
    leaveRoom()
  }

  // 建房者解散：房号立即失效，另一端下一次心跳/轮询就会被请回首页。
  const dissolveRoom = async () => {
    const current = normalizeCode(code)
    setDissolveConfirm(false)
    const ok = await room.dissolveRoom()
    if (!ok) {
      setCodeError('解散失败，房间还在；稍后再试或直接退出')
      return
    }
    window.sessionStorage.removeItem(roomHostKey(current))
    setIsHost(false)
    resetRoomState()
    window.history.replaceState({}, '', window.location.pathname)
    setCodeError('房间已解散，房号已经失效')
  }

  // 「先去挑片」：人回首页浏览，房码留着——挑完片回到同一个房，不新开一个把对方丢在空房。
  const browseForFilm = () => {
    setView('landing')
    window.history.replaceState({}, '', window.location.pathname)
    window.scrollTo(0, 0)
  }

  // 返回键/手势：URL 不再带 room 就退回首页，别把人困在房间里或直接退出站点。
  useEffect(() => {
    const onPopState = () => {
      const roomParam = new URLSearchParams(window.location.search).get('room')
      if (!roomParam) resetRoomState()
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, active?.id])

  const inviteLink = `${window.location.origin}${window.location.pathname}?room=${code}`
  const copiedTimerRef = useRef<number | undefined>(undefined)
  const fallbackInputRef = useRef<HTMLInputElement>(null)

  const copyInvite = async (target: 'pill' | 'share') => {
    // 房间还没核验成功时，不把尚不可用的房号/链接发出去。
    if (!canShareRoom) {
      setCopied('')
      setInviteFallback('')
      return
    }
    if (normalizeCode(code).length !== 6) {
      setCopied('')
      setInviteFallback('')
      setCodeError('房码还没生成，请重新创建房间')
      return
    }
    try {
      await copyText(inviteLink)
      window.clearTimeout(copiedTimerRef.current)
      setCopied(target)
      setInviteFallback('')
      setCodeError('')
      copiedTimerRef.current = window.setTimeout(() => setCopied(''), 1800)
    } catch {
      // 自动复制被拦下时给出可见出口：把链接摊开、自动全选，用户长按即可复制。
      setCopied('')
      setInviteFallback(inviteLink)
    }
  }

  useEffect(() => () => window.clearTimeout(copiedTimerRef.current), [])

  const codeTimerRef = useRef<number | undefined>(undefined)

  // 只复制 6 位房码：念给对方 / 贴进输入框，比整条链接更适合口播。
  const copyCode = async () => {
    if (!canShareRoom) {
      setCopiedCode(false)
      return
    }
    const normalized = normalizeCode(code)
    if (normalized.length !== 6) {
      setCodeError('房码还没生成，请重新创建房间')
      return
    }
    try {
      await copyText(normalized)
      window.clearTimeout(codeTimerRef.current)
      setCopiedCode(true)
      setCodeError('')
      codeTimerRef.current = window.setTimeout(() => setCopiedCode(false), 1800)
    } catch {
      setCodeError('复制不了，直接把这 6 位念给对方吧')
    }
  }

  useEffect(() => () => window.clearTimeout(codeTimerRef.current), [])

  useEffect(() => {
    if (!inviteFallback) return
    const input = fallbackInputRef.current
    input?.focus({ preventScroll: true })
    input?.select()
    // 浮层必须能关掉，否则复制一直失败时它会永久压住播放器。
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setInviteFallback('')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [inviteFallback])

  const upsertFilm = async (input: Film): Promise<Film> => {
    const saved = await saveFilm(input)
    setFilms(prev => [saved, ...prev.filter(film => film.id !== saved.id)])
    return saved
  }

  useEffect(() => {
    if (!libraryUndo) return
    const timer = window.setTimeout(() => setLibraryUndo(null), 5200)
    return () => window.clearTimeout(timer)
  }, [libraryUndo])

  const removeSavedFilm = async (film: Film) => {
    const saved = progressByFilmAll.get(film.id)
    const snapshot = saved ? { ...saved } : undefined
    try {
      await deleteFilm(film.id)
      setFilms(prev => prev.filter(item => item.id !== film.id))
      setProgress(prev => prev.filter(item => item.filmId !== film.id))
      setLibraryUndo({ film, progress: snapshot })
    } catch (err) {
      reportDiagnostic({ stage: 'runtime', reason: err instanceof Error ? err.message : '移出片库失败' })
    }
  }

  const undoRemoveSavedFilm = async () => {
    const snapshot = libraryUndo
    if (!snapshot) return
    setLibraryUndo(null)
    try {
      await saveFilm(snapshot.film)
      if (snapshot.progress) await saveProgress(snapshot.progress)
      setFilms(prev => [snapshot.film, ...prev.filter(item => item.id !== snapshot.film.id)])
      if (snapshot.progress) {
        const restored = snapshot.progress
        setProgress(prev => [restored, ...prev.filter(item => item.filmId !== restored.filmId)])
      }
    } catch (err) {
      reportDiagnostic({ stage: 'runtime', reason: err instanceof Error ? err.message : '恢复片库失败' })
    }
  }

  // 房间状态里带一份线路摘要：加入者本机没有采集站索引时，靠它显示并切换线路。
  // 状态上限 12KB（functions/lib/room.ts）：超了先丢代理地址，再丢尾部线路——宁可少一条
  // 回退通道，也不能让建房直接 413。
  const sharedSourcesOf = (film: Film) => {
    const list = (film.sources ?? [])
      .slice(0, 12)
      // 存原名（不截短），chip 渲染时再归一到站点名，副标题仍能显示「· 预告片」
      .map(item => ({
        id: item.id,
        name: item.name.slice(0, 80),
        url: item.url.slice(0, 600),
        // 加入者也要能在直连 / 代理之间回退；只给 url 的话，代理被源站风控时只能干等换线。
        proxyUrl: item.proxyUrl?.slice(0, 600),
        directUrl: item.directUrl?.slice(0, 600),
      }))
    if (JSON.stringify(list).length > 9_000) {
      for (const item of list) {
        item.proxyUrl = undefined
        item.directUrl = undefined
      }
    }
    while (list.length > 1 && JSON.stringify(list).length > 9_000) list.pop()
    return list
  }

  const playFilm = (film: Film, explicitSource?: FilmSource, startTime?: number, autoPlay = false) => {
    const source = explicitSource ?? defaultSource(film) ?? sourcesOf(film)[0]
    if (!source) return
    prefetchHls(source)
    setPlayFailureOpen(false)
    setRoomFailoverNotice('')
    roomAutoAttemptsRef.current = { key: `${film.id}|${film.cmsEpisode?.name ?? ''}`, attempts: [] }
    // 没有显式指定进度时，从本机保存的观看位置继续；双方都会跳到同一时间点。
    const time = startTime ?? resumeTimeOf(film.id)
    room.push({
      filmId: film.id,
      sourceId: source.id,
      sourceProvider: source.provider,
      url: source.url,
      title: film.title,
      sourceList: sharedSourcesOf(film),
      dirtyLines: [],
      // 单人「自己先看」直接起播；浏览器拦截自动播放时播放器会给「点击继续播放」。
      // 双人仍从暂停态开始，等两个人都在画面里再点播放。
      paused: !autoPlay,
      time,
      event: 'load',
    })
  }

  const startRecent = (film: Film, time: number) => {
    prefetchHls(defaultSource(film) ?? sourcesOf(film)[0])
    if (view === 'room') {
      playFilm(film, undefined, time)
      return
    }
    setPendingStart({ film, time })
    // 从空房间跳去挑片时房码还在——回到同一个房，别新开一个把对方留在空房。
    if (normalizeCode(code).length === 6) enterRoom(code, false)
    else createRoom()
  }

  const beginStartFilm = (film: Film, source: FilmSource | undefined, time: number) => {
    prefetchHls(source ?? defaultSource(film) ?? sourcesOf(film)[0])
    if (view === 'room') {
      playFilm(film, source, time)
      return
    }
    setPendingStart({ film, source, time })
    if (normalizeCode(code).length === 6) enterRoom(code, false)
    else createRoom()
  }

  // 首页点内置影片：有旧进度时先问「继续上次 / 从头看」，再建房间或直接加载。
  const startFilm = (film: Film, source?: FilmSource) => {
    const saved = resumeTimeOf(film.id)
    if (saved >= 3) {
      setResumePrompt({ film, source, time: saved, mode: 'film' })
      return
    }
    beginStartFilm(film, source, saved)
  }

  // 详情页「自己先看」：同样先问续播；始终新开一个静默房间，不复用双人房码。
  const startSoloFilm = (film: Film, source?: FilmSource) => {
    const saved = resumeTimeOf(film.id)
    if (saved >= 3) {
      setResumePrompt({ film, source, time: saved, mode: 'solo' })
      return
    }
    prefetchHls(source ?? defaultSource(film) ?? sourcesOf(film)[0])
    setPendingStart({ film, source, time: saved })
    createSoloRoom()
  }

  const resolveResumePrompt = (fromStart: boolean) => {
    const prompt = resumePrompt
    setResumePrompt(null)
    if (!prompt) return
    const time = fromStart ? 0 : prompt.time
    if (prompt.mode === 'solo') {
      prefetchHls(prompt.source ?? defaultSource(prompt.film) ?? sourcesOf(prompt.film)[0])
      setPendingStart({ film: prompt.film, source: prompt.source, time })
      createSoloRoom()
      return
    }
    beginStartFilm(prompt.film, prompt.source, time)
  }

  useEffect(() => {
    if (!pendingStart || view !== 'room' || !room.ready) return
    playFilm(pendingStart.film, pendingStart.source, pendingStart.time, solo)
    setPendingStart(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingStart, view, room.ready, solo])

  const switchSource = (
    film: Film,
    source: FilmSource,
    dirtyLines?: string[],
    options?: { takeover?: RoomTakeover; expectedVersion?: number },
  ) => {
    prefetchHls(source)
    const time = playerTimeRef.current || room.state.time
    room.push(
      {
        filmId: film.id,
        sourceId: source.id,
        sourceProvider: source.provider,
        url: source.url,
        title: film.title,
        sourceList: sharedSourcesOf(film),
        dirtyLines: dirtyLines ?? room.state.dirtyLines,
        paused: room.state.paused,
        time,
        event: 'sourceChange',
        ...(options?.takeover ? { takeover: options.takeover } : {}),
      },
      options?.expectedVersion !== undefined ? { expectedVersion: options.expectedVersion } : undefined,
    )
  }

  // 房间里切线路 / 切集：走同一条 room.push 通道，两端一起换。
  const cmsIndex = active?.cms
  const cmsEpisodeInfo = active?.cmsEpisode
  const cmsReference =
    cmsIndex && cmsEpisodeInfo ? cmsIndex.lines.find(line => line.id === cmsEpisodeInfo.lineId) ?? cmsIndex.lines[0] : undefined
  const sharedCmsLineId = parseCmsSourceId(room.state.sourceId)?.lineId ?? cmsEpisodeInfo?.lineId
  const localCmsLineId = localSourceId ? parseCmsSourceId(localSourceId)?.lineId : null
  const cmsLineId =
    localCmsLineId && cmsIndex?.lines.some(line => line.id === localCmsLineId) ? localCmsLineId : sharedCmsLineId
  const activeCmsLineId = cmsLineId ?? cmsReference?.id
  // 房间脏线名单：本次房间任一端反馈过的线，双端同步生效，默认收进「更多线路」。
  const roomDirtyLines = useMemo(() => new Set(room.state.dirtyLines ?? []), [room.state.dirtyLines])
  const isRoomLineDirty = (lineId: string) => roomDirtyLines.has(lineId) || isLineWatermarked(lineId)
  const roomCleanTitle = active?.title || room.state.title || ''
  // 登记线路→源站名，源站级脏名单（后台配置或本机）只凭 lineId 也能命中。
  useEffect(() => {
    for (const line of cmsIndex?.lines ?? []) registerLineSource(line.id, line.sourceName)
    for (const source of activeSources) {
      const id = cmsLineIdOf(source.id) ?? source.id
      registerLineSource(id, source.name.split(' · ')[0])
    }
  }, [cmsIndex, activeSources])
  const allCmsOptions =
    cmsIndex && cmsReference && cmsEpisodeInfo ? cmsLineOptions(cmsIndex, cmsReference, cmsEpisodeInfo.index) : []
  const cmsOptions = allCmsOptions.filter(option => !isLineBlocked(option.line.id))
  const cleanCmsOptions = cmsOptions.filter(option => !isRoomLineDirty(option.line.id))
  const cmsPreviewPool =
    cleanCmsOptions.length > 0
      ? cmsOptions.filter(option => option.line.id === activeCmsLineId || !isRoomLineDirty(option.line.id))
      : cmsOptions
  const cmsLinePreviewRaw = previewRoomLines(
    cmsPreviewPool,
    activeCmsLineId && cmsPreviewPool.some(option => option.line.id === activeCmsLineId) ? activeCmsLineId : undefined,
    option => option.line.id,
    option => linePreferenceScore(option.line.id),
  )
  const cmsLinePreview = { ...cmsLinePreviewRaw, hiddenCount: cmsOptions.length - cmsLinePreviewRaw.visible.length }
  const fallbackSourceList = active?.sources ?? []
  const fallbackCurrentSourceId = playingSourceId || room.state.sourceId || activeSource?.id
  const fallbackLineIdOf = (source: FilmSource) => cmsLineIdOf(source.id) ?? source.id
  const cleanFallbackSources = fallbackSourceList.filter(source => !isRoomLineDirty(fallbackLineIdOf(source)))
  const fallbackPreviewPool =
    cleanFallbackSources.length > 0
      ? fallbackSourceList.filter(source => source.id === fallbackCurrentSourceId || !isRoomLineDirty(fallbackLineIdOf(source)))
      : fallbackSourceList
  const fallbackLinePreviewRaw = previewRoomLines(
    fallbackPreviewPool,
    fallbackCurrentSourceId,
    source => source.id,
    source => linePreferenceScore(fallbackLineIdOf(source)),
  )
  const fallbackLinePreview = {
    ...fallbackLinePreviewRaw,
    hiddenCount: fallbackSourceList.length - fallbackLinePreviewRaw.visible.length,
  }
  const roomLineListId = 'room-line-chips'
  const roomLinesExpanded = Boolean(active && linesExpandedFor === active.id)
  const toggleRoomLines = () => {
    if (!active) return
    setLinesExpandedFor(current => (current === active.id ? null : active.id))
  }
  // 当前线路取自房间共享的 sourceId，B 端补全索引后也能定位到 A 正在用的那条线。
  const cmsCurrentLine = cmsIndex?.lines.find(line => line.id === cmsLineId) ?? cmsReference
  const cmsCurrentIndex =
    cmsReference && cmsEpisodeInfo && cmsCurrentLine
      ? cmsCurrentLine.id === cmsReference.id
        ? cmsEpisodeInfo.index
        : alignLineIndex(cmsCurrentLine, cmsReference, cmsEpisodeInfo.index)
      : -1
  const cmsRoomLine = cmsCurrentLine ?? cmsReference
  // 房内线路 chip 要按期数显示，选集网格按可播放分段；整组线路只算一次，避免每条线路重复解析。
  const cmsRoomLineMetaById = useMemo(() => {
    const map = new Map<string, ReturnType<typeof buildLineEpisodeMeta>>()
    if (cmsIndex) for (const line of cmsIndex.lines) map.set(line.id, buildLineEpisodeMeta(line))
    return map
  }, [cmsIndex])
  const cmsRoomEpisodeMeta = cmsRoomLine
    ? (cmsRoomLineMetaById.get(cmsRoomLine.id) ?? buildLineEpisodeMeta(cmsRoomLine))
    : EMPTY_LINE_META
  const cmsRoomEpisodeTotal = cmsIndex ? seriesPlayableEpisodeCount(cmsIndex.lines) : cmsRoomEpisodeMeta.maxNumber

  const switchCmsLine = (
    nextLineId: string,
    dirtyLines?: string[],
    options?: { takeover?: RoomTakeover; expectedVersion?: number; autoFailover?: boolean },
  ) => {
    if (!active || !cmsIndex || !cmsEpisodeInfo || !cmsReference) return
    if (!options?.autoFailover) {
      roomAutoAttemptsRef.current = { key: roomAttemptKey(), attempts: [] }
      // 手动切线先把上一条线路留下的换线横幅/旧 toast 收掉，避免新线路已就绪还挂着旧状态。
      if (roomFailoverTimerRef.current !== null) {
        window.clearTimeout(roomFailoverTimerRef.current)
        roomFailoverTimerRef.current = null
      }
      setRoomFailoverNotice('')
      toast.dismiss()
    }
    const option = cmsLineOptions(cmsIndex, cmsReference, cmsEpisodeInfo.index).find(item => item.line.id === nextLineId)
    if (!option) return
    const oldDuration = activeCmsLineId ? lineDurationsRef.current.get(activeCmsLineId) : undefined
    if (oldDuration && oldDuration > 0 && activeCmsLineId && activeCmsLineId !== nextLineId) {
      pendingVersionShiftRef.current = { from: activeCmsLineId, to: nextLineId, oldDuration }
    }
    const playable = buildCmsPlayable(cmsIndex, option.line.id, option.index, {
      preferProxy: lineHealthOf(option.line.id)?.path === 'proxy',
    })
    if (!playable) return
    void upsertFilm({
      ...active,
      sources: playable.film.sources,
      cmsEpisode: playable.film.cmsEpisode,
      note: playable.film.note,
    })
      .then(saved => {
        const source = saved.sources?.find(item => item.id === playable.source.id) ?? playable.source
        switchSource(saved, source, dirtyLines, options)
      })
      .catch(err => reportDiagnostic({ stage: 'runtime', reason: err instanceof Error ? err.message : '切换线路失败' }))
  }

  const handleCleanFallbackChoice = (from: FilmSource, next: FilmSource) => {
    const fromLine = cmsLineIdOf(from.id) ?? ''
    const nextLine = cmsLineIdOf(next.id) ?? ''
    if (!nextLine) return
    // 自动换线只落已验证干净线；候选未抽检/已标水印时必须让用户选（即使之前选过「快」偏好也不静默切过去）。
    if (failoverPref === 'clean') {
      showRoomFailoverNotice('没有已验证干净的备用线路，按你的偏好停留；可在下方线路列表手动选线或等它恢复', 7000)
      return
    }
    setCleanChoice({
      fromId: fromLine,
      fromName: (from.name || '当前线路').split(' · ')[0],
      toId: nextLine,
      toName: (next.name || '未抽检线路').split(' · ')[0],
    })
  }

  const resolveCleanChoice = (mode: 'stay' | 'switch') => {
    const choice = cleanChoice
    setCleanChoice(null)
    if (!choice) return
    if (mode === 'stay') {
      saveFailoverPref('clean')
      showRoomFailoverNotice('保留干净线路，等它恢复；随时可以在线路列表手动换线', 7000)
      return
    }
    saveFailoverPref('fast')
    if (!choice.toId) return
    if (choice.source && active) {
      const guard = roomGuardRef.current
      const takeover = choice.takeoverReason
        ? buildTakeover(room.selfPeerId, guard.version, `用户选择未抽检线路：${choice.toName}`)
        : undefined
      switchSource(active, choice.source, undefined, takeover ? { takeover, expectedVersion: guard.version } : undefined)
      return
    }
    if (!solo && !isHost && choice.takeoverReason) {
      const guard = roomGuardRef.current
      const takeover = buildTakeover(room.selfPeerId, guard.version, `用户选择未抽检线路：${choice.toName}`)
      switchCmsLine(choice.toId, undefined, { takeover, expectedVersion: guard.version })
      return
    }
    switchCmsLine(choice.toId)
  }

  const clearRoomFailoverNotice = () => {
    if (roomFailoverTimerRef.current !== null) {
      window.clearTimeout(roomFailoverTimerRef.current)
      roomFailoverTimerRef.current = null
    }
    setRoomFailoverNotice('')
  }

  const showRoomFailoverNotice = (text: string, ms = 4200) => {
    if (!appPrefsRef.current.syncNotice) return
    setRoomFailoverNotice(text)
    if (roomFailoverTimerRef.current !== null) window.clearTimeout(roomFailoverTimerRef.current)
    roomFailoverTimerRef.current = window.setTimeout(() => {
      roomFailoverTimerRef.current = null
      setRoomFailoverNotice('')
    }, ms)
  }

  // 自动换线候选：未封禁/未锁/未判坏/不在本片熔断期，脏线放最后；同层按本片真实成功 > 主动首帧 > 健康账本排。
  const pickNextRoomLineId = (exclude: string[]): string | undefined => {
    const filmKey = cmsIndex?.key ?? ''
    const candidates = cmsOptions.filter(
      option =>
        !exclude.includes(option.line.id) &&
        !isLineBlocked(option.line.id) &&
        !(filmKey
          ? !filmLineCanAttempt(filmKey, option.line.id)
          : isLineLocked(option.line.id) || isLineBad(option.line.id)),
    )
    const recentSuccess = filmKey
      ? candidates.filter(option => !isRoomLineDirty(option.line.id) && hasVerifiedFilmLine(filmKey, option.line.id))
      : []
    const firstFrame = !recentSuccess.length && filmKey
      ? candidates.filter(option => !isRoomLineDirty(option.line.id) && hasFreshFirstFrameProbe(filmKey, option.line.id))
      : []
    const pool = recentSuccess.length > 0 ? recentSuccess : firstFrame.length > 0 ? firstFrame : candidates
    const ranked = pool.sort((a, b) => {
      const dirtyA = isRoomLineDirty(a.line.id) ? 1 : 0
      const dirtyB = isRoomLineDirty(b.line.id) ? 1 : 0
      if (dirtyA !== dirtyB) return dirtyA - dirtyB
      if (filmKey && recentSuccess.length > 0) {
        return filmLineTrustOf(filmKey, a.line.id).ms - filmLineTrustOf(filmKey, b.line.id).ms
      }
      if (filmKey && firstFrame.length > 0) {
        return filmLineTrustOf(filmKey, b.line.id).firstFrameAt - filmLineTrustOf(filmKey, a.line.id).firstFrameAt
      }
      return linePreferenceScore(b.line.id) - linePreferenceScore(a.line.id)
    })
    return ranked[0]?.line.id
  }

  const roomAttemptKey = () => `${active?.id ?? ''}|${cmsEpisodeInfo?.name ?? ''}`

  const recordRoomFailure = (failedLineId: string, reason: string) => {
    const key = roomAttemptKey()
    if (roomAutoAttemptsRef.current.key !== key) roomAutoAttemptsRef.current = { key, attempts: [] }
    const attempts = roomAutoAttemptsRef.current.attempts
    if (!attempts.some(item => item.lineId === failedLineId)) {
      const option = cmsOptions.find(item => item.line.id === failedLineId)
      attempts.push({
        lineId: failedLineId,
        sourceId: `cms-${failedLineId}-e1`,
        name: option?.line.sourceName || failedLineId.split(':').pop() || '当前线路',
        reason: reason || '线路加载失败',
      })
    }
    return attempts
  }

  const failAllRoomLines = (attempts: Array<{ lineId: string; sourceId: string; name: string; reason: string }>, fallbackReason: string) => {
    const detail = attempts.map(item => `${shortSourceName(item.name)}（${item.reason}）`).join('；')
    playFailureReasonRef.current = attempts.length > 1
      ? `已自动尝试 ${attempts.length} 条线路均失败：${detail}`
      : fallbackReason
    setPlayFailureLines(attempts.map(item => ({ sourceId: item.sourceId, name: item.name, reason: item.reason })))
    setPlayFailureOpen(true)
  }

  const announceRoomLineSwitch = (nextLineId: string, fromLineId?: string, reason?: string) => {
    const nextName = cmsOptions.find(item => item.line.id === nextLineId)?.line.sourceName || '备用线路'
    const fromName = cmsOptions.find(item => item.line.id === fromLineId)?.line.sourceName || '原线路'
    const time = playerTimeRef.current || roomStateRef.current.time || 0
    showRoomFailoverNotice(`正在从「${fromName}」自动换到「${nextName}」· 原因：${reason || '线路加载失败'} · 进度 ${formatClock(time)} 已保留, 对方同步中`, 9000)
  }

  // 房主统一决策：收到失败上报后按测速/可用顺序自动切下一条，最多自动尝试 3 条（含首条），全失败才出错误卡。
  const performHostRoomFailover = (failedLineId: string, reason: string) => {
    if (!active || !cmsIndex || solo) return
    const attempts = recordRoomFailure(failedLineId, reason)
    if (!appPrefsRef.current.autoFailover) {
      failAllRoomLines(attempts, `${reason || '线路加载失败'}（自动换线已关闭，可手动选线）`)
      return
    }
    if (attempts.length >= 3) {
      failAllRoomLines(attempts, '已自动尝试 3 条线路均失败')
      return
    }
    const nextLineId = pickNextRoomLineId(attempts.map(item => item.lineId))
    if (!nextLineId) {
      failAllRoomLines(attempts, '没有其他可用线路')
      return
    }
    const baseTime = playerTimeRef.current || roomStateRef.current.time || 0
    announceRoomLineSwitch(nextLineId, failedLineId, reason)
    switchCmsLine(nextLineId, undefined, { autoFailover: true })
    if (roomFailoverTimerRef.current !== null) window.clearTimeout(roomFailoverTimerRef.current)
    roomFailoverTimerRef.current = window.setTimeout(() => {
      const stillLine = parseCmsSourceId(roomStateRef.current.sourceId)?.lineId ?? roomStateRef.current.sourceId
      const noProgress = playerTimeRef.current <= baseTime + 1
      if (stillLine === nextLineId && noProgress) {
        performHostRoomFailover(nextLineId, '换线后 10 秒仍未出画面')
      }
    }, 10_000)
  }

  // 非房主端：房主在场只上报 lineIssue；房主刚离线先等 30 秒宽限期；宽限满或从未见房主时，
  // 带 rooms.version CAS + takeover 审计标记接管换线，避免房主 10 秒内重连回来出现双头决策。
  const performGuestRoomTakeover = (failedLineId: string, reason: string, takeoverReason: GuestTakeoverReason) => {
    if (solo || isHost || !active) return
    const guard = roomGuardRef.current
    const takeover = buildTakeover(room.selfPeerId, guard.version, `${takeoverReason}: ${reason || '线路加载失败'}`)
    // 本机有采集站索引：同样按测速/可用顺序自动切，最多 3 条（含首条）；全失败才出错误卡。
    if (cmsIndex && cmsEpisodeInfo && cmsReference) {
      const attempts = recordRoomFailure(failedLineId, reason)
      if (!appPrefsRef.current.autoFailover) {
        failAllRoomLines(attempts, `${reason || '线路加载失败'}（自动换线已关闭，可手动选线）`)
        return
      }
      if (attempts.length >= 3) {
        failAllRoomLines(attempts, '已自动尝试 3 条线路均失败')
        return
      }
      const nextLineId = pickNextRoomLineId(attempts.map(item => item.lineId))
      if (!nextLineId) {
        failAllRoomLines(attempts, '没有其他可用线路')
        return
      }
      announceRoomLineSwitch(nextLineId, failedLineId, takeoverNoticeText(takeoverReason))
      showRoomFailoverNotice(takeoverNoticeText(takeoverReason), 8000)
      switchCmsLine(nextLineId, undefined, { takeover, expectedVersion: guard.version, autoFailover: true })
      return
    }

    // 加入者只拿到房间 sourceList（没有本机 CMS 索引）：只挑已验证干净线，绝不自动跳到未抽检/脏线。
    const failedSourceId = activeSource?.id || roomStateRef.current.sourceId
    const attempts = recordRoomFailure(failedLineId, reason)
    if (!appPrefsRef.current.autoFailover) {
      failAllRoomLines(attempts, `${reason || '线路加载失败'}（自动换线已关闭，可手动选线）`)
      return
    }
    if (attempts.length >= 3) {
      failAllRoomLines(attempts, '已自动尝试 3 条线路均失败')
      return
    }
    const candidates = activeSources
      .filter(source => {
        if (source.id === failedSourceId) return false
        const lineId = fallbackLineIdOf(source)
        return (
          lineId !== failedLineId &&
          !attempts.some(item => item.lineId === lineId) &&
          !isLineLocked(lineId) &&
          !isLineBad(lineId)
        )
      })
      .sort((a, b) => linePreferenceScore(fallbackLineIdOf(b)) - linePreferenceScore(fallbackLineIdOf(a)))
    const nextSource = candidates[0]
    if (!nextSource) {
      failAllRoomLines(attempts, '没有其他可用线路')
      return
    }
    announceRoomLineSwitch(fallbackLineIdOf(nextSource), failedLineId, takeoverNoticeText(takeoverReason))
    showRoomFailoverNotice(takeoverNoticeText(takeoverReason), 8000)
    void switchSource(active, nextSource, undefined, { takeover, expectedVersion: guard.version })
  }

  const reportRoomLineIssue = (reason: string, sourceId?: string) => {
    if (solo || isHost || !active) return
    const failedLineId = sourceId
      ? parseCmsSourceId(sourceId)?.lineId ?? sourceId
      : activeCmsLineId ?? (activeSource ? fallbackLineIdOf(activeSource) : '')
    if (!failedLineId) return
    const guard = roomGuardRef.current
    const decision = guestTakeoverDecision({
      solo: guard.solo,
      isHost: guard.isHost,
      peerCount: guard.peerCount,
      hostLastSeenAt: guard.hostLastSeenAt,
      now: Date.now(),
    })
    if (decision.allowed) {
      performGuestRoomTakeover(failedLineId, reason, decision.reason)
      return
    }
    room.push({
      event: 'lineIssue',
      lineIssue: { lineId: failedLineId, reason: reason.slice(0, 80), at: Date.now(), by: room.selfPeerId },
    })
    if (decision.reason === 'host-offline-grace') {
      const seconds = Math.max(1, Math.ceil(decision.remainingMs / 1000))
      showRoomFailoverNotice(`房主暂时离线，保留 30 秒宽限期（约 ${seconds} 秒后才可接管换线）…`, 9000)
      if (guestTakeoverTimerRef.current !== null) window.clearTimeout(guestTakeoverTimerRef.current)
      guestTakeoverTimerRef.current = window.setTimeout(() => {
        const currentLine = parseCmsSourceId(roomStateRef.current.sourceId)?.lineId ?? roomStateRef.current.sourceId
        if (currentLine !== failedLineId) return
        const latest = roomGuardRef.current
        const retry = guestTakeoverDecision({
          solo: latest.solo,
          isHost: latest.isHost,
          peerCount: latest.peerCount,
          hostLastSeenAt: latest.hostLastSeenAt,
          now: Date.now(),
        })
        if (retry.allowed) performGuestRoomTakeover(failedLineId, `${reason}（宽限期满接管）`, retry.reason)
        else if (retry.reason === 'partner-present') {
          showRoomFailoverNotice('房主已回到房间，继续等房主统一换线…', 8000)
        }
      }, decision.remainingMs + 150)
      return
    }
    showRoomFailoverNotice('已告诉房间这条线路有问题，正在等对方统一换线…', 9000)
    // 房主在场：10 秒没动静再提醒一次，由房主选择，guest 不私自切线。
    window.setTimeout(() => {
      const currentLine = parseCmsSourceId(roomStateRef.current.sourceId)?.lineId ?? roomStateRef.current.sourceId
      if (currentLine !== failedLineId) return
      room.push({
        event: 'lineIssue',
        lineIssue: { lineId: failedLineId, reason: `${reason.slice(0, 60)}（仍待处理）`, at: Date.now(), by: room.selfPeerId },
      })
      showRoomFailoverNotice('仍在等房主选择线路；也可以请对方在线路列表手动切换', 8000)
    }, 10_000)
  }

  // CAS 冲突说明另一端已更新房间状态，use-room 已切到权威快照；这里只负责提示。
  useEffect(() => {
    if (!room.takeoverConflictAt || room.takeoverConflictAt === conflictNoticeRef.current) return
    conflictNoticeRef.current = room.takeoverConflictAt
    showRoomFailoverNotice('另一端已更新房间状态，已自动对齐最新线路与进度', 7000)
  }, [room.takeoverConflictAt])

  useEffect(() => {
    if (!activeCmsLineId) return
    const history = roomLineHistoryRef.current
    if (history[history.length - 1] !== activeCmsLineId) history.push(activeCmsLineId)
    if (history.length > 8) history.shift()
  }, [activeCmsLineId])

  useEffect(() => {
    if (!isHost || solo || !active) return
    const issue = room.state.lineIssue
    if (!issue || issue.by === room.selfPeerId) return
    const key = `${issue.at}:${issue.lineId}`
    if (roomIssueHandledRef.current === key) return
    roomIssueHandledRef.current = key
    const currentLine = parseCmsSourceId(room.state.sourceId)?.lineId ?? activeCmsLineId ?? (activeSource ? fallbackLineIdOf(activeSource) : '')
    if (issue.lineId && currentLine && issue.lineId !== currentLine) return
    performHostRoomFailover(issue.lineId || currentLine || '', issue.reason || '对方线路失败')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isHost, solo, active, room.state.lineIssue, activeCmsLineId])

  const switchCmsEpisode = (index: number) => {
    if (!cmsIndex || !cmsCurrentLine) return
    const playable = buildCmsPlayable(cmsIndex, cmsCurrentLine.id, index, {
      preferProxy: lineHealthOf(cmsCurrentLine.id)?.path === 'proxy',
    })
    if (!playable) return
    void upsertFilm(playable.film)
      .then(saved => {
        const source = saved.sources?.find(item => item.id === playable.source.id) ?? playable.source
        playFilm(saved, source)
      })
      .catch(err => reportDiagnostic({ stage: 'runtime', reason: err instanceof Error ? err.message : '切换集数失败' }))
  }

  /** 任一端点「当前线路有水印」：记入本次房间脏名单，并双端同步切到下一条干净线；进度沿用 playerTimeRef。 */
  const flagRoomCmsWatermark = () => {
    if (!activeCmsLineId || !cmsCurrentLine) return
    const sourceName = cmsCurrentLine.sourceName
    setLineWatermarked(activeCmsLineId, true, sourceName)
    refreshWatermark(value => value + 1)
    const at = playerTimeRef.current || room.state.time || 0
    const total = playerDurationRef.current || 0
    const ratio = total > 0 ? at / total : 0
    const checkpoint: 'start' | 'mid' | 'end' = ratio < 0.15 ? 'start' : ratio > 0.8 ? 'end' : 'mid'
    const checkpointLabel = checkpoint === 'start' ? '片头' : checkpoint === 'mid' ? '中段' : '片尾'
    void submitFeedback({
      type: 'watermark',
      titleId: active?.id,
      titleName: active?.title,
      lineId: activeCmsLineId,
      sourceId: activeCmsLineId.split(':')[0],
      checkpoint,
      timeSec: Math.max(0, Math.round(at)),
      reporterRole: isHost ? 'host' : 'guest',
      roomCode: code || undefined,
      note: `片名：${active?.title ?? ''} · 线路：${sourceName ?? ''} · 水印位置：${checkpointLabel} · ${Math.round(at)}s`,
    })
    const dirtyList = [...new Set([...(room.state.dirtyLines ?? []), activeCmsLineId])]
    const currentSourceId = activeCmsLineId.split(':')[0]
    const next = cmsOptions.find(
      option =>
        option.line.id !== activeCmsLineId &&
        !dirtyList.includes(option.line.id) &&
        !isRoomLineDirty(option.line.id) &&
        option.line.id.split(':')[0] !== currentSourceId &&
        !isLineLocked(option.line.id) &&
        !isLineBad(option.line.id),
    )
    if (next) switchCmsLine(next.line.id, dirtyList)
    else room.push({ dirtyLines: dirtyList, event: 'tick' })
  }

  const flagRoomFallbackWatermark = () => {
    if (!active || !fallbackCurrentSourceId) return
    const lineId = cmsLineIdOf(fallbackCurrentSourceId) ?? fallbackCurrentSourceId
    const currentSource = (active.sources ?? []).find(source => source.id === fallbackCurrentSourceId)
    setLineWatermarked(lineId, true, currentSource?.name)
    refreshWatermark(value => value + 1)
    const dirtyList = [...new Set([...(room.state.dirtyLines ?? []), lineId])]
    const currentSourceId = lineId.split(':')[0]
    const next = (active.sources ?? []).find(source => {
      const nextLineId = fallbackLineIdOf(source)
      return (
        source.id !== fallbackCurrentSourceId &&
        !dirtyList.includes(nextLineId) &&
        !isRoomLineDirty(nextLineId) &&
        nextLineId.split(':')[0] !== currentSourceId
      )
    })
    if (next) switchSource(active, next, dirtyList)
    else room.push({ dirtyLines: dirtyList, event: 'tick' })
  }

  // 下一集：只认当前线路的真实集数，且当前集已经定位到。
  // 跨线路时 cmsCurrentIndex 已经按参考线路对齐，不能直接用 room.state.sourceId 里的 eN。
  const cmsEpisodeList = (cmsCurrentLine ?? cmsReference)?.episodes ?? []
  const hasNextEpisode = Boolean(
    cmsIndex && cmsCurrentLine && cmsCurrentIndex >= 0 && cmsCurrentIndex < cmsEpisodeList.length - 1,
  )
  const nextEpisodeIndex = hasNextEpisode ? cmsCurrentIndex + 1 : -1
  const nextEpisodeLabel = hasNextEpisode
    ? cmsEpisodeList[nextEpisodeIndex]?.name || `第 ${nextEpisodeIndex + 1} 集`
    : undefined
  const playNextEpisode = () => {
    if (nextEpisodeIndex >= 0) switchCmsEpisode(nextEpisodeIndex)
  }

  const handlePlayerEvent = (event: SyncEvent, time: number, paused: boolean, playbackRate?: number) => {
    if (!active) return
    // B 端没有该影片的本地副本时，active 会退化成 id='custom' 的外部直链。
    // 控制事件必须保留房间已加载的影片/片源身份，否则 play/pause 会把共享状态改成 custom/default-custom，
    // 导致双方重新解析到错误片源。本机故障切换只影响本地播放，不回写共享 sourceId。
    room.push({
      filmId: room.state.filmId || active.id,
      sourceId: room.state.sourceId || activeSource?.id,
      sourceProvider: room.state.sourceProvider || activeSource?.provider,
      url: room.state.url || activeSource?.url || filmUrl(active),
      title: room.state.title || active.title,
      paused,
      time,
      playbackRate,
      event,
    })
    if (event === 'pause' || event === 'seek') {
      persistProgress(active.id, playingSourceId || activeSource?.id, time, playerDurationRef.current, true)
    }
  }

  const updateSourceHealth = async (health: {
    sourceId: string
    ok: boolean
    stage?: string
    reason?: string
    httpStatus?: number
  }) => {
    const owner = films.find(film => sourcesOf(film).some(source => source.id === health.sourceId))
    if (!owner) return
    // 这条线路真出过帧：记住它，同一部片下次默认还用它（不并发探测，采集站经不起）。
    if (health.ok) rememberLine(owner.id, health.sourceId)
    const now = Date.now()
    const nextSources = sourcesOf(owner).map(source =>
      source.id === health.sourceId
        ? {
            ...source,
            lastCheckedAt: now,
            lastCheckStatus: health.ok ? 'ok' as const : 'failed' as const,
            lastFailureStage: health.ok ? undefined : health.stage,
            lastFailureReason: health.ok ? undefined : health.reason,
            updatedAt: now,
          }
        : source,
    )
    try {
      const saved = await saveFilm({ ...owner, sources: nextSources, updatedAt: now })
      setFilms(previous => previous.map(film => film.id === saved.id ? saved : film))
    } catch (err) {
      reportDiagnostic({ stage: 'runtime', reason: err instanceof Error ? err.message : '片源检测结果写入失败' })
    }
  }

  // 诊断落库统一走这里：补齐"是谁、哪部片、哪个源、播到哪、哪个版本"，
  // 光有 stage + reason 拿到手也不知道该去看什么。
  const recordDiagnostic = (diagnostic: {
    sourceId: string
    stage: string
    reason: string
    httpStatus?: number
    at: number
    position?: number
    duration?: number
  }) => {
    const stageMap: Record<string, DiagnosticRecord['stage']> = {
      Probe: 'probe',
      Manifest: 'manifest',
      Playlist: 'playlist',
      Fragment: 'fragment',
      Key: 'key',
      Decode: 'decode',
      Native: 'native',
      Network: 'network',
    }
    const film = active
    const source = film ? sourcesOf(film).find(item => item.id === diagnostic.sourceId) : undefined
    reportDiagnostic({
      scope: 'player',
      filmId: film?.id,
      filmTitle: film?.title,
      sourceId: diagnostic.sourceId,
      sourceName: source?.name,
      stage: stageMap[diagnostic.stage] ?? 'network',
      reason: diagnostic.reason,
      httpStatus: diagnostic.httpStatus,
      position: diagnostic.position,
      duration: diagnostic.duration,
      roomCode: view === 'room' ? code || undefined : undefined,
      at: diagnostic.at,
    })
  }

  // 房间页整页纯黑：光靠 .room-page 顶不住视口边缘、滚动条缝、页面余下高度这些地方。
  useEffect(() => {
    const body = document.body
    const root = document.documentElement
    body.classList.toggle('is-room', view === 'room')
    root.classList.toggle('is-room', view === 'room')
    return () => {
      body.classList.remove('is-room')
      root.classList.remove('is-room')
    }
  }, [view])

  // 画面按素材比例收边，左栏底部会剩一截纯黑；把画面在左栏里垂直居中，
  // 同时把右栏内容整体下移同样的距离，两边首行对齐、上下留白对称。
  useEffect(() => {
    if (view !== 'room') return
    const stage = roomStageRef.current
    if (!stage) return
    const desktop = window.matchMedia('(min-width: 641px)')
    const apply = () => {
      const main = stage.querySelector<HTMLElement>('.room-stage-main')
      const shell = stage.querySelector<HTMLElement>('.player-shell')
      if (!desktop.matches || !main || !shell) {
        stage.style.removeProperty('--side-shift')
        return
      }
      const gap = (main.clientHeight - shell.getBoundingClientRect().height) / 2
      stage.style.setProperty('--side-shift', `${Math.max(0, Math.round(gap))}px`)
    }
    apply()
    const ro = new ResizeObserver(apply)
    const main = stage.querySelector('.room-stage-main')
    const shell = stage.querySelector('.player-shell')
    if (main) ro.observe(main)
    if (shell) ro.observe(shell)
    desktop.addEventListener('change', apply)
    return () => {
      ro.disconnect()
      desktop.removeEventListener('change', apply)
    }
  }, [view, active?.id, room.state.url])

  const peerKey = Object.keys(room.peerPresence).sort().join(',')

  // 好友进出提示：只做人话提示，不发声、不弹窗拦截操作。进房第一帧记基线，
  // 免得「TA 本来就在房里」被当成刚进来；离开压 3 秒再确认，presence TTL 抖动不弹。
  // 1.3.60：提示变成「双人章 + 文案」，进来两个座位都亮，离开时 TA 那一颗暗下去。
  const peerCountRef = useRef(room.peerCount)
  const peerWatchRef = useRef(false)
  useEffect(() => {
    if (view !== 'room' || solo) {
      peerWatchRef.current = false
      peerCountRef.current = room.peerCount
      return
    }
    if (!peerWatchRef.current) {
      peerWatchRef.current = true
      peerCountRef.current = room.peerCount
      return
    }
    const prev = peerCountRef.current
    peerCountRef.current = room.peerCount
    const show = (text: string, kind: 'in' | 'out') => {
      if (!appPrefsRef.current.syncNotice) return
      if (kind === 'in') toast.success(text, { duration: 3200 })
      else toast(text, { duration: 3200 })
    }
    if (room.peerCount > prev) {
      show('TA 进来了 · 一起看吧', 'in')
    } else if (room.peerCount < prev) {
      window.setTimeout(() => {
        if (peerCountRef.current === 0) show('TA 离开了 · 片子停在原地等你', 'out')
      }, 3000)
    }
  }, [room.peerCount, view, solo])
  // 对端刚加入 / 重连时，Leader 立即用播放器真实 currentTime 发一帧快照。
  // room.state.time 只每 4 秒由 tick 更新，不能拿它当“当前进度”去招待新加入的人。
  useEffect(() => {
    if (solo) return
    if (!peerKey || !room.state.url || room.state.by !== room.selfPeerId) return
    const video = document.querySelector('video')
    if (!video || video.readyState < 1 || !Number.isFinite(video.duration)) return
    room.push({
      event: 'tick',
      time: video.currentTime,
      paused: video.paused,
      playbackRate: video.playbackRate,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerKey])

  const statusText = solo
    ? {
        connecting: '正在准备播放…',
        waiting: '单人观看',
        connected: '单人观看',
        error: '连接异常',
      }[room.status]
    : {
        connecting: '正在连接…',
        waiting: room.link === 'lost' ? '你掉线了 · 等待重连' : '等待 TA 加入',
        connected:
          room.link === 'lost'
            ? '你掉线了 · 正在重连'
            : `已连接 · ${room.peerCount + 1} 人${
                room.partnerStale
                  ? ' · TA 掉线了'
                  : room.partnerWaitingUser
                    ? ' · TA 待点播放'
                    : room.partnerBuffering
                      ? ' · TA 缓冲中'
                      : room.partnerReady
                        ? ' · TA 已就绪'
                        : ''
              }`,
        error: '连接异常',
      }[room.status]

  // 手机上顶栏只有 390px，完整状态文案塞不下；短版保留同样的语义。
  const waitingUser =
    !solo && room.status === 'connected' && room.link !== 'lost' && !room.partnerStale && room.partnerWaitingUser
  const statusShort = solo
    ? room.status === 'error'
      ? '连接异常'
      : '单人'
    : {
        connecting: '连接中',
        waiting: room.link === 'lost' ? '掉线中' : '等待 TA',
        connected:
          room.link === 'lost'
            ? '掉线中'
            : room.partnerStale
              ? '1 人 · TA 掉线'
              : room.partnerWaitingUser
                ? 'TA 待点播放'
                : `${room.peerCount + 1} 人`,
        error: '连接异常',
      }[room.status]

  // 进房三步，全部由真实状态驱动，不额外发请求：通道 → 房间 → 人。
  const joinSteps = [
    { key: 'relay', label: '接上同步通道', done: room.status !== 'connecting' },
    { key: 'room', label: '对上这个房号', done: room.status === 'waiting' || room.status === 'connected' },
    { key: 'peer', label: '两个人在场', done: room.peerCount > 0 },
  ]
  // 对方已经选好片、本机还没拿到：给一句「正在同步过来」，比干等一张黑屏强。
  const partnerFilmPending = Boolean(
    !active &&
      Object.values(room.peerPresence).some(presence => Boolean(presence.filmId)),
  )

  if (view === 'admin') {
    return <AdminPanel />
  }

  return (
    <div className={view === 'landing' ? 'shell shell-wide' : view === 'room' ? 'shell shell-room' : 'shell'}>
      <Toaster position="top-center" theme="dark" richColors closeButton toastOptions={{ style: { fontFamily: 'var(--font-sans)' } }} />
      {view !== 'room' && (
      <header className={`nav${navSolid && view === 'landing' ? ' is-solid' : ''}`}>
        <button className="brand" type="button" onClick={leaveRoom}>
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" width="20" height="20">
              <rect x="4" y="7" width="18" height="13" rx="3" fill="currentColor" opacity=".9" />
              <rect x="20" y="13" width="8" height="12" rx="3" fill="currentColor" opacity=".55" />
              <circle cx="9" cy="13.5" r="1.6" fill="var(--bg-0)" />
              <circle cx="17" cy="13.5" r="1.6" fill="var(--bg-0)" />
            </svg>
          </span>
          <span>一起看</span>
          <span className="brand-en">ONLY US</span>
        </button>
        {view === 'landing' && (
          <nav className="nav-links" aria-label="首页导航">
            <button type="button" onClick={() => runHomeNav('top')}>首页</button>
            <button type="button" onClick={() => runHomeNav('search')}>搜索</button>
            <button type="button" onClick={() => runHomeNav('rail')}>今晚可看</button>
          </nav>
        )}
        <div className="nav-tools">
          {view === 'landing' && <InstallButton />}
          <button className="nav-settings" type="button" onClick={openSettings} aria-label="设置">
            <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
              <path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" fill="none" stroke="currentColor" strokeWidth="1.7" />
              <path d="M19.4 13.6a7.6 7.6 0 0 0 0-3.2l2-1.2-2-3.4-2.1 1.2a7.7 7.7 0 0 0-2.8-1.6L14.2 3h-4.4l-.3 2.4a7.7 7.7 0 0 0-2.8 1.6l-2.1-1.2-2 3.4 2 1.2a7.6 7.6 0 0 0 0 3.2l-2 1.2 2 3.4 2.1-1.2a7.7 7.7 0 0 0 2.8 1.6l.3 2.4h4.4l.3-2.4a7.7 7.7 0 0 0 2.8-1.6l2.1 1.2 2-3.4-2-1.2Z" fill="none" stroke="currentColor" strokeWidth="1.5" />
            </svg>
            <span>设置</span>
          </button>
        </div>
      </header>
      )}

      {view === 'landing' ? (
        <main className="landing">
          <DiscoverPanel
            films={films}
            progress={progress}
            onPlay={startFilm}
            onPlaySolo={startSoloFilm}
            onSaveFilm={upsertFilm}
            recentCount={continueFilms.length}
            onJoinRoom={nextCode => {
              setCodeError('')
              return enterRoom(nextCode)
            }}
            onOpenSettings={openSettings}
            librarySlot={continueFilms.length > 0 ? (
              <section className="recent-strip" id="recent" aria-label="继续看">
                <div className="recent-strip-head" data-reveal="block">
                  <h2>继续看</h2>
                  <span>{continueFilms.length} 部 · 只存在本机</span>
                </div>
                <div className="recent-rail">
                  {continueFilms.map(film => {
                    const saved = progressByFilmAll.get(film.id)
                    return (
                      <ContinueCard
                        key={film.id}
                        film={film}
                        time={saved?.time ?? 0}
                        duration={saved?.duration ?? 0}
                        onContinue={() => startRecent(film, saved && !saved.completed && saved.time >= 3 ? saved.time : 0)}
                        onRemove={() => void removeSavedFilm(film)}
                      />
                    )
                  })}
                </div>
              </section>
            ) : null}
          />

          <footer className="site-footer" data-reveal="block">
            <div>
              <strong>ONLY US</strong> · 两个人的私人影院
              <p>影片资料来自 TMDB；在线片源由公开采集站聚合或由你手动添加，公共源可能带水印或广告，请优先使用你俩有权使用的片源。</p>
            </div>
            <nav aria-label="站点链接">
              <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer">TMDB</a>
            </nav>
          </footer>

          {libraryUndo && (
            <div className="library-toast" role="status" aria-live="polite" key={libraryUndo.film.id}>
              <span>已从片库移除《{libraryUndo.film.title}》</span>
              <button type="button" onClick={() => void undoRemoveSavedFilm()}>撤销</button>
            </div>
          )}
        </main>
      ) : (
        <main className={`room-page${room.gone ? ' is-gone' : ''}`}>
          <section className="room-bar">
            <button className={`back-btn room-home${solo ? ' is-solo' : ''}`} type="button" onClick={requestLeave} title="返回首页" aria-label="返回首页">
              {solo && (
                <svg className="room-home-back" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                  <path d="M14.5 6 8.5 12l6 6" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
              <span className="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 32 32" width="15" height="15">
                  <rect x="4" y="7" width="18" height="13" rx="3" fill="currentColor" opacity=".9" />
                  <rect x="20" y="13" width="8" height="12" rx="3" fill="currentColor" opacity=".55" />
                  <circle cx="9" cy="13.5" r="1.6" fill="var(--bg-0)" />
                  <circle cx="17" cy="13.5" r="1.6" fill="var(--bg-0)" />
                </svg>
              </span>
              <span className="room-home-text">{solo ? 'Only Us' : '一起看'}</span>
            </button>
            {!solo && (
              <button
                className={`room-code${copied ? ' is-copied' : ''}`}
                type="button"
                onClick={() => void copyInvite('pill')}
                disabled={!canShareRoom}
                title={
                  canShareRoom
                    ? '点击复制邀请链接'
                    : roomChecking
                      ? creatingRoom
                        ? '正在创建放映室'
                        : '正在核验房码'
                      : '房间不可用'
                }
              >
                <span>房码</span>
                <strong>{canShareRoom ? code : '······'}</strong>
                <em>{canShareRoom ? (copied === 'pill' ? '已复制' : '复制链接') : roomChecking ? '核验中' : '不可用'}</em>
              </button>
            )}

            {solo ? (
              <div className="status-pill status-connected is-solo" title="单人观看">
                <i />
                <span className="status-full">单人观看</span>
                <span className="status-short">单人</span>
              </div>
            ) : (
              <div className={`status-pill status-${room.status}${waitingUser ? ' status-waiting-user' : ''}`} title={statusText}>
                <i />
                <span className="status-full">{statusText}</span>
                {/* 1.3.60：座位点——自己常亮，TA 到了才亮，右上角一眼看到「几个人在场」。 */}
                <span
                  className={`status-seats${room.peerCount > 0 ? ' is-two' : ''}`}
                  aria-hidden="true"
                >
                  <b className="seat is-self" />
                  <b className="seat is-peer" />
                </span>
                <span className="status-short">{statusShort}</span>
              </div>
            )}

            <button className="room-settings" type="button" onClick={openSettings} aria-label="设置">
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" fill="none" stroke="currentColor" strokeWidth="1.7" />
                <path d="M19.4 13.6a7.6 7.6 0 0 0 0-3.2l2-1.2-2-3.4-2.1 1.2a7.7 7.7 0 0 0-2.8-1.6L14.2 3h-4.4l-.3 2.4a7.7 7.7 0 0 0-2.8 1.6l-2.1-1.2-2 3.4 2 1.2a7.6 7.6 0 0 0 0 3.2l-2 1.2 2 3.4 2.1-1.2a7.7 7.7 0 0 0 2.8 1.6l.3 2.4h4.4l.3-2.4a7.7 7.7 0 0 0 2.8-1.6l2.1 1.2 2-3.4-2-1.2Z" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </button>
            {isHost && !solo && (
              <button
                className="room-dissolve"
                type="button"
                onClick={() => setDissolveConfirm(true)}
                title="解散房间（只有建房者可见）"
                aria-label="解散房间"
              >
                解散
              </button>
            )}
          </section>

          {view === 'room' && !solo && <LinkBar link={room.link} since={room.linkSince} onRetry={room.retryLink} />}

          {room.error && !room.gone && !(room.link !== 'ok' && room.status !== 'error') && (
            <div className="error-bar" role="alert">
              <span>{room.error}</span>
              {room.status === 'error' && (
                <button type="button" onClick={leaveRoom}>返回首页</button>
              )}
            </div>
          )}

          {!solo && inviteFallback ? (
            <div className="invite-fallback" role="alert">
              <span>
                这个浏览器不允许自动写剪贴板（应用内浏览器 / 权限被拒）。链接已展开，长按或右键复制发给 TA。
              </span>
              <input
                ref={fallbackInputRef}
                value={inviteFallback}
                readOnly
                aria-label="邀请链接"
                onFocus={event => event.currentTarget.select()}
              />
              <button type="button" onClick={() => void copyInvite('share')}>
                再试一次
              </button>
              <button
                type="button"
                className="invite-fallback-close"
                aria-label="关闭邀请链接提示"
                onClick={() => setInviteFallback('')}
              >
                ×
              </button>
            </div>
          ) : null}

          <section className={`room-stage${active ? '' : solo ? ' is-solo' : ' is-waiting'}${!solo && room.peerCount > 0 ? ' is-paired' : ''}`} ref={roomStageRef}>
            {/* 空房间是产品最关键的一屏：房码要大到能念出来，对方进来要有明确状态翻转。
                核验完成前只给「正在核验房码…」，不提前展示可复制房码与邀请入口。 */}
            {!solo && (
            <div className="waiting">
              <div className="waiting-inner">
                <div className={`waiting-seats${room.peerCount > 0 ? ' is-paired' : ''}`} aria-hidden="true">
                  <span className="waiting-seat is-self"><i /></span>
                  <span className="waiting-seat is-peer"><i /></span>
                </div>
                {roomChecking ? (
                  <>
                    <span className="waiting-kicker">
                      {creatingRoom ? '正在创建放映室…' : '正在核验房码…'}
                    </span>
                    <strong className="waiting-code" aria-hidden="true">······</strong>
                    <ol className="waiting-steps">
                      {joinSteps.map((step, index) => (
                        <li
                          key={step.key}
                          className={`waiting-step${step.done ? ' is-done' : ''}${
                            !step.done && joinSteps.findIndex(item => !item.done) === index ? ' is-active' : ''
                          }`}
                        >
                          <i aria-hidden="true" />
                          <span>{step.label}</span>
                        </li>
                      ))}
                    </ol>
                    <p className="waiting-sub">
                      {creatingRoom ? '正在准备房号和同步通道。' : '正在确认这个房号对应的放映室。'}
                    </p>
                  </>
                ) : roomUnavailable ? (
                  <>
                    <span className="waiting-kicker">
                      {room.gone ? '这个房间不存在' : '暂时进不了这个房间'}
                    </span>
                    <strong className="waiting-code" aria-hidden="true">······</strong>
                    <p className="waiting-sub">
                      {room.gone ? '房号没有对应的放映室。' : '房间没有准备好，返回首页重试。'}
                    </p>
                  </>
                ) : (
                  <>
                    <span className="waiting-kicker">
                      {room.peerCount > 0 ? 'TA 已进入放映室' : '放映室已就绪 · 等一个人'}
                    </span>
                    <strong className="waiting-code">{normalizeCode(code) || '······'}</strong>
                    {/* 1.3.60：把「连不上 / 连上了 / 两个人在场」拆成三步，等的时候知道卡在哪一段。 */}
                    <ol className={`waiting-steps${room.peerCount > 0 ? ' is-paired' : ''}`}>
                      {joinSteps.map((step, index) => (
                        <li
                          key={step.key}
                          className={`waiting-step${step.done ? ' is-done' : ''}${
                            !step.done && joinSteps.findIndex(item => !item.done) === index ? ' is-active' : ''
                          }`}
                        >
                          <i aria-hidden="true" />
                          <span>{step.label}</span>
                        </li>
                      ))}
                    </ol>
                    <p className="waiting-sub">
                      {room.peerCount > 0
                        ? partnerFilmPending
                          ? 'TA 已经挑好片了，正在把这边的画面接上。'
                          : '房间对上了。挑一部片，两边会同一秒开始，进度自动对齐。'
                        : '把房码念给 TA，或者把链接发过去。两台设备进同一个房码，画面就同步了。'}
                    </p>
                    <div className="waiting-actions">
                      {room.peerCount > 0 ? (
                        <button className="waiting-primary" type="button" onClick={browseForFilm}>
                          去挑一部片
                        </button>
                      ) : (
                        <button className="waiting-primary" type="button" onClick={() => void copyInvite('share')}>
                          {copied === 'share' ? '已复制链接' : '复制邀请链接'}
                        </button>
                      )}
                      <button className="waiting-ghost" type="button" onClick={() => void copyCode()}>
                        {copiedCode ? '已复制房码' : '复制房码'}
                      </button>
                      {room.peerCount > 0 ? null : (
                        <button className="waiting-ghost" type="button" onClick={browseForFilm}>
                          我先去挑片
                        </button>
                      )}
                    </div>
                    {pendingStart && pendingStart.time >= 3 ? (
                      <p className="resume-cue waiting-resume">
                        <i aria-hidden="true" />
                        进度已备好 · 从 <b>{formatClock(pendingStart.time)}</b> 接着看
                      </p>
                    ) : null}
                    <p className="waiting-hint">
                      {room.peerCount > 0
                        ? '两边都进来了，选片后自动同步'
                        : '对方打开你发的链接就能进，也可以在首页输这 6 位房码'}
                    </p>
                    {codeError ? <p className="waiting-error">{codeError}</p> : null}
                  </>
                )}
              </div>
            </div>
            )}

            <div className="room-stage-main">
              <Player
                state={room.state}
                selfPeerId={room.selfPeerId}
                poster={active?.poster}
                title={active?.title}
                episodeLabel={cmsEpisodeInfo ? cmsEpisodeInfo.name : undefined}
                nextEpisodeLabel={nextEpisodeLabel}
                nextEpisodeAuto={isHost}
                onNextEpisode={hasNextEpisode ? playNextEpisode : undefined}
                onSourceFallback={source => {
                  if (active) switchSource(active, source)
                }}
                deferLineFailover={!solo && !isHost}
                onLineFailure={reportRoomLineIssue}
                cleanFailoverPref={failoverPref}
                onCleanFallbackChoice={handleCleanFallbackChoice}
                onAllSourcesFailed={(reason, attempts) => {
                  playFailureReasonRef.current = reason
                  setPlayFailureLines(attempts ?? [])
                  setPlayFailureOpen(true)
                }}
                sourceLabel={playingSourceName || undefined}
                onSwapSource={
                  cmsOptions.length > 1
                    ? preferredSourceId => {
                        if (!solo && !isHost) {
                          reportRoomLineIssue('当前设备播放失败，请求统一换线', playingSourceId || activeSource?.id)
                          return
                        }
                        const currentId = cmsCurrentLine?.id
                        const ranked = cmsOptions
                          .filter(
                            option =>
                              option.line.id !== currentId &&
                              !isLineBlocked(option.line.id) &&
                              !isLineLocked(option.line.id) &&
                              !isLineBad(option.line.id),
                          )
                          .sort((a, b) => linePreferenceScore(b.line.id) - linePreferenceScore(a.line.id))
                        const preferred = preferredSourceId
                          ? ranked.find(option => option.line.id === preferredSourceId)
                          : undefined
                        const next = preferred ?? ranked[0]
                        if (next) {
                          switchCmsLine(next.line.id)
                          return
                        }
                        showRoomFailoverNotice('没有可切换的备用线路，请换一部片或手动检查线路', 6000)
                        playFailureReasonRef.current = '没有可切换的备用线路'
                        setPlayFailureLines([])
                        setPlayFailureOpen(true)
                      }
                    : undefined
                }
                sources={activeSources}
                solo={solo}
                partnerReaction={solo ? null : room.partnerReaction}
                partnerBuffering={solo ? false : room.partnerBuffering}
                partnerView={solo ? null : room.partnerView}
                soloWaiting={!solo && room.peerCount === 0}
                soloResumeTime={
                  !solo &&
                  room.peerCount === 0 &&
                  active &&
                  room.state.event === 'load' &&
                  room.state.paused &&
                  room.state.time >= 3
                    ? room.state.time
                    : 0
                }
                onCopyInvite={solo ? undefined : () => void copyInvite('share')}
                onReaction={solo ? undefined : room.sendReaction}
                onEvent={handlePlayerEvent}
                onHealth={health => void updateSourceHealth(health)}
                onDiagnostic={recordDiagnostic}
                onLocalSourceChange={setLocalSourceId}
                onPresence={patch => {
                  // 新线路真正 ready = 换线成功：立刻收掉失败/换线横幅，播放中不再叠失败提示。
                  if (patch.ready) clearRoomFailoverNotice()
                  // 位置心跳（只有 time/duration/playing）走实时通道，不落库。
                  const persist =
                    patch.ready !== undefined ||
                    patch.buffering !== undefined ||
                    patch.filmId !== undefined ||
                    patch.sourceId !== undefined ||
                    patch.waitingUser !== undefined
                  void room.setPresence(patch, persist ? undefined : { persist: false })
                }}
                onLocalTime={(time, duration) => {
                  playerTimeRef.current = time
                  playerDurationRef.current = duration
                  if (activeCmsLineId && duration > 0) {
                    lineDurationsRef.current.set(activeCmsLineId, duration)
                    const shift = pendingVersionShiftRef.current
                    if (shift && shift.to === activeCmsLineId) {
                      pendingVersionShiftRef.current = null
                      const diff = Math.abs(duration - shift.oldDuration)
                      if (diff > 5) {
                        markLineVersionMismatch(activeCmsLineId)
                        const ratio = duration / shift.oldDuration
                        const adjusted = Math.max(0, (playerTimeRef.current || roomStateRef.current.time) * ratio)
                        playerTimeRef.current = adjusted
                        showRoomFailoverNotice(`版本不同，时长差 ${Math.round(diff)} 秒，进度已按比例校准`, 5200)
                        const live = roomStateRef.current
                        room.push({
                          filmId: live.filmId || active?.id || '',
                          sourceId: live.sourceId || activeSource?.id || '',
                          sourceProvider: live.sourceProvider || activeSource?.provider,
                          url: live.url || activeSource?.url || (active ? filmUrl(active) : ''),
                          title: live.title || active?.title || '',
                          paused: live.paused,
                          time: adjusted,
                          event: 'seek',
                        })
                      }
                    }
                  }
                  if (active) persistProgress(active.id, playingSourceId || activeSource?.id, time, duration)
                }}
              />
              {roomFailoverNotice && (
                <div className="room-failover-veil" role="status" aria-live="polite">
                  <span className="room-failover-ring" aria-hidden="true" />
                  <strong>{roomFailoverNotice}</strong>
                </div>
              )}
              {cleanChoice && (
                <Dialog.Root open onOpenChange={next => { if (!next) setCleanChoice(null) }}>
                  <Dialog.Portal>
                    <Dialog.Overlay className="room-failure-backdrop" />
                    <Dialog.Content className="room-failure-veil room-failure-dialog" aria-labelledby="clean-choice-title">
                      <Dialog.Title asChild>
                        <strong id="clean-choice-title">
                          {cleanChoice.fromId && lineCleanlinessOf(cleanChoice.fromId, undefined, active?.title || room.state.title || '') === 'clean'
                            ? '干净线路暂时没加载出来'
                            : '没有已验证干净的备用线路'}
                        </strong>
                      </Dialog.Title>
                      <Dialog.Description asChild>
                        <p>
                          {cleanChoice.fromId && lineCleanlinessOf(cleanChoice.fromId, undefined, active?.title || room.state.title || '') === 'clean'
                            ? `「${cleanChoice.fromName}」是已验证干净线路，但当前设备暂时没恢复。候选「${cleanChoice.toName}」未抽检或已标水印，首帧可能含水印。`
                            : `当前线路「${cleanChoice.fromName}」不可用，且没有其他已验证干净的备用线路。候选「${cleanChoice.toName}」未抽检或已标水印，首帧可能含水印。`}
                        </p>
                      </Dialog.Description>
                      <div className="room-failure-actions">
                        <button type="button" onClick={() => resolveCleanChoice('switch')}>
                          {(cleanChoice.toId && lineCleanlinessOf(cleanChoice.toId, undefined, active?.title || room.state.title || '') === 'dirty') ? '换到可能有水印线路' : '换到未抽检线路'}（{cleanChoice.toName}）
                        </button>
                        <button type="button" className="is-ghost" onClick={() => resolveCleanChoice('stay')}>
                          等干净线路恢复
                        </button>
                      </div>
                    </Dialog.Content>
                  </Dialog.Portal>
                </Dialog.Root>
              )}
              {playFailureOpen && (
                <Dialog.Root open onOpenChange={next => { if (!next) setPlayFailureOpen(false) }}>
                  <Dialog.Portal>
                    <Dialog.Overlay className="room-failure-backdrop" />
                    <Dialog.Content className="room-failure-veil room-failure-dialog" aria-labelledby="play-failure-title">
                      <Dialog.Title asChild><strong id="play-failure-title">这个片源没播起来</strong></Dialog.Title>
                      <Dialog.Description asChild><p>{playFailureReasonRef.current || '线路暂时不可用'}。换一部确认可播的，或者回去重新选片。</p></Dialog.Description>
                  {playFailureLines.length > 0 && (
                    <ul className="room-failure-lines">
                      {playFailureLines.map(line => (
                        <li key={line.sourceId}>
                          <b>{shortSourceName(line.name)}</b>
                          <span>{line.reason}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="room-failure-recs">
                    {savedFilms
                      .filter(film => (film.sources?.length ?? 0) > 0 && film.id !== active?.id)
                      .slice(0, 3)
                      .map(film => (
                        <button
                          key={film.id}
                          type="button"
                          onClick={() => {
                            setPlayFailureOpen(false)
                            startFilm(film)
                          }}
                        >
                          {film.title}
                          <em>{film.year || '片库'} · 可直接看</em>
                        </button>
                      ))}
                  </div>
                  <div className="room-failure-actions">
                    <button
                      type="button"
                      onClick={() => {
                        setPlayFailureOpen(false)
                        browseForFilm()
                      }}
                    >
                      返回选片
                    </button>
                    {active && (
                      <button
                        type="button"
                        onClick={() => {
                          setPlayFailureOpen(false)
                          const next = pickNextRoomLineId([activeCmsLineId ?? ''])
                          if (next) switchCmsLine(next)
                        }}
                      >
                        再试一条线路
                      </button>
                    )}
                  </div>
                    </Dialog.Content>
                  </Dialog.Portal>
                </Dialog.Root>
              )}
            </div>

            <aside className="room-side">
              <div className="room-side-head">
                <h1 className="stage-title">{active?.title ?? (solo ? '选一部片，开始看' : '等一部片，也等一个人')}</h1>
                <p className="stage-meta">
                  {typeof active?.voteAverage === 'number' && active.voteAverage > 0 ? (
                    <span className="stage-score">TMDB {active.voteAverage.toFixed(1)}</span>
                  ) : null}
                  {active?.year ? <span>{active.year}</span> : null}
                  {active?.genres?.length ? <span>{active.genres.slice(0, 2).join(' / ')}</span> : null}
                  <span className="stage-kicker">
                    {active
                      ? `${activeLabel}${
                          playingSourceName ? ` · ${playingSourceName}` : ''
                        }`
                      : solo
                        ? roomChecking
                          ? '正在准备播放'
                          : '单人观看'
                        : roomChecking
                          ? '正在接入放映室'
                          : roomUnavailable
                            ? '房间暂不可用'
                            : '放映室已就绪'}
                  </span>
                  {/* v1.3.14：集数原来在这里和「选集」标题右边各出现一次，删掉这处。 */}
                </p>
              </div>

              <div className="room-side-actions">
                {active && (
                  <button
                    className={`round-action${savedFilms.some(item => item.id === active.id) ? ' is-on' : ''}`}
                    type="button"
                    onClick={() => void upsertFilm(active)}
                    disabled={savedFilms.some(item => item.id === active.id)}
                    title={savedFilms.some(item => item.id === active.id) ? '已在片库' : '收藏到片库'}
                    aria-label={savedFilms.some(item => item.id === active.id) ? '已在片库' : '收藏到片库'}
                  >
                    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                      {savedFilms.some(item => item.id === active.id) ? (
                        <path d="M4.5 12.5 9 17l10.5-10.5" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
                      ) : (
                        <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      )}
                    </svg>
                    {savedFilms.some(item => item.id === active.id) ? '已收藏' : '收藏'}
                  </button>
                )}
                <button
                  className={`pill-action${sidePanel === 'info' ? ' is-on' : ''}`}
                  type="button"
                  onClick={() => setSidePanel(sidePanel === 'info' ? 'episodes' : 'info')}
                  aria-pressed={sidePanel === 'info'}
                >
                  <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                    <circle cx="12" cy="12" r="8.6" fill="none" stroke="currentColor" strokeWidth="1.7" />
                    <path d="M12 10.8v5.4M12 7.9v.1" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
                  </svg>
                  详情
                </button>
                {!solo && (
                <button className="pill-action" type="button" onClick={() => void copyInvite('share')}>
                  <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                    <path d="M12 16V5m0 0L8 9m4-4 4 4M5 15v3.2h14V15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  {copied === 'share' ? '已复制' : '分享'}
                </button>
                )}
              </div>

              <div className="room-side-body">
                {sidePanel === 'info' ? (
                  <div className="side-info is-pushed">
                    {/* 1.3.19：详情是从选集推进来的一层，必须给一条原路返回，
                        而不是靠再点一次「详情」把内容原地换回去。 */}
                    <button type="button" className="side-back" onClick={() => setSidePanel('episodes')}>
                      <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                        <path d="M14.5 5 7.5 12l7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      </svg>
                      返回选集
                    </button>
                    <p className="stage-sub">{active?.subtitle ?? (solo ? '回到首页挑一部片，选好线路就能接着看。' : '回到首页搜一部片；选好源，两边会同时开始。')}</p>
                    {active?.overview ? <p className="side-overview">{active.overview}</p> : <p className="side-empty">这部片没有简介数据。</p>}
                    {playingSourceName ? (
                      <p className="side-note">当前片源 · {playingSourceName}</p>
                    ) : null}
                  </div>
                ) : cmsIndex && cmsReference && cmsEpisodeInfo && cmsOptions.length > 0 ? (
                  <div className="side-episodes">
                    <div className="side-head">
                      <strong>{cmsRoomEpisodeTotal > 1 ? '选集' : '线路'}</strong>
                      <div className="side-head-right">
                        <span>
                          {cmsRoomEpisodeTotal > 1
                            ? `${cmsRoomEpisodeTotal} 集`
                            : '片源线路'}
                        </span>
                        {hasNextEpisode && (
                          <button
                            className="side-next"
                            type="button"
                            onClick={playNextEpisode}
                            title={`播放下一集：${nextEpisodeLabel ?? ''}`}
                          >
                            下一集
                            <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
                              <path d="M8 5.5 17 12l-9 6.5z" fill="currentColor" />
                            </svg>
                          </button>
                        )}
                      </div>
                    </div>
                    {cmsOptions.length > 1 && (
                      <div className="line-picker">
                        <div className="line-chips" id={roomLineListId} role="group" aria-label="切换线路">
                          {(roomLinesExpanded ? cmsOptions : cmsLinePreview.visible).map(option => {
                            const tag = roomLineHealthTag(option.line.id, cmsIndex?.key)
                            const dirty = isRoomLineDirty(option.line.id)
                            return (
                              <button
                                key={option.line.id}
                                type="button"
                                className={`line-chip${(cmsLineId ?? cmsReference.id) === option.line.id ? ' is-current' : ''}${dirty ? ' is-dirty' : ''}`}
                                onClick={() => switchCmsLine(option.line.id)}
                                aria-pressed={(cmsLineId ?? cmsReference.id) === option.line.id}
                              >
                                {lineChipName(option.line.sourceName)}
                                {(() => {
                                  const trust = lineTrustLabel(option.line.id, option.line.sourceName, roomCleanTitle)
                                  return <em className={trust === '已验证' ? 'line-clean-tag' : trust === '未抽检' ? 'line-unknown-tag' : 'line-dirty-tag'}>{trust}</em>
                                })()}
                                {tag && <em className={`line-tag is-${tag.tone}`}>{tag.text}</em>}
                                <span>{(cmsRoomLineMetaById.get(option.line.id) ?? buildLineEpisodeMeta(option.line)).mainCount}集</span>
                              </button>
                            )
                          })}
                        </div>
                        {activeCmsLineId && (
                          <button
                            className={`line-watermark${isRoomLineDirty(activeCmsLineId) ? ' is-on' : ''}`}
                            type="button"
                            aria-pressed={isRoomLineDirty(activeCmsLineId)}
                            title="当前线路画面有水印？标记后双端同步换下一条干净线，并记入低干净度片源"
                            onClick={flagRoomCmsWatermark}
                          >
                            {isRoomLineDirty(activeCmsLineId) ? '当前线路已标水印' : '当前线路有水印'}
                          </button>
                        )}
                        {cmsLinePreview.hiddenCount > 0 && (
                          <button
                            className="line-more"
                            type="button"
                            onClick={toggleRoomLines}
                            aria-expanded={roomLinesExpanded}
                            aria-controls={roomLineListId}
                          >
                            {roomLinesExpanded ? '收起线路' : `更多线路（${cmsLinePreview.hiddenCount}）`}
                            <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
                              <path d="M6 9.5 12 15.5 18 9.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </button>
                        )}
                      </div>
                    )}
                    {cmsRoomEpisodeMeta.segmentCount > 1 && (
                      <div className="episode-grid" role="group" aria-label="切换集数">
                        {cmsRoomEpisodeMeta.mainRows.map(row => (
                          <button
                            key={`${row.index}-${row.episode.url}`}
                            type="button"
                            className={`episode-cell${row.index === cmsCurrentIndex ? ' is-current' : ''}`}
                            onClick={() => switchCmsEpisode(row.index)}
                            aria-current={row.index === cmsCurrentIndex}
                            title={row.episode.name}
                          >
                            {row.number}{row.part ?? ''}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : active && (active.sources?.length ?? 0) > 1 ? (
                  // 加入者没有本机 cms 索引，但房间带来了线路摘要：照样能看见、能切。
                  <div className="side-episodes">
                    <div className="side-head">
                      <strong>线路</strong>
                      <span>{active.sources?.length ?? 0} 条线路</span>
                    </div>
                    <div className="line-picker">
                      <div className="line-chips" id={roomLineListId} role="group" aria-label="切换线路">
                        {(roomLinesExpanded ? (active.sources ?? []) : fallbackLinePreview.visible).map(source => {
                          const current = fallbackCurrentSourceId === source.id
                          const lineId = fallbackLineIdOf(source)
                          const tag = roomLineHealthTag(cmsLineIdOf(source.id) ?? '', active?.cms?.key)
                          const dirty = isRoomLineDirty(lineId)
                          return (
                            <button
                              key={source.id}
                              type="button"
                              className={`line-chip${current ? ' is-current' : ''}${dirty ? ' is-dirty' : ''}`}
                              onClick={() => switchSource(active, source)}
                              aria-pressed={current}
                            >
                              {lineChipName(source.name)}
                              {(() => {
                                const trust = lineTrustLabel(lineId, source.name, roomCleanTitle)
                                return <em className={trust === '已验证' ? 'line-clean-tag' : trust === '未抽检' ? 'line-unknown-tag' : 'line-dirty-tag'}>{trust}</em>
                              })()}
                              {tag && <em className={`line-tag is-${tag.tone}`}>{tag.text}</em>}
                              {/* 无 cms 索引的加入者拿不到 canonical 集数，宁可不显示也不硬编码「1集」误导。 */}
                            </button>
                          )
                        })}
                      </div>
                      {fallbackCurrentSourceId && (
                        <button
                          className={`line-watermark${isRoomLineDirty(cmsLineIdOf(fallbackCurrentSourceId) ?? fallbackCurrentSourceId) ? ' is-on' : ''}`}
                          type="button"
                          aria-pressed={isRoomLineDirty(cmsLineIdOf(fallbackCurrentSourceId) ?? fallbackCurrentSourceId)}
                          title="当前线路画面有水印？标记后双端同步换下一条干净线，并记入低干净度片源"
                          onClick={flagRoomFallbackWatermark}
                        >
                          {isRoomLineDirty(cmsLineIdOf(fallbackCurrentSourceId) ?? fallbackCurrentSourceId)
                            ? '当前线路已标水印'
                            : '当前线路有水印'}
                        </button>
                      )}
                      {fallbackLinePreview.hiddenCount > 0 && (
                        <button
                          className="line-more"
                          type="button"
                          onClick={toggleRoomLines}
                          aria-expanded={roomLinesExpanded}
                          aria-controls={roomLineListId}
                        >
                          {roomLinesExpanded ? '收起线路' : `更多线路（${fallbackLinePreview.hiddenCount}）`}
                          <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
                            <path d="M6 9.5 12 15.5 18 9.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="side-empty">
                    {active ? '这部片是单文件直链，没有分集。' : '片库里挑一部，选集会出现在这里。'}
                  </p>
                )}
              </div>
            </aside>
          </section>

          {room.gone && view === 'room' && (
            <div className="leave-veil" role="dialog" aria-modal="true" aria-labelledby="gone-title">
              <div className="leave-card">
                <strong id="gone-title">{solo ? '播放准备失败' : '这个房间不存在或已解散'}</strong>
                <p>
                  {solo
                    ? '单人播放的临时通道没有准备好，返回首页再试一次。'
                    : (
                      <>
                        房号 <b>{normalizeCode(code)}</b> 没有对应的放映室。可能是房码输错了，也可能建房的人已经解散。
                      </>
                    )}
                </p>
                <div className="leave-actions">
                  {solo ? (
                    <button type="button" className="leave-go" onClick={leaveRoom} autoFocus>
                      返回首页
                    </button>
                  ) : (
                    <>
                      <button type="button" className="leave-stay" onClick={leaveRoom}>
                        重新输房码
                      </button>
                      <button type="button" className="leave-go" onClick={createRoom} autoFocus>
                        我来创建房间
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {dissolveConfirm && (
            <div className="leave-veil" role="dialog" aria-modal="true" aria-labelledby="dissolve-title">
              <div className="leave-card">
                <strong id="dissolve-title">解散这个房间？</strong>
                <p>房号会立刻失效，TA 会被请回首页。已经保存的播放进度不会丢。</p>
                <div className="leave-actions">
                  <button type="button" className="leave-stay" onClick={() => setDissolveConfirm(false)} autoFocus>
                    留着继续看
                  </button>
                  <button type="button" className="leave-go is-danger" onClick={() => void dissolveRoom()}>
                    解散房间
                  </button>
                </div>
              </div>
            </div>
          )}

          {leaveConfirm && (
            <div className="leave-veil" role="dialog" aria-modal="true" aria-labelledby="leave-title">
              <div className="leave-card">
                <strong id="leave-title">TA 还在房间里</strong>
                <p>你一走，这边就空了。片子会自动记住进度，下次接着看。</p>
                <div className="leave-actions">
                  <button type="button" className="leave-stay" onClick={() => setLeaveConfirm(false)} autoFocus>
                    留在房间
                  </button>
                  <button type="button" className="leave-go" onClick={leaveRoom}>
                    退出房间
                  </button>
                </div>
              </div>
            </div>
          )}
</main>
      )}

      {resumePrompt && (
        <ResumePromptDialog
          title={resumePrompt.film.title}
          timeLabel={formatClock(resumePrompt.time)}
          onContinue={() => resolveResumePrompt(false)}
          onRestart={() => resolveResumePrompt(true)}
          onCancel={() => setResumePrompt(null)}
        />
      )}
      <SettingsSheet open={settingsOpen} onClose={() => setSettingsOpen(false)} version={APP_VERSION} />
    </div>
  )
}

export default App
