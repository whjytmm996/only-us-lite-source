import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Player } from './components/Player'
import { SourceManager } from './components/SourceManager'
import { DiscoverPanel } from './components/DiscoverPanel'
import { InstallButton } from './components/InstallButton'
import { AdminPanel } from './components/AdminPanel'
import { SettingsSheet } from './components/SettingsSheet'
import { APP_VERSION } from './version'
import { DEMO_FILMS, defaultSource, filmUrl, sourcesOf, type Film, type FilmSource } from './lib/library'
import { prefetchHls } from './lib/hls-prefetch'
import { rememberLine } from './lib/last-line'
import { useRoom, type LinkState } from './lib/use-room'
import { applyPrefs, DEFAULT_PREFS, loadPrefs, savePrefs, type Prefs } from './lib/prefs'
import { installGlobalDiagnostics, reportDiagnostic } from './lib/telemetry'
import {
  isCmsApi,
  parseHttpUrl,
  titleFromUrl,
} from './lib/sources'
import {
  deleteFilm,
  exportLibrary,
  importLibrary,
  listFilms,
  listProgress,
  migrateLegacySources,
  replaceLibrary,
  saveFilm,
  saveProgress,
  type DiagnosticRecord,
  type PlaybackProgress,
} from './lib/db'
import {
  clearCloudLastSync,
  clearCloudSession,
  cloudCode,
  cloudPairLink,
  consumeCloudSessionFromHash,
  createCloudLibrary,
  getCloudLastSync,
  getCloudSession,
  markCloudSynced,
  parseCloudCode,
  pullCloudLibrary,
  pushCloudLibrary,
  saveCloudSession,
  type CloudSession,
} from './lib/cloud'
import type { SyncEvent } from './lib/types'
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

type CloudStatus = 'off' | 'connecting' | 'ready' | 'conflict' | 'error'

// 配对链接的密钥放在 hash 中；读取后立刻从地址栏移除，再进入页面状态。
const INITIAL_CLOUD_SESSION: CloudSession | null = (() => {
  const fromPairLink = consumeCloudSessionFromHash()
  if (fromPairLink) {
    saveCloudSession(fromPairLink)
    return fromPairLink
  }
  return getCloudSession()
})()

function localLatestTimestamp(films: Film[], progress: PlaybackProgress[]): number {
  let latest = 0
  for (const film of films) latest = Math.max(latest, Number(film.updatedAt) || 0)
  for (const item of progress) latest = Math.max(latest, Number(item.updatedAt) || 0)
  return latest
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

function ContinueCard({
  film,
  time,
  duration,
  onContinue,
}: {
  film: Film
  time: number
  duration: number
  onContinue: () => void
}) {
  const percent = duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0
  const [posterBroken, setPosterBroken] = useState(false)
  return (
    <button className="continue-card" type="button" onClick={onContinue}>
      <span
        className="continue-cover"
        style={{ background: `linear-gradient(135deg, ${film.tone[0]}, ${film.tone[1]})` }}
      >
        {film.poster && !posterBroken ? (
          <img src={film.poster} alt="" loading="lazy" decoding="async" onError={() => setPosterBroken(true)} />
        ) : (
          <span className="film-cover-fallback" aria-hidden="true">{film.title.slice(0, 1)}</span>
        )}
      </span>
      <span className="continue-meta">
        <strong>{film.title}</strong>
        <span>{time >= 3 ? `看到 ${formatClock(time)}${duration > 0 ? ` / ${formatClock(duration)}` : ''}` : '已保存 · 从头播放'}</span>
        <span className="continue-track"><i style={{ width: `${percent}%` }} /></span>
      </span>
    </button>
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
  const [codeInput, setCodeInput] = useState(initialCode)
  const [codeError, setCodeError] = useState('')
  // 只有本地新开房才允许服务端建空房间；输错房码/过期链接必须被明确拒绝。
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [films, setFilms] = useState<Film[]>([])
  const [libraryReady, setLibraryReady] = useState(false)
  const [storageError, setStorageError] = useState('')
  const [customUrl, setCustomUrl] = useState('')
  const [urlError, setUrlError] = useState('')
  const [sourceError, setSourceError] = useState('')
  const [sourceNotice, setSourceNotice] = useState('')
  const [importText, setImportText] = useState('')
  // 房码胶囊和「分享」是两个独立入口，共用同一个布尔值会互相把「已复制」状态串过去。
  const [copied, setCopied] = useState<'' | 'pill' | 'share'>('')
  // 自动复制失败时，把链接摊开让用户手动复制——不能点了没反应。
  const [inviteFallback, setInviteFallback] = useState('')
  // 空房间里「复制房码」是独立动作：只发改 6 位码，不发长链接。
  const [copiedCode, setCopiedCode] = useState(false)
  const [localSourceId, setLocalSourceId] = useState('')
  const [progress, setProgress] = useState<PlaybackProgress[]>([])
  const [pendingStart, setPendingStart] = useState<{ film: Film; source?: FilmSource; time: number } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [leaveConfirm, setLeaveConfirm] = useState(false)
  // 偏好只影响本机观感，异步读一次即可，失败就用默认值。
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS)
  const [versionBusy, setVersionBusy] = useState(false)
  const [versionCheck, setVersionCheck] = useState('')
  // 房间右栏默认看选集，点「详情」切到简介。
  const [sidePanel, setSidePanel] = useState<'episodes' | 'info'>('episodes')
  // 首页导航浮在影片大图上：页面顶上时透明，滚过之后变成毛玻璃，保证字能看清。
  const [navSolid, setNavSolid] = useState(false)
  useEffect(() => {
    const sync = () => setNavSolid(window.scrollY > 40)
    sync()
    window.addEventListener('scroll', sync, { passive: true })
    return () => window.removeEventListener('scroll', sync)
  }, [])

  // 偏好读一次；读失败保持默认值，不能让设置面板打不开。
  useEffect(() => {
    void loadPrefs()
      .then(next => {
        setPrefs(next)
        applyPrefs(next)
      })
      .catch(() => undefined)
  }, [])

  // 全局兜底：JS 崩了、Promise 没人接，也要留一条痕迹，否则用户只会说"白屏了"。
  useEffect(() => {
    installGlobalDiagnostics(() => ({ roomCode: code || undefined, version: APP_VERSION }))
  }, [code])

  const openSettings = () => {
    setSettingsOpen(true)
  }

  const updatePrefs = (patch: Partial<Prefs>) => {
    const next = { ...prefs, ...patch }
    setPrefs(next)
    applyPrefs(next)
    void savePrefs(next).catch(() => undefined)
  }

  // 版本检查只读线上 version.json，不做静默自动更新——换了 SW 代际也要用户自己刷新才生效。
  const checkVersion = async () => {
    if (versionBusy) return
    setVersionBusy(true)
    setVersionCheck('')
    try {
      const response = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' })
      const data = (await response.json()) as { version?: string }
      const latest = String(data.version ?? '')
      if (!latest) setVersionCheck('读不到线上版本')
      else if (latest === APP_VERSION) setVersionCheck(`V${APP_VERSION} · 已是最新`)
      else setVersionCheck(`线上是 V${latest}，刷新即可更新`)
    } catch {
      setVersionCheck('检查失败，稍后再试')
    } finally {
      setVersionBusy(false)
    }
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
  const lastProgressSaveRef = useRef<Record<string, number>>({})
  const autoSavedRef = useRef<Set<string>>(new Set())
  const cloudBootDoneRef = useRef(false)
  const cloudPushChainRef = useRef<Promise<void>>(Promise.resolve())
  const [cloudSession, setCloudSession] = useState<CloudSession | null>(INITIAL_CLOUD_SESSION)
  const [cloudStatus, setCloudStatus] = useState<CloudStatus>(INITIAL_CLOUD_SESSION ? 'connecting' : 'off')
  const [cloudNotice, setCloudNotice] = useState('')
  const [cloudError, setCloudError] = useState('')
  const [cloudBusy, setCloudBusy] = useState(false)
  const [cloudLastSyncAt, setCloudLastSyncAt] = useState(0)
  const [cloudCodeInput, setCloudCodeInput] = useState('')
  const [cloudCopied, setCloudCopied] = useState('')

  // 只有本地新开房才允许服务端建空房间；输错房码/过期链接必须被明确拒绝，而不是静默进空房。
  const room = useRoom(view === 'room' ? code : null, creatingRoom)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const migrated = await migrateLegacySources()
        const [loaded, savedProgress] = await Promise.all([listFilms(), listProgress()])
        if (cancelled) return
        setFilms(loaded)
        setProgress(savedProgress)
        if (migrated) setSourceNotice(`已从旧版本迁移 ${migrated} 个片源`)
      } catch (err) {
        if (!cancelled) setStorageError(err instanceof Error ? err.message : '本地片库读取失败')
      } finally {
        if (!cancelled) setLibraryReady(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const refreshLocalLibrary = async () => {
    const [loaded, savedProgress] = await Promise.all([listFilms(), listProgress()])
    setFilms(loaded)
    setProgress(savedProgress)
    return { films: loaded, progress: savedProgress }
  }

  const queueCloudPush = (session: CloudSession): Promise<void> => {
    const task = async () => {
      // 云端只需要 films / progress；不要再把 diagnostics、settings 一起读出来。
      const [films, progress] = await Promise.all([listFilms(), listProgress()])
      await pushCloudLibrary(session, films, progress)
      markCloudSynced(session)
      setCloudLastSyncAt(Date.now())
      setCloudError('')
    }
    const next = cloudPushChainRef.current.then(task, task)
    const guarded = next.catch(err => {
      setCloudError(err instanceof Error ? err.message : '云端备份失败')
      throw err
    })
    // 链本身保留一个已消化的分支，避免自动同步的 rejection 变成未处理异常。
    cloudPushChainRef.current = guarded.catch(() => undefined)
    return guarded
  }

  useEffect(() => {
    if (!libraryReady || !cloudSession || cloudBootDoneRef.current) return
    cloudBootDoneRef.current = true
    let cancelled = false
    setCloudStatus('connecting')
    setCloudNotice('正在读取云端片库…')
    void (async () => {
      try {
        const cloud = await pullCloudLibrary(cloudSession)
        if (cancelled) return
        const [localFilms, localProgress] = await Promise.all([listFilms(), listProgress()])
        if (cancelled) return

        if (!cloud.films.length && !cloud.progress.length) {
          setCloudStatus('ready')
          setCloudNotice('云端已连接 · 本机片库会自动加密备份')
          return
        }

        if (!localFilms.length && !localProgress.length) {
          await replaceLibrary(cloud.films, cloud.progress)
          if (cancelled) return
          const restored = await refreshLocalLibrary()
          if (cancelled) return
          markCloudSynced(cloudSession)
          setCloudStatus('ready')
          setCloudNotice(`已从云端恢复 ${restored.films.length} 部影片和 ${restored.progress.length} 条进度`)
          setCloudLastSyncAt(Date.now())
          return
        }

        const localLatest = localLatestTimestamp(localFilms, localProgress)
        const lastSync = getCloudLastSync(cloudSession)
        if (cloud.savedAt > localLatest) {
          // 云端更新，且本机在上次同步之后没有改动：直接跟随云端，避免每次换设备都要求手选。
          if (!lastSync || localLatest <= lastSync) {
            await replaceLibrary(cloud.films, cloud.progress)
            if (cancelled) return
            const restored = await refreshLocalLibrary()
            if (cancelled) return
            markCloudSynced(cloudSession)
            setCloudStatus('ready')
            setCloudNotice(`云端有更新，已同步 ${restored.films.length} 部影片`)
            setCloudLastSyncAt(Date.now())
            return
          }
          setCloudStatus('conflict')
          setCloudNotice('云端比本机新，而且本机也有未同步改动。先决定用哪一边覆盖。')
          setCloudLastSyncAt(cloud.savedAt)
          return
        }

        setCloudStatus('ready')
        setCloudNotice('云端已连接 · 本机片库会自动加密备份')
        setCloudLastSyncAt(cloud.savedAt)
      } catch (err) {
        if (cancelled) return
        setCloudStatus('error')
        setCloudError(err instanceof Error ? err.message : '云端片库读取失败')
        setCloudNotice('')
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libraryReady, cloudSession])

  useEffect(() => {
    if (!libraryReady || !cloudSession || cloudStatus !== 'ready') return
    const timer = window.setTimeout(() => {
      void queueCloudPush(cloudSession).catch(() => undefined)
    }, 15000)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [films, progress, libraryReady, cloudSession, cloudStatus])

  // 播放中 progress 每 4.5 秒写一次，15 秒防抖永远等不到；补一条低频兜底，
  // 把云端备份从「每 7 秒全量加密上传」压到「每分钟一次」。
  useEffect(() => {
    if (!libraryReady || !cloudSession || cloudStatus !== 'ready') return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void queueCloudPush(cloudSession).catch(() => undefined)
      }
    }, 60000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libraryReady, cloudSession, cloudStatus])

  const allFilms = useMemo(() => [...films, ...DEMO_FILMS], [films])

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
        tone: ['#8b7cff', '#5b8def'],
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
      tone: ['#64748b', '#334155'],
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
      const playable = buildCmsPlayable(active.cms, active.cmsEpisode.lineId, active.cmsEpisode.index)
      if (playable?.film.sources?.length) return playable.film.sources
    }
    return sourcesOf(active)
  }, [active])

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
    return [...films].sort((a, b) => {
      const aProgress = progressByFilmAll.get(a.id)?.updatedAt ?? 0
      const bProgress = progressByFilmAll.get(b.id)?.updatedAt ?? 0
      return bProgress - aProgress || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })
  }, [films, progressByFilmAll])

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
      tone: active?.tone ?? ['#8b7cff', '#5b8def'],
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
        setStorageError(err instanceof Error ? err.message : '直链自动保存失败')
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


  const sortedFilms = useMemo(
    () => [...films].sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite))),
    [films],
  )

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
        setStorageError(err instanceof Error ? err.message : '播放进度写入失败')
      })
  }

  const enterRoom = (nextCode: string, push = true, isCreating = false): boolean => {
    const normalized = normalizeCode(nextCode)
    if (normalized.length !== 6) {
      setCodeError('房码是 6 位字母或数字')
      return false
    }
    setCreatingRoom(isCreating)
    setCodeError('')
    setCode(normalized)
    setView('room')
    // pushState 让返回键回到首页，而不是直接退出站点；从等待页挑片回房时用 replace，避免堆历史。
    if (push) window.history.pushState({ room: normalized }, '', `${window.location.pathname}?room=${normalized}`)
    else window.history.replaceState({ room: normalized }, '', `${window.location.pathname}?room=${normalized}`)
    // 从首页热点区点进来时页面还停在原来的滚动位置，会把播放页画面顶上裁掉一截。
    window.scrollTo(0, 0)
    return true
  }

  const createRoom = () => {
    const nextCode = makeCode()
    setCodeInput(nextCode)
    enterRoom(nextCode, true, true)
  }

  // 只清页面态、不碰 history——浏览器返回键由 popstate 调用，不能再 replaceState 一次。
  const resetRoomState = () => {
    // 真退出（点返回/浏览器回退）：房间里只剩自己时让服务端立刻回收房号。
    room.leaveRoom()
    if (active) {
      persistProgress(active.id, playingSourceId || activeSource?.id, playerTimeRef.current, playerDurationRef.current, true)
    }
    setView('landing')
    setPendingStart(null)
    setCopied('')
    setCopiedCode(false)
    setInviteFallback('')
    setCustomUrl('')
    setUrlError('')
    setSourceError('')
    setSourceNotice('')
    setImportText('')
    setLocalSourceId('')
    setCodeError('')
    setSettingsOpen(false)
    window.scrollTo(0, 0)
  }

  const leaveRoom = () => {
    setLeaveConfirm(false)
    resetRoomState()
    window.history.replaceState({}, '', window.location.pathname)
  }

  // 手机点左上角 logo 就退房，TA 那边立刻变空房。只有自己一个人时不啰嗦，人多才拦一下。
  const requestLeave = () => {
    if (room.peerCount > 0) {
      setLeaveConfirm(true)
      return
    }
    leaveRoom()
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
    // 房码还没生成时不要复制一条 ?room= 空链接出去。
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

  const removeFilm = async (film: Film): Promise<void> => {
    await deleteFilm(film.id)
    setFilms(prev => prev.filter(item => item.id !== film.id))
  }

  const enableCloudLibrary = async () => {
    if (cloudBusy) return
    setCloudBusy(true)
    setCloudError('')
    setCloudNotice('')
    try {
      const data = await exportLibrary()
      const session = await createCloudLibrary(data.films, data.progress)
      markCloudSynced(session)
      cloudBootDoneRef.current = true
      setCloudSession(session)
      setCloudStatus('ready')
      setCloudNotice('云端片库已开启 · 片库、直链和进度会加密后自动备份')
      setCloudLastSyncAt(Date.now())
    } catch (err) {
      setCloudStatus('error')
      setCloudError(err instanceof Error ? err.message : '云端片库开启失败')
    } finally {
      setCloudBusy(false)
    }
  }

  const connectCloudLibrary = async () => {
    if (cloudBusy) return
    const parsed = parseCloudCode(cloudCodeInput)
    if (!parsed) {
      setCloudError('同步码格式不对，需要粘贴完整同步码')
      return
    }
    setCloudBusy(true)
    setCloudError('')
    setCloudNotice('正在连接云端…')
    try {
      const cloud = await pullCloudLibrary(parsed)
      const [localFilms, localProgress] = await Promise.all([listFilms(), listProgress()])
      cloudBootDoneRef.current = true
      saveCloudSession(parsed)
      setCloudSession(parsed)
      setCloudCodeInput('')
      setCloudLastSyncAt(cloud.savedAt)

      if (!cloud.films.length && !cloud.progress.length) {
        markCloudSynced(parsed)
        setCloudStatus('ready')
        setCloudNotice('云端片库为空 · 本机片库会自动备份上去')
        return
      }
      if (!localFilms.length && !localProgress.length) {
        await replaceLibrary(cloud.films, cloud.progress)
        const restored = await refreshLocalLibrary()
        markCloudSynced(parsed)
        setCloudStatus('ready')
        setCloudNotice(`已从云端恢复 ${restored.films.length} 部影片和 ${restored.progress.length} 条进度`)
        return
      }
      const localLatest = localLatestTimestamp(localFilms, localProgress)
      if (cloud.savedAt > localLatest) {
        setCloudStatus('conflict')
        setCloudNotice('已连接，但云端比本机新。先选择用哪一边覆盖，再继续自动同步。')
        return
      }
      markCloudSynced(parsed)
      setCloudStatus('ready')
      setCloudNotice('云端已连接 · 本机片库会自动加密备份')
    } catch (err) {
      setCloudStatus('error')
      setCloudError(err instanceof Error ? err.message : '云端片库连接失败')
      setCloudNotice('')
    } finally {
      setCloudBusy(false)
    }
  }

  const backupCloudNow = async () => {
    if (!cloudSession || cloudBusy) return
    setCloudBusy(true)
    setCloudError('')
    try {
      await queueCloudPush(cloudSession)
      setCloudStatus('ready')
      setCloudNotice('已加密备份到云端')
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : '云端备份失败')
    } finally {
      setCloudBusy(false)
    }
  }

  const restoreFromCloud = async () => {
    if (!cloudSession || cloudBusy) return
    if (!window.confirm('从云端恢复会覆盖本机片库和观看进度，继续？')) return
    setCloudBusy(true)
    setCloudError('')
    setCloudNotice('正在从云端恢复…')
    try {
      const cloud = await pullCloudLibrary(cloudSession)
      await replaceLibrary(cloud.films, cloud.progress)
      const restored = await refreshLocalLibrary()
      markCloudSynced(cloudSession)
      setCloudStatus('ready')
      setCloudNotice(`已从云端恢复 ${restored.films.length} 部影片和 ${restored.progress.length} 条进度`)
      setCloudLastSyncAt(cloud.savedAt)
    } catch (err) {
      setCloudStatus('error')
      setCloudError(err instanceof Error ? err.message : '从云端恢复失败')
      setCloudNotice('')
    } finally {
      setCloudBusy(false)
    }
  }

  const disconnectCloud = () => {
    if (cloudSession) clearCloudLastSync(cloudSession)
    clearCloudSession()
    cloudBootDoneRef.current = false
    setCloudSession(null)
    setCloudStatus('off')
    setCloudNotice('本机已断开云端；云端的加密快照仍然保留')
    setCloudError('')
    setCloudLastSyncAt(0)
  }

  const copyCloudCode = async () => {
    if (!cloudSession) return
    try {
      await copyText(cloudCode(cloudSession))
      setCloudCopied('code')
      window.setTimeout(() => setCloudCopied(''), 1800)
    } catch {
      setCloudError('复制失败，请手动选择同步码')
    }
  }

  const copyCloudLink = async () => {
    if (!cloudSession) return
    try {
      await copyText(cloudPairLink(cloudSession))
      setCloudCopied('link')
      window.setTimeout(() => setCloudCopied(''), 1800)
    } catch {
      setCloudError('复制失败，请手动复制同步码')
    }
  }

  const cloudStatusText = {
    off: '未开启',
    connecting: '连接中…',
    ready: '自动同步',
    conflict: '待选择',
    error: '连接异常',
  }[cloudStatus]

  // 房间状态里带一份线路摘要：加入者本机没有采集站索引时，靠它显示并切换线路。
  const sharedSourcesOf = (film: Film) =>
    (film.sources ?? [])
      .slice(0, 12)
      // 存原名（不截短），chip 渲染时再归一到站点名，副标题仍能显示「· 预告片」
      .map(item => ({ id: item.id, name: item.name.slice(0, 80), url: item.url.slice(0, 600) }))

  const playFilm = (film: Film, explicitSource?: FilmSource, startTime?: number) => {
    const source = explicitSource ?? defaultSource(film) ?? sourcesOf(film)[0]
    if (!source) return
    prefetchHls(source)
    // 没有显式指定进度时，从本机保存的观看位置继续；双方都会跳到同一时间点。
    const time = startTime ?? resumeTimeOf(film.id)
    room.push({
      filmId: film.id,
      sourceId: source.id,
      sourceProvider: source.provider,
      url: source.url,
      title: film.title,
      sourceList: sharedSourcesOf(film),
      paused: true,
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

  // 首页点内置影片：建房间后自动加载这一部（原来只建房间、不选片）。
  const startFilm = (film: Film, source?: FilmSource) => {
    prefetchHls(source ?? defaultSource(film) ?? sourcesOf(film)[0])
    if (view === 'room') {
      playFilm(film, source)
      return
    }
    setPendingStart({ film, source, time: resumeTimeOf(film.id) })
    if (normalizeCode(code).length === 6) enterRoom(code, false)
    else createRoom()
  }

  useEffect(() => {
    if (!pendingStart || view !== 'room' || !room.ready) return
    playFilm(pendingStart.film, pendingStart.source, pendingStart.time)
    setPendingStart(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingStart, view, room.ready])

  const switchSource = (film: Film, source: FilmSource) => {
    prefetchHls(source)
    const time = playerTimeRef.current || room.state.time
    room.push({
      filmId: film.id,
      sourceId: source.id,
      sourceProvider: source.provider,
      url: source.url,
      title: film.title,
      sourceList: sharedSourcesOf(film),
      paused: room.state.paused,
      time,
      event: 'sourceChange',
    })
  }

  // 房间里切线路 / 切集：走同一条 room.push 通道，两端一起换。
  const cmsIndex = active?.cms
  const cmsEpisodeInfo = active?.cmsEpisode
  const cmsReference =
    cmsIndex && cmsEpisodeInfo ? cmsIndex.lines.find(line => line.id === cmsEpisodeInfo.lineId) ?? cmsIndex.lines[0] : undefined
  const cmsLineId = parseCmsSourceId(room.state.sourceId)?.lineId ?? cmsEpisodeInfo?.lineId
  const cmsOptions =
    cmsIndex && cmsReference && cmsEpisodeInfo ? cmsLineOptions(cmsIndex, cmsReference, cmsEpisodeInfo.index) : []
  // 当前线路取自房间共享的 sourceId，B 端补全索引后也能定位到 A 正在用的那条线。
  const cmsCurrentLine = cmsIndex?.lines.find(line => line.id === cmsLineId) ?? cmsReference
  const cmsCurrentIndex =
    cmsReference && cmsEpisodeInfo && cmsCurrentLine
      ? cmsCurrentLine.id === cmsReference.id
        ? cmsEpisodeInfo.index
        : alignLineIndex(cmsCurrentLine, cmsReference, cmsEpisodeInfo.index)
      : -1

  const switchCmsLine = (nextLineId: string) => {
    if (!active || !cmsIndex || !cmsEpisodeInfo || !cmsReference) return
    const option = cmsLineOptions(cmsIndex, cmsReference, cmsEpisodeInfo.index).find(item => item.line.id === nextLineId)
    if (!option) return
    const playable = buildCmsPlayable(cmsIndex, option.line.id, option.index)
    if (!playable) return
    void upsertFilm({
      ...active,
      sources: playable.film.sources,
      cmsEpisode: playable.film.cmsEpisode,
      note: playable.film.note,
    })
      .then(saved => {
        const source = saved.sources?.find(item => item.id === playable.source.id) ?? playable.source
        switchSource(saved, source)
      })
      .catch(err => setStorageError(err instanceof Error ? err.message : '切换线路失败'))
  }

  const switchCmsEpisode = (index: number) => {
    if (!cmsIndex || !cmsCurrentLine) return
    const playable = buildCmsPlayable(cmsIndex, cmsCurrentLine.id, index)
    if (!playable) return
    void upsertFilm(playable.film)
      .then(saved => {
        const source = saved.sources?.find(item => item.id === playable.source.id) ?? playable.source
        playFilm(saved, source)
      })
      .catch(err => setStorageError(err instanceof Error ? err.message : '切换集数失败'))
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

  const loadCustomUrl = async (event: FormEvent) => {
    event.preventDefault()
    const url = parseHttpUrl(customUrl)
    if (!url) {
      setSourceNotice('')
      setUrlError('链接格式不对，需要以 http:// 或 https:// 开头的直链')
      return
    }
    if (isCmsApi(url)) {
      setSourceNotice('')
      setUrlError('不支持金鹰这类 CMS 采集 / 解析接口，只接受直接的 MP4 / m3u8 地址')
      return
    }

    const normalized = url.toString()
    const existingFilm = films.find(film => sourcesOf(film).some(source => source.url === normalized))
    if (existingFilm) {
      const existingSource = sourcesOf(existingFilm).find(source => source.url === normalized)
      setCustomUrl('')
      setUrlError('')
      setSourceError('')
      setSourceNotice('这条直链已在你的影片库里，直接播放')
      setSettingsOpen(false)
      startFilm(existingFilm, existingSource)
      return
    }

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
      title: titleFromUrl(url),
      subtitle: '本机保存的直链',
      url: normalized,
      license: '我的片源',
      note: '添加后可在片源中心补更多备用源',
      tone: ['#8b7cff', '#5b8def'],
      sources: [source],
      defaultSourceId: source.id,
      createdAt: now,
      updatedAt: now,
    }

    try {
      const saved = await upsertFilm(film)
      setCustomUrl('')
      setUrlError('')
      setSourceError('')
      setSourceNotice('已保存到影片库')
      setSettingsOpen(false)
      startFilm(saved, saved.sources?.[0])
    } catch (err) {
      setSourceNotice('')
      setSourceError(err instanceof Error ? err.message : '保存失败，未写入影片库')
    }
  }

  const importSources = async () => {
    const text = importText.trim()
    if (!text) {
      setSourceNotice('')
      setSourceError('先粘贴 JSON 片单或导出的影片库 JSON')
      return
    }

    try {
      const result = await importLibrary(text)
      const loaded = await listFilms()
      const savedProgress = await listProgress()
      setFilms(loaded)
      setProgress(savedProgress)
      setImportText('')
      setSourceError('')
      setSourceNotice(`已导入 ${result.films} 部影片${result.progress ? `、${result.progress} 条进度` : ''}`)
    } catch (err) {
      setSourceNotice('')
      setSourceError(err instanceof Error ? err.message : '导入失败')
    }
  }

  const exportSources = async () => {
    try {
      const data = await exportLibrary()
      await copyText(JSON.stringify(data, null, 2))
      setSourceError('')
      setSourceNotice('已复制完整影片库 JSON 到剪贴板')
    } catch (err) {
      setSourceNotice('')
      setSourceError(err instanceof Error ? err.message : '复制失败，请稍后重试')
    }
  }

  const downloadLibrary = async () => {
    try {
      const data = await exportLibrary()
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `onlyus-library-${new Date().toISOString().slice(0, 10)}.json`
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setSourceError('')
      setSourceNotice(`已导出 ${data.films.length} 部影片到文件`)
    } catch (err) {
      setSourceNotice('')
      setSourceError(err instanceof Error ? err.message : '导出失败')
    }
  }

  const handleSourceStatus = (kind: 'notice' | 'error', message: string) => {
    if (kind === 'error') {
      setSourceNotice('')
      setSourceError(message)
    } else {
      setSourceError('')
      setSourceNotice(message)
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
      setStorageError(err instanceof Error ? err.message : '片源检测结果写入失败')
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
  // 对端刚加入 / 重连时，Leader 立即用播放器真实 currentTime 发一帧快照。
  // room.state.time 只每 4 秒由 tick 更新，不能拿它当“当前进度”去招待新加入的人。
  useEffect(() => {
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

  const statusText = {
    connecting: '正在连接…',
    waiting: room.link === 'lost' ? '你掉线了 · 等待重连' : '等待 TA 加入',
    connected:
      room.link === 'lost'
        ? '你掉线了 · 正在重连'
        : `已连接 · ${room.peerCount + 1} 人${
            room.partnerStale
              ? ' · TA 掉线了'
              : room.partnerBuffering
                ? ' · TA 缓冲中'
                : room.partnerReady
                  ? ' · TA 已就绪'
                  : ''
          }`,
    error: '连接异常',
  }[room.status]

  // 手机上顶栏只有 390px，完整状态文案塞不下；短版保留同样的语义。
  const statusShort = {
    connecting: '连接中',
    waiting: room.link === 'lost' ? '掉线中' : '等待 TA',
    connected: room.link === 'lost' ? '掉线中' : room.partnerStale ? 'TA 掉线' : '已连接',
    error: '连接异常',
  }[room.status]

  if (view === 'admin') {
    return <AdminPanel />
  }

  return (
    <div className={view === 'landing' ? 'shell shell-wide' : view === 'room' ? 'shell shell-room' : 'shell'}>
      {view !== 'room' && (
      <header className={`nav${navSolid && view === 'landing' ? ' is-solid' : ''}`}>
        <button className="brand" type="button" onClick={leaveRoom}>
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" width="20" height="20">
              <rect x="4" y="7" width="18" height="13" rx="3" fill="currentColor" opacity=".9" />
              <rect x="20" y="13" width="8" height="12" rx="3" fill="currentColor" opacity=".55" />
              <circle cx="9" cy="13.5" r="1.6" fill="#0a0b10" />
              <circle cx="17" cy="13.5" r="1.6" fill="#0a0b10" />
            </svg>
          </span>
          <span>一起看</span>
          <span className="brand-en">ONLY US</span>
        </button>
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
            onPlay={startFilm}
            onSaveFilm={upsertFilm}
            recentCount={savedFilms.length}
            onJoinRoom={nextCode => {
              setCodeError('')
              return enterRoom(nextCode)
            }}
            librarySlot={savedFilms.length > 0 ? (
              <section className="recent-strip" id="recent" aria-label="继续看">
                <div className="recent-strip-head">
                  <h2>继续看</h2>
                  <span>
                    {savedFilms.length} 部 · 直链在本机{cloudSession ? '与云端' : ''}
                  </span>
                </div>
                <div className="recent-rail">
                  {savedFilms.map(film => {
                    const saved = progressByFilmAll.get(film.id)
                    return (
                      <ContinueCard
                        key={film.id}
                        film={film}
                        time={saved?.time ?? 0}
                        duration={saved?.duration ?? 0}
                        onContinue={() => startRecent(film, saved?.time ?? 0)}
                      />
                    )
                  })}
                </div>
              </section>
            ) : null}
          />

          <footer className="site-footer">
            <div>
              <strong>ONLY US</strong> · 两个人的私人影院
              <p>不提供任何视频内容，只同步播放你俩有权使用的片源。影片信息来自 TMDB，官方平台信息仅作外部跳转。</p>
            </div>
            <nav aria-label="站点链接">
              <a href="/admin">管理后台</a>
              <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer">TMDB</a>
            </nav>
          </footer>
        </main>
      ) : (
        <main className="room-page">
          <section className="room-bar">
            <button className="back-btn room-home" type="button" onClick={requestLeave} title="返回首页">
              <span className="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 32 32" width="15" height="15">
                  <rect x="4" y="7" width="18" height="13" rx="3" fill="currentColor" opacity=".9" />
                  <rect x="20" y="13" width="8" height="12" rx="3" fill="currentColor" opacity=".55" />
                  <circle cx="9" cy="13.5" r="1.6" fill="#0a0b10" />
                  <circle cx="17" cy="13.5" r="1.6" fill="#0a0b10" />
                </svg>
              </span>
              <span className="room-home-text">一起看</span>
            </button>
            <button
              className="room-code"
              type="button"
              onClick={() => void copyInvite('pill')}
              title="点击复制邀请链接"
            >
              <span>房码</span>
              <strong>{code}</strong>
              <em>{copied === 'pill' ? '已复制' : '复制链接'}</em>
            </button>

            <div className={`status-pill status-${room.status}`} title={statusText}>
              <i />
              <span className="status-full">{statusText}</span>
              <span className="status-short">{statusShort}</span>
            </div>

            <button className="room-settings" type="button" onClick={openSettings} aria-label="设置">
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" fill="none" stroke="currentColor" strokeWidth="1.7" />
                <path d="M19.4 13.6a7.6 7.6 0 0 0 0-3.2l2-1.2-2-3.4-2.1 1.2a7.7 7.7 0 0 0-2.8-1.6L14.2 3h-4.4l-.3 2.4a7.7 7.7 0 0 0-2.8 1.6l-2.1-1.2-2 3.4 2 1.2a7.6 7.6 0 0 0 0 3.2l-2 1.2 2 3.4 2.1-1.2a7.7 7.7 0 0 0 2.8 1.6l.3 2.4h4.4l.3-2.4a7.7 7.7 0 0 0 2.8-1.6l2.1 1.2 2-3.4-2-1.2Z" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </button>
          </section>

          {view === 'room' && <LinkBar link={room.link} since={room.linkSince} onRetry={room.retryLink} />}

          {room.error && (
            <div className="error-bar" role="alert">
              <span>{room.error}</span>
              {room.status === 'error' && (
                <button type="button" onClick={leaveRoom}>返回首页</button>
              )}
            </div>
          )}

          {inviteFallback ? (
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

          <section className={`room-stage${active ? '' : ' is-waiting'}`} ref={roomStageRef}>
            {/* 空房间是产品最关键的一屏：房码要大到能念出来，对方进来要有明确状态翻转。 */}
            <div className="waiting">
              <div className="waiting-inner">
                <span className="waiting-kicker">
                  {room.status === 'error'
                    ? '这个房间不存在'
                    : room.peerCount > 0
                      ? 'TA 已进入放映室'
                      : '放映室已就绪 · 等一个人'}
                </span>
                <strong className="waiting-code">{normalizeCode(code) || '······'}</strong>
                <p className="waiting-sub">
                  {room.peerCount > 0
                    ? '房间对上了。挑一部片，两边会同一秒开始，进度自动对齐。'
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
                <p className="waiting-hint">
                  {room.peerCount > 0
                    ? '两边都进来了，选片后自动同步'
                    : '对方打开你发的链接就能进，也可以在首页输这 6 位房码'}
                </p>
                {codeError ? <p className="waiting-error">{codeError}</p> : null}
              </div>
            </div>

            <div className="room-stage-main">
              <Player
                state={room.state}
                selfPeerId={room.selfPeerId}
                poster={active?.poster}
                title={active?.title}
                episodeLabel={cmsEpisodeInfo ? cmsEpisodeInfo.name : undefined}
                sourceLabel={activeSource?.name ? shortSourceName(activeSource.name) : cmsCurrentLine?.sourceName}
                onSwapSource={
                  cmsOptions.length > 1
                    ? () => {
                        // 卡死时直接切到下一条不同于当前的线路，不把用户踢回首页。
                        const currentId = cmsCurrentLine?.id
                        const next = cmsOptions.find(option => option.line.id !== currentId)
                        if (next) switchCmsLine(next.line.id)
                      }
                    : undefined
                }
                sources={activeSources}
                partnerReaction={room.partnerReaction}
                partnerBuffering={room.partnerBuffering}
                partnerView={room.partnerView}
                soloWaiting={room.peerCount === 0}
                onCopyInvite={() => void copyInvite('share')}
                onReaction={room.sendReaction}
                onEvent={handlePlayerEvent}
                onHealth={health => void updateSourceHealth(health)}
                onDiagnostic={recordDiagnostic}
                onLocalSourceChange={setLocalSourceId}
                onPresence={patch => {
                  // 位置心跳（只有 time/duration/playing）走实时通道，不落库。
                  const persist =
                    patch.ready !== undefined ||
                    patch.buffering !== undefined ||
                    patch.filmId !== undefined ||
                    patch.sourceId !== undefined
                  void room.setPresence(patch, persist ? undefined : { persist: false })
                }}
                onLocalTime={(time, duration) => {
                  playerTimeRef.current = time
                  playerDurationRef.current = duration
                  if (active) persistProgress(active.id, playingSourceId || activeSource?.id, time, duration)
                }}
              />
            </div>

            <aside className="room-side">
              <div className="room-side-head">
                <h1 className="stage-title">{active?.title ?? '等一部片，也等一个人'}</h1>
                <p className="stage-meta">
                  {typeof active?.voteAverage === 'number' && active.voteAverage > 0 ? (
                    <span className="stage-score">TMDB {active.voteAverage.toFixed(1)}</span>
                  ) : null}
                  {active?.year ? <span>{active.year}</span> : null}
                  {active?.genres?.length ? <span>{active.genres.slice(0, 2).join(' / ')}</span> : null}
                  <span className="stage-kicker">
                    {active
                      ? `${activeLabel}${
                          activeSource?.name ? ` · ${shortSourceName(activeSource.name)}` : ''
                        }`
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
                <button className="pill-action" type="button" onClick={() => void copyInvite('share')}>
                  <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                    <path d="M12 16V5m0 0L8 9m4-4 4 4M5 15v3.2h14V15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  {copied === 'share' ? '已复制' : '分享'}
                </button>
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
                    <p className="stage-sub">{active?.subtitle ?? '回到首页搜一部片；选好源，两边会同时开始。'}</p>
                    {active?.overview ? <p className="side-overview">{active.overview}</p> : <p className="side-empty">这部片没有简介数据。</p>}
                    {activeSource?.name ? (
                      <p className="side-note">当前片源 · {shortSourceName(activeSource.name)}</p>
                    ) : null}
                  </div>
                ) : cmsIndex && cmsReference && cmsEpisodeInfo && cmsOptions.length > 0 ? (
                  <div className="side-episodes">
                    <div className="side-head">
                      <strong>选集</strong>
                      <span>{(cmsCurrentLine ?? cmsReference).episodes.length} 集</span>
                    </div>
                    {cmsOptions.length > 1 && (
                      <div className="line-chips" role="group" aria-label="切换线路">
                        {cmsOptions.map(option => (
                          <button
                            key={option.line.id}
                            type="button"
                            className={`line-chip${(cmsLineId ?? cmsReference.id) === option.line.id ? ' is-current' : ''}`}
                            onClick={() => switchCmsLine(option.line.id)}
                            aria-pressed={(cmsLineId ?? cmsReference.id) === option.line.id}
                          >
                            {lineChipName(option.line.sourceName)}
                            <span>{option.line.episodes.length}集</span>
                          </button>
                        ))}
                      </div>
                    )}
                    {(cmsCurrentLine ?? cmsReference).episodes.length > 1 && (
                      <div className="episode-grid" role="group" aria-label="切换集数">
                        {(cmsCurrentLine ?? cmsReference).episodes.map((item, index) => (
                          <button
                            key={`${index}-${item.url}`}
                            type="button"
                            className={`episode-cell${index === Math.max(cmsCurrentIndex, 0) ? ' is-current' : ''}`}
                            onClick={() => switchCmsEpisode(index)}
                            aria-current={index === Math.max(cmsCurrentIndex, 0)}
                            title={item.name}
                          >
                            {index + 1}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : active && (active.sources?.length ?? 0) > 1 ? (
                  // 加入者没有本机 cms 索引，但房间带来了线路摘要：照样能看见、能切。
                  <div className="side-episodes">
                    <div className="side-head">
                      <strong>选集</strong>
                      <span>{active.sources?.length ?? 0} 条线路</span>
                    </div>
                    <div className="line-chips" role="group" aria-label="切换线路">
                      {(active.sources ?? []).map(source => {
                        const current = (room.state.sourceId || activeSource?.id) === source.id
                        return (
                          <button
                            key={source.id}
                            type="button"
                            className={`line-chip${current ? ' is-current' : ''}`}
                            onClick={() => switchSource(active, source)}
                            aria-pressed={current}
                          >
                            {lineChipName(source.name)}
                            <span>1集</span>
                          </button>
                        )
                      })}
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

      <SettingsSheet open={settingsOpen} onClose={() => setSettingsOpen(false)} version={APP_VERSION}>
        {/* 第一屏只放真正会调的东西：观感开关 + 进房。片源维护收进下面的折叠区。 */}
        <section className="settings-section" id="settings-prefs">
          <div className="settings-section-head">
            <div>
              <h3>体验</h3>
              <p>只影响这台设备，不同步给对方。</p>
            </div>
          </div>
          <div className="pref-list">
            <div className="pref-row">
              <div className="pref-text">
                <strong>减少动效</strong>
                <span>关掉入场与过渡动画，老设备更顺。</span>
              </div>
              <button
                className={`pref-switch${prefs.reduceMotion ? ' is-on' : ''}`}
                type="button"
                role="switch"
                aria-checked={prefs.reduceMotion}
                aria-label="减少动效"
                onClick={() => updatePrefs({ reduceMotion: !prefs.reduceMotion })}
              >
                <i aria-hidden="true" />
              </button>
            </div>
            <div className="pref-row">
              <div className="pref-text">
                <strong>版本</strong>
                <span>{versionCheck || 'V' + APP_VERSION}</span>
              </div>
              <button className="ghost pref-action" type="button" onClick={() => void checkVersion()} disabled={versionBusy}>
                {versionBusy ? '检查中…' : '检查更新'}
              </button>
            </div>
          </div>
        </section>

        <section className="settings-section" id="settings-join">
          <div className="settings-section-head">
            <div>
              <h3>加入放映室</h3>
              <p>对方发来房码时，在这里直接进。</p>
            </div>
          </div>
          <form
            className="join-form settings-join"
            onSubmit={event => {
              event.preventDefault()
              if (enterRoom(codeInput)) setSettingsOpen(false)
            }}
          >
            <input
              value={codeInput}
              onChange={event => setCodeInput(normalizeCode(event.target.value))}
              placeholder="输入 6 位房码"
              inputMode="text"
              autoCapitalize="characters"
              autoComplete="off"
              maxLength={6}
              aria-label="房码"
            />
            <button className="secondary" type="submit">加入</button>
          </form>
          {codeError && <p className="form-error">{codeError}</p>}
        </section>

        <details className="settings-section settings-fold" id="settings-library">
          <summary className="settings-fold-summary">
            <div>
              <strong>片源管理</strong>
              <span>{sortedFilms.length} 部本机影片 · 直链、分集与批量导入</span>
            </div>
            <i className="settings-fold-caret" aria-hidden="true" />
          </summary>
          <div className="settings-fold-body">
          {storageError && <p className="form-error storage-error">{storageError}</p>}
          {!libraryReady && <p className="form-note">正在读取本机影片库…</p>}
          {sourceError && <p className="form-error">{sourceError}</p>}
          {sourceNotice && <p className="form-note">{sourceNotice}</p>}
          <SourceManager
            films={sortedFilms}
            activeFilmId={room.state.filmId}
            activeSourceId={playingSourceId}
            onSave={async (film: Film) => {
              await upsertFilm(film)
            }}
            onDelete={removeFilm}
            onPlay={(film, source) => {
              setSettingsOpen(false)
              startFilm(film, source)
            }}
            onSwitch={(film, source) => {
              setSettingsOpen(false)
              if (view === 'room') switchSource(film, source)
              else startFilm(film, source)
            }}
            onStatus={handleSourceStatus}
          />

          <form className="url-form settings-url-form" onSubmit={loadCustomUrl}>
            <div className="url-form-head">
              <strong>加载自己的直链</strong>
              <span>MP4 / HLS · 保存后可直接开房</span>
            </div>
            <div className="url-row">
              <input
                value={customUrl}
                onChange={event => setCustomUrl(event.target.value)}
                placeholder="https://your-cdn.com/movie.mp4"
                inputMode="url"
                aria-label="视频直链"
              />
              <button className="secondary" type="submit">加载并保存</button>
            </div>
            {urlError && <p className="form-error">{urlError}</p>}
          </form>
          </div>
        </details>

        <section className="settings-section" id="settings-data">
          <div className="settings-section-head">
            <div>
              <h3>数据与备份</h3>
              <p>默认只在本机；开启云端后加密备份，换设备用同步码恢复。</p>
            </div>
            <span className={`cloud-badge cloud-${cloudStatus}`}>{cloudStatusText}</span>
          </div>

          {cloudError && <p className="form-error">{cloudError}</p>}

          {!cloudSession ? (
            <div className="cloud-panel">
              <p className="cloud-hint">
                服务器只存 AES-GCM 密文，不存直链明文；解密密钥不上传。同步码就是钥匙，只发给 TA。
              </p>
              <div className="cloud-actions">
                <button className="secondary" type="button" onClick={() => void enableCloudLibrary()} disabled={cloudBusy}>
                  {cloudBusy ? '处理中…' : '开启云端备份'}
                </button>
              </div>
              <form
                className="cloud-join"
                onSubmit={event => {
                  event.preventDefault()
                  void connectCloudLibrary()
                }}
              >
                <input
                  value={cloudCodeInput}
                  onChange={event => setCloudCodeInput(event.target.value)}
                  placeholder="粘贴完整同步码"
                  autoComplete="off"
                  aria-label="云端同步码"
                />
                <button className="secondary" type="submit" disabled={cloudBusy}>连接已有云端</button>
              </form>
            </div>
          ) : (
            <div className="cloud-panel">
              <div className="cloud-code-row">
                <span>同步码</span>
                <code>{cloudCode(cloudSession)}</code>
              </div>
              <div className="cloud-actions">
                <button className="secondary" type="button" onClick={() => void copyCloudCode()}>
                  {cloudCopied === 'code' ? '已复制' : '复制同步码'}
                </button>
                <button className="secondary" type="button" onClick={() => void copyCloudLink()}>
                  {cloudCopied === 'link' ? '已复制' : '复制配对链接'}
                </button>
              </div>
              <div className="cloud-actions">
                <button className="secondary" type="button" onClick={() => void backupCloudNow()} disabled={cloudBusy}>
                  {cloudBusy ? '处理中…' : '立即备份'}
                </button>
                <button className="ghost" type="button" onClick={() => void restoreFromCloud()} disabled={cloudBusy}>
                  从云端恢复
                </button>
                {cloudStatus === 'conflict' && (
                  <button className="secondary" type="button" onClick={() => void backupCloudNow()} disabled={cloudBusy}>
                    用本机覆盖云端
                  </button>
                )}
                <button className="ghost" type="button" onClick={disconnectCloud}>断开本机</button>
              </div>
              <p className="cloud-hint">
                服务器只存密文，解密密钥不上传；同步码 / 配对链接等于钥匙，只发给 TA。恢复会覆盖本机片库和进度。
              </p>
            </div>
          )}

          {cloudNotice && <p className="form-note">{cloudNotice}</p>}
          {cloudLastSyncAt > 0 && (
            <p className="form-note">上次云端备份：{new Date(cloudLastSyncAt).toLocaleString('zh-CN')}</p>
          )}

          <details className="import-box">
            <summary>批量导入 / 导出完整影片库 JSON</summary>
            <p className="import-hint">
              可导入旧版数组片单（每项含 title 和 url），也可导入本应用导出的完整影片库；只接受 http/https 直链。
            </p>
            <textarea
              value={importText}
              onChange={event => setImportText(event.target.value)}
              placeholder={'[{"title":"片名","url":"https://..."}]'}
              aria-label="批量片源 JSON"
            />
            <div className="import-actions">
              <button className="secondary" type="button" onClick={() => void importSources()}>导入</button>
              <button className="secondary" type="button" onClick={() => void exportSources()}>复制完整影片库</button>
              <button className="secondary" type="button" onClick={() => void downloadLibrary()}>导出文件</button>
            </div>
          </details>
        </section>
      </SettingsSheet>
    </div>
  )
}

export default App
