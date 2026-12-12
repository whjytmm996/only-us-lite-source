import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import type Hls from 'hls.js/light'
import { castHls, ensureGoogleCast, watchCastState } from '../lib/cast'
import { getSetting, saveSetting } from '../lib/db'
import type { FilmSource } from '../lib/library'
import type { ReactionKind, ReactionPayload, RoomState, SyncEvent } from '../lib/types'
import type { PartnerView } from '../lib/use-room'

const AUDIO_PREF_KEY = 'player.audio.v1'
const SEEK_STEP_SECONDS = 5
// 双击两侧的快进/快退时长：用大众肌肉记忆的 10 秒，键盘步进仍是 5 秒（更细）。
const SEEK_TAP_SECONDS = 10
// 长按加速：按住 500ms 进入 2 倍速，松手立刻还原。
const HOLD_DELAY_MS = 500
const HOLD_RATE = 2
const REACTION_COOLDOWN_MS = 1500
// 2.8 秒连一条弹幕都来不及发：手指刚抬起，进度条和表情键就没了。
const CONTROLS_HIDE_MS = 4500
const BUFFER_WAIT_MS = 2000
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]

const REACTIONS: Array<{ kind: ReactionKind; emoji: string; label: string }> = [
  { kind: 'laugh', emoji: '😂', label: '笑死' },
  { kind: 'scared', emoji: '😱', label: '怕了' },
  { kind: 'heart', emoji: '🥹', label: '心动' },
]

function reactionLabel(kind: ReactionKind): string {
  return REACTIONS.find(item => item.kind === kind)?.label ?? ''
}

function castErrorMessage(error: unknown): string {
  const detail =
    typeof error === 'object' && error !== null
      ? [String((error as { code?: unknown }).code ?? ''), String((error as { description?: unknown }).description ?? '')]
          .join(' ')
          .toLowerCase()
      : String(error).toLowerCase()

  if (
    detail.includes('cast-sdk-load-failed') ||
    detail.includes('cast-sdk-unavailable') ||
    detail.includes('cast-api-unavailable')
  ) {
    return '没加载到 Google Cast。用 Chrome / Edge 打开，确认电视和电脑在同一 Wi-Fi；Safari 走 AirPlay。'
  }
  if (detail.includes('cancel')) return '已取消投屏。'
  if (detail.includes('receiver') || detail.includes('device') || detail.includes('timeout') || detail.includes('no_session')) {
    return '没找到电视：确认电视 / Chromecast 和这台设备在同一 Wi-Fi，Chrome 里能看到 Cast 设备。'
  }
  if (detail.includes('load')) return '电视连上了，但片源没拉起来。换一条线路再投；这条 HLS 可能被源站 CORS 拦住。'
  return 'HLS 投屏没起来。确认电视 / Chromecast 与电脑同一 Wi-Fi；MP4 / 原生 HLS 仍可走系统投屏。'
}

type AudioPref = {
  volume: number
  muted: boolean
}

type PlayerActions = {
  toggle: () => void
  seekBy: (delta: number) => void
  nudgeVolume: (delta: number) => void
  toggleMute: () => void
  toggleFullscreen: () => void
  react: (kind: ReactionKind) => void
}

type FloatingReaction = {
  id: string
  emoji: string
  label: string
  side: 'self' | 'partner'
  at: number
}

type WakeLockSentinelLike = {
  release: () => Promise<void>
}

type WakeLockNavigator = Navigator & {
  wakeLock?: {
    request: (type: 'screen') => Promise<WakeLockSentinelLike>
  }
}

type CastRemote = {
  state?: 'disconnected' | 'connecting' | 'connected'
  prompt?: () => Promise<void>
  addEventListener: (type: string, listener: () => void) => void
  removeEventListener: (type: string, listener: () => void) => void
}

type CastVideo = HTMLVideoElement & {
  remote?: CastRemote
  webkitShowPlaybackTargetPicker?: () => void
  webkitCurrentPlaybackTargetIsWireless?: boolean
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

type Diagnostic = {
  stage: string
  reason: string
  httpStatus?: number
  at: number
  position?: number
  duration?: number
}

type SourceHealth = {
  sourceId: string
  ok: boolean
  stage?: string
  reason?: string
  httpStatus?: number
}

type PlayerProps = {
  state: RoomState
  selfPeerId: string
  poster?: string
  title?: string
  episodeLabel?: string
  /** 当前线路名（金鹰资源 / 火狐资源…），加载态和卡死态要告诉用户卡在哪条线上。 */
  sourceLabel?: string
  /** 当前线路 8 秒没首帧时，直接切到下一条可用线路。 */
  onSwapSource?: () => void
  sources?: FilmSource[]
  partnerReaction?: ReactionPayload | null
  partnerBuffering?: boolean
  /** TA 的在场视图：时间与接收时刻，用来在进度条上画出 TA 的位置。 */
  partnerView?: PartnerView | null
  /** 房里只有自己一个人：画面停在 0:00 时给一句明确的「在等谁、怎么把人叫进来」。 */
  soloWaiting?: boolean
  onCopyInvite?: () => void
  onReaction?: (reaction: ReactionPayload) => void
  onEvent: (event: SyncEvent, time: number, paused: boolean, playbackRate?: number) => void
  onLocalTime?: (time: number, duration: number) => void
  onHealth?: (health: SourceHealth) => void
  onDiagnostic?: (diagnostic: Diagnostic & { sourceId: string }) => void
  onLocalSourceChange?: (sourceId: string) => void
  onPresence?: (patch: {
    ready?: boolean
    buffering?: boolean
    filmId?: string
    sourceId?: string
    time?: number
    duration?: number
    playing?: boolean
  }) => void
}

type HlsErrorData = {
  fatal: boolean
  type: string
  details: string
  reason?: string
  response?: { code?: number; text?: string }
}

type LoadOptions = {
  resumeTime?: number
  play?: boolean
  isRetry?: boolean
  override?: boolean
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

type DetectedKind = 'mp4' | 'hls' | 'unknown'

function quickKind(url: string): 'mp4' | 'hls' | null {
  let value = url
  try {
    value = decodeURIComponent(url)
  } catch {
    /* 非法转义就按原串判断 */
  }
  if (/\.m3u8(?:[?#&]|$)/i.test(value)) return 'hls'
  if (/\.mp4(?:[?#&]|$)/i.test(value)) return 'mp4'
  return null
}

async function readPrefix(response: Response, maxBytes = 256): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      const slice = value.subarray(0, maxBytes - text.length)
      text += decoder.decode(slice, { stream: true })
      if (text.trimStart().startsWith('#EXTM3U')) break
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return text
}

async function detectKind(url: string): Promise<DetectedKind> {
  const quick = quickKind(url)
  if (quick) return quick

  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), 3000)
  try {
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-127' },
      signal: controller.signal,
    })
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (/mpegurl|m3u8|application\/x-mpegurl/.test(contentType)) return 'hls'
    if (contentType.startsWith('video/')) return 'mp4'
    // 部分源站忽略 Range 并返回完整视频；这里只读前 256 字节，随后主动 cancel。
    const sample = await readPrefix(response)
    if (sample.trimStart().startsWith('#EXTM3U')) return 'hls'
  } catch {
    // CORS / 超时 / 中止时不猜 MP4，交给播放器按原生视频尝试并保留手动类型兜底。
  } finally {
    window.clearTimeout(timeout)
    controller.abort()
  }
  return 'unknown'
}

function stageFromDetails(details: string): string {
  if (/manifest/i.test(details)) return 'Manifest'
  if (/level|playlist/i.test(details)) return 'Playlist'
  if (/frag/i.test(details)) return 'Fragment'
  if (/key/i.test(details)) return 'Key'
  if (/buffer|decode|append/i.test(details)) return 'Decode'
  return 'Network'
}

function describeHlsError(data: HlsErrorData): Diagnostic & { retryable: boolean; keyError: boolean; mediaError: boolean } {
  const stage = stageFromDetails(data.details)
  const httpStatus = Number(data.response?.code) || undefined
  const mediaError = data.type === 'mediaError'
  const keyError = /key/i.test(data.details)
  const authStatus = httpStatus === 401 || httpStatus === 403 || httpStatus === 404 || httpStatus === 410 || httpStatus === 444

  let reason = data.reason || data.details
  if (mediaError) reason = '视频编码或封装无法解码。'
  else if (keyError) reason = '密钥加载失败，可能是鉴权、CORS 或密钥地址失效。'
  else if (httpStatus === 444) reason = '源站关闭了请求（HTTP 444），可能与访问策略、请求环境或源站规则有关；具体原因需查看源站日志。'
  else if (httpStatus === 403 || httpStatus === 401) reason = `源站拒绝访问（HTTP ${httpStatus}）。`
  else if (httpStatus === 404 || httpStatus === 410) reason = `片源不存在（HTTP ${httpStatus}）。`
  else if (httpStatus && httpStatus >= 500) reason = `源站服务异常（HTTP ${httpStatus}）。`
  else if (httpStatus) reason = `请求失败（HTTP ${httpStatus}）。`
  else if (data.type === 'networkError') reason = '网络失败：可能是 CORS、连接被重置或源站拒绝。'

  const retryable =
    data.type === 'networkError' &&
    !authStatus &&
    !keyError &&
    !(httpStatus === 0 && /manifest|level/i.test(data.details)) &&
    (httpStatus === undefined || httpStatus === 408 || httpStatus === 429 || httpStatus >= 500)

  return { stage, reason, httpStatus, at: Date.now(), retryable, keyError, mediaError }
}

function nativeError(code: number | undefined): Diagnostic {
  const messages: Record<number, string> = {
    1: '加载被中止（可能切换了片源或浏览器取消请求）。',
    2: '网络连接失败：服务器拒绝、断连或被跨域拦截。',
    3: '视频解码失败，编码可能不被浏览器支持。',
    4: '浏览器无法识别这个地址或媒体格式。',
  }
  return {
    stage: 'Native',
    reason: messages[code ?? 0] ?? '视频加载失败。',
    at: Date.now(),
  }
}

function syntheticSource(state: RoomState): FilmSource {
  return {
    id: state.sourceId || `state-${state.url}`,
    filmId: state.filmId || 'external',
    name: '当前片源',
    url: state.url,
    type: 'auto',
    priority: 0,
    createdAt: 0,
    updatedAt: 0,
    lastCheckStatus: 'unknown',
  }
}

function resolveSource(sources: FilmSource[], state: RoomState): FilmSource | null {
  if (!state.url) return null
  const list = [...sources].sort((a, b) => a.priority - b.priority)
  const byId = state.sourceId ? list.find(source => source.id === state.sourceId) : undefined
  const byUrl = list.find(source => source.url === state.url)
  return byId ?? byUrl ?? (list[0] || syntheticSource(state))
}

export function Player({
  state,
  selfPeerId,
  poster,
  title,
  episodeLabel,
  sourceLabel,
  onSwapSource,
  sources = [],
  partnerReaction = null,
  partnerBuffering = false,
  partnerView = null,
  soloWaiting = false,
  onCopyInvite,
  onReaction,
  onEvent,
  onLocalTime,
  onHealth,
  onDiagnostic,
  onLocalSourceChange,
  onPresence,
}: PlayerProps) {
  const shellRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const sourcesRef = useRef(sources)
  const loadedKeyRef = useRef('')
  const currentSourceRef = useRef<FilmSource | null>(null)
  const overrideSourceRef = useRef<FilmSource | null>(null)
  const lastRoomSourceKeyRef = useRef('')
  const sourceIndexRef = useRef(0)
  const pendingTimeRef = useRef<number | null>(null)
  const pendingSetAtRef = useRef(0)
  const pendingPlayRef = useRef(false)
  const applyingUntilRef = useRef(0)
  // 本机刚做过显式操作（拖进度 / 键盘步进 / 播放暂停）后的缓冲期：
  // 期间忽略对方还在路上的旧进度心跳，否则刚拖到 40 分钟会被一条 1 秒前的 tick 拽回去。
  const localIntentUntilRef = useRef(0)
  const lastSeqRef = useRef(0)
  const lastRemoteActorRef = useRef('')
  const lastTimeUiRef = useRef(0)
  // 最新房间状态快照：visibilitychange 只挂一次监听，闭包里的 state 会陈旧成「进后台那一刻」。
  const liveStateRef = useRef(state)
  // 本机这次暂停是不是用户自己按的。切后台 / 来电 / 系统中断是被浏览器停的，不算用户意图，
  // 只有区分开，才能做到「被动停了自己追上，主动停了别被拽起来」。
  const userPausedRef = useRef(false)
  const loadTokenRef = useRef(0)
  const retryCountRef = useRef(0)
  const retryTimerRef = useRef<number | null>(null)
  const failureDoneRef = useRef(false)
  const reportedHealthRef = useRef('')
  const failoverNoticeTimerRef = useRef<number | null>(null)
  const loadSourceRef = useRef<(source: FilmSource, options?: LoadOptions) => Promise<void>>(async () => {})
  const onEventRef = useRef(onEvent)
  const onLocalTimeRef = useRef(onLocalTime)
  const onHealthRef = useRef(onHealth)
  const onDiagnosticRef = useRef(onDiagnostic)
  const onLocalSourceChangeRef = useRef(onLocalSourceChange)
  const onPresenceRef = useRef(onPresence)
  const onReactionRef = useRef(onReaction)

  useEffect(() => {
    liveStateRef.current = state
  })

  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [videoAspect, setVideoAspect] = useState(0)
  const [scrubbing, setScrubbing] = useState<number | null>(null)
  // 进度条悬停/拖动时的时间气泡：不给反馈就只能盲拖。
  const [scrubTip, setScrubTip] = useState<{ ratio: number; time: number } | null>(null)
  // 已缓冲比例：弱网时能一眼看出哪一段拖过去不用等，不用盲试。
  const [buffered, setBuffered] = useState(0)
  const [needsGesture, setNeedsGesture] = useState(false)
  // 单人等待层：默认盖在 0:00 上，点一下就散，不跟用户抢控制。
  // 记住的是「哪个片源被点掉过」，换片 / 换源后自动重新提示，不需要 effect 去清理。
  const [soloDismissedFor, setSoloDismissedFor] = useState('')
  const soloDismissed = Boolean(state.url) && soloDismissedFor === state.url
  const [atHead, setAtHead] = useState(true)
  const [muted, setMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const [playing, setPlaying] = useState(false)
  const [buffering, setBuffering] = useState(false)
  // 播放中连续缓冲超过 6 秒：给一个明确的出口，而不是让人盯着转圈
  const [stallTip, setStallTip] = useState(false)
  const stallTimerRef = useRef<number | null>(null)
  const clearStall = () => {
    if (stallTimerRef.current !== null) {
      window.clearTimeout(stallTimerRef.current)
      stallTimerRef.current = null
    }
    setStallTip(false)
  }
  // 首帧还没到就点了播放：记下意图，等 canplay 自动起播，别再让用户点第二下（第二下会落成暂停）。
  const [centerPending, setCenterPending] = useState(false)
  const [loadError, setLoadError] = useState('')
  // 片源加载态：readyState 迟迟不到 1 的时候，界面不能只留一块黑。
  // ready → 什么都没发生；loading → 1.5 秒还没首帧；stalled → 8 秒还没首帧。
  const [sourcePhase, setSourcePhase] = useState<'ready' | 'loading' | 'stalled'>('ready')
  /** 进房等待首帧的秒数，直接写在加载态里 */
  const [sourcingSeconds, setSourcingSeconds] = useState(0)
  /** 本次进房已经自动换过一次线路，别在两条都慢的线上来回弹 */
  const autoSwappedRef = useRef(false)
  // 换线回调放进 ref：它每次渲染都是新函数，直接当 effect 依赖会让 12 秒计时反复重置。
  const onSwapSourceRef = useRef(onSwapSource)
  useEffect(() => {
    onSwapSourceRef.current = onSwapSource
  }, [onSwapSource])
  // 竖屏全屏时画面尺寸不会变大，只多出上下黑边，给一句横屏提示。
  const [rotateHint, setRotateHint] = useState(false)
  const rotateHintTimerRef = useRef<number | undefined>(undefined)
  const [stage, setStage] = useState('')
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([])
  const [failoverNotice, setFailoverNotice] = useState('')
  const [qualityLevels, setQualityLevels] = useState<Array<{ index: number; label: string }>>([])
  const [qualityLevel, setQualityLevel] = useState(-1)
  const [controlsVisible, setControlsVisible] = useState(true)
  // 仅保留给旧客户端发来的 countdown 事件做兼容；新客户端不再显示倒计时。
  const [countdown, setCountdown] = useState<number | null>(null)
  const [pauseNotice, setPauseNotice] = useState<{ remote: boolean; time: number } | null>(null)
  const [partnerWait, setPartnerWait] = useState(false)
  const [floatingReactions, setFloatingReactions] = useState<FloatingReaction[]>([])
  const [reactionReady, setReactionReady] = useState(true)
  const [reactionOpen, setReactionOpen] = useState(false)
  // 倍速 / 清晰度改成弹出菜单：原生 select 在深色画面里太像报表控件。
  const [menu, setMenu] = useState<'rate' | 'quality' | null>(null)
  const [castSupported, setCastSupported] = useState(false)
  const [castState, setCastState] = useState<'idle' | 'connecting' | 'connected'>('idle')
  const [castNotice, setCastNotice] = useState('')
  // 手势反馈：双击快进/快退的涟漪，长按加速的角标。
  const [seekPulse, setSeekPulse] = useState<{ dir: 'fwd' | 'back'; id: number } | null>(null)
  const [fastHold, setFastHold] = useState(false)
  const pulseTimerRef = useRef<number | null>(null)
  const holdTimerRef = useRef<number | null>(null)
  const holdPrevRateRef = useRef(1)
  const holdFiredRef = useRef(false)
  const pressRef = useRef<{ x: number; y: number; id: number; moved: boolean; hold: boolean } | null>(null)
  // 触摸双击判定：上次/上上次抬手的时间戳，320ms 内两次算双击。
  const tapLastTsRef = useRef(0)
  const tapPrevTsRef = useRef(0)
  const audioPrefTimerRef = useRef<number | null>(null)
  const controlsTimerRef = useRef<number | null>(null)
  const countdownTimerRef = useRef<number | null>(null)
  const castNoticeTimerRef = useRef<number | null>(null)
  const castUnsubRef = useRef<(() => void) | null>(null)
  const castMutedRef = useRef<boolean | null>(null)
  const castWasConnectedRef = useRef(false)
  const countdownActiveRef = useRef(false)
  const reactionReadyRef = useRef(true)
  const reactionCooldownTimerRef = useRef<number | null>(null)
  const reactionTimersRef = useRef<Map<string, number>>(new Map())
  const reactionLauncherRef = useRef<HTMLDivElement>(null)
  const menuAnchorRef = useRef<HTMLDivElement>(null)
  const lastPartnerReactionRef = useRef('')
  const partnerWaitTimerRef = useRef<number | null>(null)
  const partnerWaitRef = useRef(false)
  const partnerWaitAutoResumeRef = useRef(false)
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null)
  const actionsRef = useRef<PlayerActions>({
    toggle: () => undefined,
    seekBy: () => undefined,
    nudgeVolume: () => undefined,
    toggleMute: () => undefined,
    toggleFullscreen: () => undefined,
    react: () => undefined,
  })

  useEffect(() => {
    sourcesRef.current = sources
  }, [sources])

  // HLS 投屏要先有 Google Cast SDK。提前加载，避免用户点击后等待网络、
  // 把浏览器要求的用户手势时效耗掉。
  useEffect(() => {
    if (!state.url) return
    const source = resolveSource(sourcesRef.current, state)
    const isHls = source
      ? source.type === 'hls' || quickKind(source.url) === 'hls' || /\/api\/hls/i.test(source.url)
      : /\/api\/hls/i.test(state.url)
    if (!isHls) return
    void ensureGoogleCast()
      .then(() => setCastSupported(true))
      .catch(() => undefined)
  }, [state.url, state.filmId, state.sourceId])

  useEffect(() => {
    return () => {
      castUnsubRef.current?.()
      castUnsubRef.current = null
    }
  }, [])

  useEffect(() => {
    onEventRef.current = onEvent
    onLocalTimeRef.current = onLocalTime
    onHealthRef.current = onHealth
    onDiagnosticRef.current = onDiagnostic
    onLocalSourceChangeRef.current = onLocalSourceChange
    onPresenceRef.current = onPresence
    onReactionRef.current = onReaction
  }, [onEvent, onLocalTime, onHealth, onDiagnostic, onLocalSourceChange, onPresence, onReaction])

  // 位置心跳：每 ~1 秒把真实 currentTime 广播出去，TA 的进度点才能跟上。
  // 只上实时通道（不写库），所以频率压到 1.1s；暂停/拖动/起播时强制立刻发一帧。
  const presenceAtRef = useRef(0)
  const reportPosition = (force = false) => {
    const video = videoRef.current
    if (!video) return
    const now = Date.now()
    if (!force && now - presenceAtRef.current < 1100) return
    const total = video.duration
    if (!Number.isFinite(total) || total <= 0) return
    presenceAtRef.current = now
    // 只带位置三件套：filmId / sourceId 变化另有事件负责，避免心跳被当成“换片”而写库。
    onPresenceRef.current?.({
      time: Math.round(video.currentTime * 10) / 10,
      duration: Math.round(total * 10) / 10,
      playing: !video.paused,
    })
  }

  // 1 秒一次的本地时钟：只用来判断 TA 的位置是否失效（渲染期不碰 Date.now）。
  const [nowTs, setNowTs] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => setNowTs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  // 音量 / 静音是纯本机偏好：存 IndexedDB 的 settings 表，刷新、换片后保持。
  useEffect(() => {
    let cancelled = false
    void getSetting<AudioPref>(AUDIO_PREF_KEY)
      .then(pref => {
        if (cancelled || !pref) return
        const rawVolume = Number(pref.volume)
        const nextVolume = Number.isFinite(rawVolume) ? clamp(rawVolume, 0, 1) : 1
        const nextMuted = Boolean(pref.muted)
        const video = videoRef.current
        if (video) {
          video.volume = nextVolume
          video.muted = nextMuted
        }
        setVolume(nextVolume)
        setMuted(nextMuted)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      if (audioPrefTimerRef.current !== null) window.clearTimeout(audioPrefTimerRef.current)
    }
  }, [])

  // 键盘快捷键：只在房间页、且焦点不在输入控件里时生效。
  useEffect(() => {
    if (!state.url) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target) {
        const tag = target.tagName
        if (tag === 'INPUT') {
          // 进度条是 input[type=range]：点过它之后焦点就在上面。原生方向键会改 value，
          // 又被受控值立刻重置——用户看到的就是「按一下弹回去」。这里放行给下面的统一处理。
          if ((target as HTMLInputElement).type !== 'range') return
        } else if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
          return
        }
        // 空格 / 回车交给已聚焦的按钮自己处理，避免触发两次。
        if (tag === 'BUTTON' && (event.key === ' ' || event.key === 'Enter')) return
      }
      if (!videoRef.current) return
      const actions = actionsRef.current
      switch (event.key) {
        case ' ':
        case 'k':
        case 'K':
          event.preventDefault()
          actions.toggle()
          break
        case 'ArrowLeft':
          event.preventDefault()
          actions.seekBy(-SEEK_STEP_SECONDS)
          break
        case 'ArrowRight':
          event.preventDefault()
          actions.seekBy(SEEK_STEP_SECONDS)
          break
        case 'ArrowUp':
          event.preventDefault()
          actions.nudgeVolume(0.1)
          break
        case 'ArrowDown':
          event.preventDefault()
          actions.nudgeVolume(-0.1)
          break
        case 'm':
        case 'M':
          event.preventDefault()
          actions.toggleMute()
          break
        case 'f':
        case 'F':
          event.preventDefault()
          actions.toggleFullscreen()
          break
        case '1':
          event.preventDefault()
          actions.react('laugh')
          break
        case '2':
          event.preventDefault()
          actions.react('scared')
          break
        case '3':
          event.preventDefault()
          actions.react('heart')
          break
        default:
          break
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [state.url])

  const isApplying = () => Date.now() < applyingUntilRef.current

  const clearRetry = () => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
  }

  const destroyHls = () => {
    hlsRef.current?.destroy()
    hlsRef.current = null
  }

  const reportHealth = (source: FilmSource, ok: boolean, detail?: Omit<SourceHealth, 'sourceId' | 'ok'>) => {
    const key = `${source.id}:${loadTokenRef.current}:${ok ? 'ok' : 'failed'}`
    if (reportedHealthRef.current === key) return
    reportedHealthRef.current = key
    onHealthRef.current?.({ sourceId: source.id, ok, ...detail })
  }

  const pushDiagnostic = (source: FilmSource, diagnostic: Diagnostic) => {
    setDiagnostics(previous => [...previous.slice(-4), diagnostic])
    setStage(diagnostic.stage)
    setLoadError(diagnostic.reason)
    // 带上出错瞬间的播放位置：同样是 fragment 403，"起播 3 秒挂"和"看到 40 分钟挂"是两回事。
    const video = videoRef.current
    onDiagnosticRef.current?.({
      ...diagnostic,
      sourceId: source.id,
      position: video && Number.isFinite(video.currentTime) ? Math.round(video.currentTime) : undefined,
      duration: video && Number.isFinite(video.duration) ? Math.round(video.duration) : undefined,
    })
  }

  const failover = (source: FilmSource, diagnostic: Diagnostic) => {
    if (failureDoneRef.current) return
    failureDoneRef.current = true
    clearRetry()
    reportHealth(source, false, {
      stage: diagnostic.stage,
      reason: diagnostic.reason,
      httpStatus: diagnostic.httpStatus,
    })

    const video = videoRef.current
    const list = sourcesRef.current
    const index = Math.max(0, list.findIndex(item => item.id === source.id))
    const next = list[index + 1]
    const resumeTime = pendingTimeRef.current ?? (video?.currentTime ?? state.time)
    const shouldPlay = pendingPlayRef.current || Boolean(video && !video.paused)

    if (next) {
      setFailoverNotice(`「${source.name}」没加载成功，已切到备用源「${next.name}」`)
      if (failoverNoticeTimerRef.current !== null) window.clearTimeout(failoverNoticeTimerRef.current)
      failoverNoticeTimerRef.current = window.setTimeout(() => setFailoverNotice(''), 5000)
      pendingTimeRef.current = Math.max(0, resumeTime)
      pendingSetAtRef.current = Date.now()
      pendingPlayRef.current = shouldPlay
      failureDoneRef.current = false
      void loadSourceRef.current(next, { resumeTime, play: shouldPlay, override: true })
      return
    }

    setNeedsGesture(false)
    setPlaying(false)
    setBuffering(false)
    setLoadError(`${diagnostic.reason} 所有 ${Math.max(list.length, 1)} 个片源都没有加载成功。`)
    setStage('全部片源失败')
    onPresenceRef.current?.({
      ready: false,
      buffering: false,
      filmId: state.filmId,
      sourceId: source.id,
    })
  }

  const scheduleRetry = (source: FilmSource, diagnostic: Diagnostic) => {
    if (retryTimerRef.current !== null || failureDoneRef.current) return
    if (retryCountRef.current >= 3) {
      failover(source, diagnostic)
      return
    }
    retryCountRef.current += 1
    const delay = [500, 1000, 2000][retryCountRef.current - 1] ?? 2000
    const video = videoRef.current
    const resumeTime = pendingTimeRef.current ?? (video?.currentTime ?? state.time)
    const play = pendingPlayRef.current || Boolean(video && !video.paused)
    setStage(`重试 ${retryCountRef.current}/3 · ${diagnostic.stage}`)
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null
      failureDoneRef.current = false
      void loadSourceRef.current(source, { resumeTime, play, isRetry: true })
    }, delay)
  }

  const proxyTriedRef = useRef<Set<string>>(new Set())

  // 直连被源站拒（403/404）时，改走站内代理重试一次；代理也失败才进入正常重试/故障转移。
  const retryViaProxy = (source: FilmSource): boolean => {
    const proxyUrl = source.proxyUrl
    if (!proxyUrl || proxyUrl === source.url) return false
    const key = `${source.id}:${source.url}`
    if (proxyTriedRef.current.has(key)) return false
    proxyTriedRef.current.add(key)
    const video = videoRef.current
    const resumeTime = pendingTimeRef.current ?? (video?.currentTime ?? state.time)
    const shouldPlay = pendingPlayRef.current || Boolean(video && !video.paused)
    setStage('直连被源站拒绝 · 改走站内代理')
    pendingTimeRef.current = Math.max(0, resumeTime)
    pendingSetAtRef.current = Date.now()
    pendingPlayRef.current = shouldPlay
    void loadSourceRef.current({ ...source, url: proxyUrl }, { resumeTime, play: shouldPlay, isRetry: true })
    return true
  }

  const handleHlsError = (source: FilmSource, data: HlsErrorData) => {
    if (!data.fatal) return
    const diagnostic = describeHlsError(data)
    pushDiagnostic(source, diagnostic)

    if (diagnostic.mediaError) {
      const hls = hlsRef.current
      if (hls) {
        try {
          hls.recoverMediaError()
        } catch {
          failover(source, diagnostic)
        }
        return
      }
    }

    if (retryViaProxy(source)) return

    if (diagnostic.retryable) scheduleRetry(source, diagnostic)
    else failover(source, diagnostic)
  }

  const loadSource = async (source: FilmSource, options: LoadOptions = {}) => {
    const video = videoRef.current
    if (!video) return
    clearRetry()
    destroyHls()
    failureDoneRef.current = false
    reportedHealthRef.current = ''
    const token = ++loadTokenRef.current
    const key = `${source.id}:${source.url}`
    loadedKeyRef.current = key
    currentSourceRef.current = source
    sourceIndexRef.current = Math.max(0, sourcesRef.current.findIndex(item => item.id === source.id))
    if (options.override) overrideSourceRef.current = source
    onLocalSourceChangeRef.current?.(source.id)
    if (options.resumeTime !== undefined) {
      pendingTimeRef.current = Math.max(0, options.resumeTime)
      pendingSetAtRef.current = Date.now()
    }
    if (options.play !== undefined) pendingPlayRef.current = options.play
    if (!options.isRetry) retryCountRef.current = 0
    setNeedsGesture(false)
    setLoadError('')
    setStage('检测片源')
    setDiagnostics([])
    setQualityLevels([])
    setQualityLevel(-1)
    setBuffering(false)
    setStallTip(false)
    setPlaying(false)
    setDuration(0)
    if (pendingTimeRef.current !== null) setCurrentTime(pendingTimeRef.current)

    const kind = source.type === 'auto' ? quickKind(source.url) ?? (await detectKind(source.url)) : source.type
    if (token !== loadTokenRef.current) return

    let HlsClass: typeof import('hls.js/light').default | null = null
    if (kind === 'hls') {
      setStage('加载 HLS 播放模块')
      try {
        HlsClass = (await import('hls.js/light')).default
      } catch {
        if (token !== loadTokenRef.current) return
        setStage('HLS 模块加载失败 · 按原生视频尝试')
      }
      if (token !== loadTokenRef.current) return
    }

    if (kind === 'hls' && HlsClass?.isSupported()) {
      setStage('加载 Manifest')
      const hls = new HlsClass({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 30,
        // 双人看片最怕「一条慢线把缓冲吃穿」：往前多存 6 个分片，单次抖动不穿透到画面。
        // 起播仍然只等 3 个分片，首帧时间不变。
        maxBufferLength: 60,
        maxMaxBufferLength: 120,
        capLevelToPlayerSize: true,
        startLevel: -1,
      })
      hlsRef.current = hls
      hls.on(HlsClass.Events.MANIFEST_LOADING, () => setStage('Manifest 加载中'))
      hls.on(HlsClass.Events.MANIFEST_LOADED, () => setStage('Manifest 已加载'))
      hls.on(HlsClass.Events.LEVEL_LOADING, () => setStage('Playlist 加载中'))
      hls.on(HlsClass.Events.LEVEL_LOADED, () => setStage('Playlist 已加载'))
      // FRAG 事件每个分片都会触发，播放中持续 setState 只会白烧渲染；加载态看 Manifest / Playlist 足够。
      hls.on(HlsClass.Events.MANIFEST_PARSED, () => {
        setQualityLevels(
          (hls.levels ?? []).map((level, index) => ({
            index,
            label: level.height ? `${level.height}p` : `${Math.round((level.bitrate || 0) / 1000)}k`,
          })),
        )
        setQualityLevel(hls.currentLevel ?? -1)
      })
      hls.on(HlsClass.Events.LEVEL_SWITCHED, (_event, data) => {
        setQualityLevel(data.level ?? -1)
      })
      hls.on(HlsClass.Events.ERROR, (_event, data) => {
        if (token !== loadTokenRef.current) return
        handleHlsError(source, data as HlsErrorData)
      })
      hls.loadSource(source.url)
      hls.attachMedia(video)
    } else {
      setStage(kind === 'unknown' ? '类型未识别 · 按原生视频尝试' : '加载视频')
      video.src = source.url
      video.load()
    }
  }
  loadSourceRef.current = loadSource

  // 只要本机在放，就每 4 秒发一次进度心跳。
  // 早先只有「上一次状态的发起方」才许发心跳：发起方一旦被切后台停住，两边就都没人报了，
  // 画面会永远停在原地。现在两端都可能报，靠「落后太多就不报」避免两边互相拽。
  useEffect(() => {
    if (!state.url || state.paused || !selfPeerId) return
    const timer = window.setInterval(() => {
      const video = videoRef.current
      if (!video || video.paused || !Number.isFinite(video.duration)) return
      // 自己落后超过 3 秒说明正在追帧，先别拿自己的位置去纠正对方（弱网端来回拉扯的根源）。
      const live = liveStateRef.current
      const age = Math.max(0, Date.now() - Number(live.ts || Date.now())) / 1000
      const expected = Number(live.time || 0) + age * (Number(live.playbackRate) || 1)
      if (Math.abs(video.currentTime - expected) > 3) return
      onEventRef.current('tick', video.currentTime, false)
    }, 4000)
    return () => window.clearInterval(timer)
  }, [state.url, state.paused, selfPeerId])

  const emit = (event: SyncEvent, time: number, paused: boolean, force = false, playbackRate?: number) => {
    // force=true 用于用户显式操作（播放/暂停/拖进度/切源/倍速）：
    // 即使用户在远端事件应用后的保护窗口内操作，也必须广播出去。
    if (!force && isApplying()) return
    onEvent(event, time, paused, playbackRate)
  }

  // 3-2-1 已砍：暂停后继续、首次起播、缓冲恢复都直接播。
  // 双方都在同一帧，没有需要“藏”的启动延迟；多等 3 秒只会让暂停恢复变钝。
  const resumeNow = () => {
    const video = videoRef.current
    if (!video) return
    pendingPlayRef.current = false
    userPausedRef.current = false
    void video
      .play()
      .then(() => {
        if (video.paused) return
        emit('play', video.currentTime, false, true)
      })
      .catch(() => setNeedsGesture(true))
  }

  const revealControls = () => {
    setControlsVisible(true)
    if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current)
    if (playing && !buffering && !reactionOpen && !menu) {
      controlsTimerRef.current = window.setTimeout(() => setControlsVisible(false), CONTROLS_HIDE_MS)
    }
  }

  const showCastNotice = (text: string) => {
    setCastNotice(text)
    if (castNoticeTimerRef.current !== null) window.clearTimeout(castNoticeTimerRef.current)
    castNoticeTimerRef.current = window.setTimeout(() => {
      castNoticeTimerRef.current = null
      setCastNotice('')
    }, 4500)
  }

  const muteForCast = () => {
    const video = videoRef.current
    if (!video) return
    if (castMutedRef.current === null) castMutedRef.current = video.muted
    video.muted = true
    setMuted(true)
  }

  const restoreCastAudio = () => {
    if (castMutedRef.current === null) return
    const video = videoRef.current
    const original = castMutedRef.current
    castMutedRef.current = null
    if (video) video.muted = original
    setMuted(original)
  }

  // 投屏走浏览器原生 RemotePlayback（Chrome Cast / Safari AirPlay），不接第三方 SDK。
  // 只改变媒体输出端，房间同步状态仍由本机播放器命令驱动；没有设备时按钮会给出可恢复提示。
  useEffect(() => {
    const video = videoRef.current as CastVideo | null
    if (!video) return
    video.setAttribute('x-webkit-airplay', 'allow')

    const remote = video.remote
    if (remote && typeof remote.prompt === 'function') {
      setCastSupported(true)
      const sync = () => {
        setCastState(
          remote.state === 'connected' ? 'connected' : remote.state === 'connecting' ? 'connecting' : 'idle',
        )
      }
      const onConnect = () => {
        sync()
        showCastNotice('已投到电视')
      }
      const onDisconnect = () => {
        sync()
        showCastNotice('投屏已断开')
      }
      remote.addEventListener('connecting', sync)
      remote.addEventListener('connect', onConnect)
      remote.addEventListener('disconnect', onDisconnect)
      sync()
      return () => {
        remote.removeEventListener('connecting', sync)
        remote.removeEventListener('connect', onConnect)
        remote.removeEventListener('disconnect', onDisconnect)
      }
    }

    if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
      setCastSupported(true)
      const sync = () => {
        setCastState(video.webkitCurrentPlaybackTargetIsWireless ? 'connected' : 'idle')
      }
      const onState = () => {
        sync()
        showCastNotice(video.webkitCurrentPlaybackTargetIsWireless ? '已投到电视' : '投屏已断开')
      }
      video.addEventListener('webkitplaybacktargetstatechanged', onState)
      sync()
      return () => video.removeEventListener('webkitplaybacktargetstatechanged', onState)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const clearCountdown = () => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current)
      countdownTimerRef.current = null
    }
    countdownActiveRef.current = false
    setCountdown(null)
  }

  const startCountdown = (seconds: number, autoResume: boolean) => {
    clearCountdown()
    let left = seconds
    setCountdown(left)
    countdownTimerRef.current = window.setInterval(() => {
      left -= 1
      if (left > 0) {
        setCountdown(left)
        return
      }
      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current)
        countdownTimerRef.current = null
      }
      countdownActiveRef.current = false
      setCountdown(null)
      if (!autoResume) return
      const video = videoRef.current
      if (!video) return
      pendingPlayRef.current = true
      void video
        .play()
        .then(() => emit('play', video.currentTime, false, true))
        .catch(() => setNeedsGesture(true))
    }, 1000)
  }

  const pushFloatingReaction = (item: FloatingReaction) => {
    setFloatingReactions(previous => [...previous.slice(-2), item])
    const previousTimer = reactionTimersRef.current.get(item.id)
    if (previousTimer !== undefined) window.clearTimeout(previousTimer)
    const timer = window.setTimeout(() => {
      reactionTimersRef.current.delete(item.id)
      setFloatingReactions(previous => previous.filter(reaction => reaction.id !== item.id))
    }, 2100)
    reactionTimersRef.current.set(item.id, timer)
  }

  const toggleReactionOpen = () => {
    const next = !reactionOpen
    setReactionOpen(next)
    setControlsVisible(true)
    if (controlsTimerRef.current !== null) {
      window.clearTimeout(controlsTimerRef.current)
      controlsTimerRef.current = null
    }
  }

  const sendReaction = (kind: ReactionKind) => {
    if (!reactionReadyRef.current) return
    const option = REACTIONS.find(item => item.kind === kind)
    if (!option) return
    const payload: ReactionPayload = {
      id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `r-${Date.now().toString(36)}`,
      kind,
      emoji: option.emoji,
      at: Date.now(),
    }
    reactionReadyRef.current = false
    setReactionReady(false)
    if (reactionCooldownTimerRef.current !== null) window.clearTimeout(reactionCooldownTimerRef.current)
    reactionCooldownTimerRef.current = window.setTimeout(() => {
      reactionReadyRef.current = true
      setReactionReady(true)
    }, REACTION_COOLDOWN_MS)
    onReactionRef.current?.(payload)
    pushFloatingReaction({ ...payload, label: option.label, side: 'self' })
    setReactionOpen(false)
    if (typeof navigator.vibrate === 'function') navigator.vibrate(10)
  }

  useEffect(() => {
    if (!reactionOpen) return
    const closeOnOutside = (event: PointerEvent) => {
      const launcher = reactionLauncherRef.current
      if (launcher && event.target instanceof Node && launcher.contains(event.target)) return
      setReactionOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setReactionOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutside, true)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside, true)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [reactionOpen])

  // 倍速 / 清晰度菜单：点画面别处或按 Esc 就收起，不留在画面上。
  useEffect(() => {
    if (!menu) return
    const closeOnOutside = (event: PointerEvent) => {
      const anchor = menuAnchorRef.current
      if (anchor && event.target instanceof Node && anchor.contains(event.target)) return
      setMenu(null)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setMenu(null)
    }
    document.addEventListener('pointerdown', closeOnOutside, true)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside, true)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [menu])

  useEffect(() => {
    if (!partnerReaction || partnerReaction.id === lastPartnerReactionRef.current) return
    lastPartnerReactionRef.current = partnerReaction.id
    pushFloatingReaction({
      ...partnerReaction,
      label: reactionLabel(partnerReaction.kind),
      side: 'partner',
    })
    // 对端表情只在本机渲染，不写 D1、不计数、不补发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partnerReaction])

  // 暂停礼仪：谁按的暂停、停在哪一帧，都直接显示；继续直接播，不再倒数。
  useEffect(() => {
    if (!state.url) {
      setPauseNotice(null)
      return
    }
    if (state.event === 'pause' && state.paused) {
      clearCountdown()
      setPauseNotice({
        remote: Boolean(state.by && selfPeerId && state.by !== selfPeerId),
        time: state.time,
      })
      return
    }
    if (state.event === 'countdown') {
      setPauseNotice(null)
      return
    }
    if (state.event === 'play' || state.event === 'load' || state.event === 'sourceChange' || !state.paused) {
      setPauseNotice(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.event, state.paused, state.time, state.by, state.seq, state.url, selfPeerId])

  // 控制条只在播放时自动隐藏；用户一动鼠标 / 触摸 / 聚焦就重新出现。
  useEffect(() => {
    if (controlsTimerRef.current !== null) {
      window.clearTimeout(controlsTimerRef.current)
      controlsTimerRef.current = null
    }
    if (playing && !buffering && !reactionOpen && !menu) {
      setControlsVisible(true)
      controlsTimerRef.current = window.setTimeout(() => setControlsVisible(false), CONTROLS_HIDE_MS)
    } else {
      setControlsVisible(true)
    }
    return () => {
      if (controlsTimerRef.current !== null) {
        window.clearTimeout(controlsTimerRef.current)
        controlsTimerRef.current = null
      }
    }
  }, [playing, buffering, state.url, reactionOpen, menu])

  const requestWakeLock = async () => {
    const wakeLock = (navigator as WakeLockNavigator).wakeLock
    if (!wakeLock || document.visibilityState !== 'visible' || wakeLockRef.current) return
    try {
      wakeLockRef.current = await wakeLock.request('screen')
    } catch {
      wakeLockRef.current = null
    }
  }

  const releaseWakeLock = async () => {
    const current = wakeLockRef.current
    wakeLockRef.current = null
    if (!current) return
    try {
      await current.release()
    } catch {
      /* 浏览器可能已自动释放 */
    }
  }

  useEffect(() => {
    if (playing && state.url) void requestWakeLock()
    else void releaseWakeLock()
    const onVisibilityChange = () => {
      const probe = videoRef.current
      ;(window as unknown as { __bgDbg?: unknown }).__bgDbg = {
        vis: document.visibilityState,
        vp: probe?.paused,
        rs: probe?.readyState,
        dur: probe?.duration,
        up: userPausedRef.current,
        lp: liveStateRef.current.paused,
        url: !!liveStateRef.current.url,
      }
      if (document.visibilityState === 'visible') {
        if (playing && state.url) void requestWakeLock()
        // 切回前台：浏览器在后台把视频停了，对方还在往前走。
        // 不补这一下，画面会永远停在进后台那一秒 —— tick 只在「本机在播」时才校正进度。
        const video = videoRef.current
        const live = liveStateRef.current
        if (
          video &&
          live.url &&
          !live.paused &&
          !userPausedRef.current &&
          video.paused &&
          video.readyState >= 1 &&
          Number.isFinite(video.duration)
        ) {
          const rate = Number(live.playbackRate) || 1
          const age = Math.max(0, Date.now() - Number(live.ts || Date.now())) / 1000
          const drift = Math.min(Math.max(0, live.time + age * rate), video.duration)
          if (Math.abs(video.currentTime - drift) > 0.6) {
            video.currentTime = drift
            setCurrentTime(drift)
          }
          // 刚 seek 完先压住对端在途的旧 tick，免得被拽回后台前的位置。
          localIntentUntilRef.current = Date.now() + 800
          void video.play().catch(() => setNeedsGesture(true))
        }
        return
      }
      void releaseWakeLock()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      void releaseWakeLock()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, state.url])

  // 对端连续缓冲超过 2 秒：先把本机停在同一帧，等 TA 好了直接恢复。
  useEffect(() => {
    const video = videoRef.current
    if (!video || !state.url) return
    if (partnerBuffering) {
      if (partnerWaitTimerRef.current !== null) return
      partnerWaitTimerRef.current = window.setTimeout(() => {
        partnerWaitTimerRef.current = null
        const current = videoRef.current
        if (!current || current.paused) return
        partnerWaitRef.current = true
        partnerWaitAutoResumeRef.current = true
        pendingPlayRef.current = false
        setPartnerWait(true)
        current.pause()
        emit('pause', current.currentTime, true, true)
      }, BUFFER_WAIT_MS)
      return
    }

    if (partnerWaitTimerRef.current !== null) {
      window.clearTimeout(partnerWaitTimerRef.current)
      partnerWaitTimerRef.current = null
    }
    if (!partnerWaitRef.current) return
    partnerWaitRef.current = false
    setPartnerWait(false)
    const shouldResume = partnerWaitAutoResumeRef.current
    partnerWaitAutoResumeRef.current = false
    if (shouldResume) resumeNow()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partnerBuffering, state.url])
  useEffect(() => {
    const video = videoRef.current
    if (!video || !state.url) {
      loadedKeyRef.current = ''
      currentSourceRef.current = null
      overrideSourceRef.current = null
      lastRoomSourceKeyRef.current = ''
      return
    }

    const roomKey = `${state.filmId}|${state.sourceId}|${state.url}`
    const explicitSourceEvent = state.event === 'load' || state.event === 'sourceChange'
    const roomSourceChanged = roomKey !== lastRoomSourceKeyRef.current

    // 对方或本机只发 play/pause/seek/tick/playbackRate 时，不重新加载片源。
    if (!explicitSourceEvent && !roomSourceChanged) return

    lastRoomSourceKeyRef.current = roomKey
    overrideSourceRef.current = null

    const source = resolveSource(sourcesRef.current, state)
    if (!source) return
    const key = `${source.id}:${source.url}`

    // 显式重新加载同一片源：只应用共享时间/播放意图，不销毁 HLS。
    if (loadedKeyRef.current === key) {
      lastSeqRef.current = state.seq
      lastRemoteActorRef.current = state.by
      applyingUntilRef.current = Date.now() + 1600
      const resumeTime = Math.max(0, state.time)
      pendingTimeRef.current = resumeTime
      pendingSetAtRef.current = Date.now()
      pendingPlayRef.current = !state.paused
      setNeedsGesture(false)
      setCurrentTime(resumeTime)
      if (Number.isFinite(video.duration)) {
        video.currentTime = resumeTime
        if (state.paused) video.pause()
        else void video.play().catch(() => setNeedsGesture(true))
      }
      return
    }

    loadedKeyRef.current = key
    currentSourceRef.current = source
    lastSeqRef.current = state.seq
    lastRemoteActorRef.current = state.by
    destroyHls()
    clearRetry()
    applyingUntilRef.current = Date.now() + 1600
    const resumeTime = Math.max(0, state.time)
    pendingTimeRef.current = resumeTime
    pendingSetAtRef.current = Date.now()
    pendingPlayRef.current = !state.paused
    setNeedsGesture(false)
    setCurrentTime(resumeTime)
    setDuration(0)
    setPlaying(false)
    void loadSource(source, { resumeTime, play: !state.paused })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.url, state.sourceId, state.filmId, state.event, state.seq])

  // 应用远端事件。只处理非本人写入、且序号更新的状态
  useEffect(() => {
    const video = videoRef.current
    if (!video || !state.url || state.event === 'idle') return
    if (state.by && selfPeerId && state.by === selfPeerId) return
    // seq 只在同一个 actor 内单调；不同 actor 的 seq 会撞号，不能跨 actor 直接丢弃。
    // 跨 actor 的先后已经由 useRoom 的 (clock, actor) 全序裁决。
    if (state.by === lastRemoteActorRef.current && state.seq <= lastSeqRef.current) return
    lastRemoteActorRef.current = state.by
    lastSeqRef.current = state.seq

    applyingUntilRef.current = Date.now() + 1600
    const target = Math.max(0, state.time)

    if (state.event === 'countdown') {
      setPauseNotice(null)
      setPartnerWait(false)
      partnerWaitRef.current = false
      partnerWaitAutoResumeRef.current = false
      startCountdown(3, false)
      return
    }

    if (countdownTimerRef.current !== null) clearCountdown()

    if (state.event === 'load' || state.event === 'sourceChange') {
      pendingTimeRef.current = state.event === 'load' ? 0 : state.time
      pendingSetAtRef.current = Date.now()
      pendingPlayRef.current = !state.paused
      video.pause()
      if (Number.isFinite(video.duration)) video.currentTime = state.event === 'load' ? 0 : state.time
      setCurrentTime(state.event === 'load' ? 0 : state.time)
      return
    }

    if (state.event === 'playbackRate') {
      const nextRate = Number(state.playbackRate) || 1
      video.playbackRate = nextRate
      return
    }

    // 直播流（duration = Infinity）没有可拖动的进度，只同步播放 / 暂停
    if (!Number.isFinite(video.duration)) {
      if (state.paused) video.pause()
      else void video.play().catch(() => setNeedsGesture(true))
      return
    }

    if (video.readyState < 1) {
      pendingTimeRef.current = target
      pendingSetAtRef.current = Date.now()
      pendingPlayRef.current = !state.paused
      return
    }

    if (state.event === 'tick') {
      // 本机刚主动操作过，别被对端在途的旧心跳拽回去；缓冲期结束后以对端时钟为准。
      if (Date.now() < localIntentUntilRef.current) return
      if (!video.paused) {
        if (Math.abs(video.currentTime - target) > 0.6) {
          video.currentTime = target
          setCurrentTime(target)
        }
        return
      }
      // 本机被动暂停（切后台 / 来电 / 系统中断），对端还在放：直接追上去接着放。
      // 三条护栏：用户自己按的暂停不抢；页面还在后台不抢（否则会在微信里自己响）；对端也停了不抢。
      if (
        !state.paused &&
        !userPausedRef.current &&
        document.visibilityState === 'visible' &&
        Math.abs(video.currentTime - target) > 1.5
      ) {
        video.currentTime = target
        setCurrentTime(target)
        localIntentUntilRef.current = Date.now() + 800
        void video.play().catch(() => setNeedsGesture(true))
      }
      return
    }

    if (state.event === 'pause') {
      video.pause()
      if (Math.abs(video.currentTime - state.time) > 0.4) video.currentTime = state.time
      setCurrentTime(state.time)
      return
    }

    if (Math.abs(video.currentTime - target) > 0.4) {
      video.currentTime = target
      setCurrentTime(target)
    }

    if (!state.paused) {
      // 对端显式起播的优先级高于本机暂停意图：两人影院里对方按了播放，就该跟着走。
      userPausedRef.current = false
      void video.play().catch(() => setNeedsGesture(true))
    } else {
      video.pause()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.seq, state.event, state.url, state.by, selfPeerId])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const rate = Number(state.playbackRate) || 1
    if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate
  }, [state.playbackRate, state.url])

  useEffect(() => {
    return () => {
      destroyHls()
      clearRetry()
      if (stallTimerRef.current !== null) window.clearTimeout(stallTimerRef.current)
      if (failoverNoticeTimerRef.current !== null) window.clearTimeout(failoverNoticeTimerRef.current)
    }
  }, [])

  const handleLoadedMetadata = () => {
    const video = videoRef.current
    if (!video) return
    setLoadError('')
    setStage('可以播放')
    setDuration(video.duration || 0)
    // 容器按素材真实比例收边：宽银幕片就不会在画面和控制条之间留一条黑带。
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      setVideoAspect(video.videoWidth / video.videoHeight)
    }
    const rate = Number(state.playbackRate) || 1
    video.playbackRate = rate
    const source = currentSourceRef.current

    if (source) reportHealth(source, true, { stage: 'ready' })
    onPresenceRef.current?.({
      ready: true,
      buffering: false,
      filmId: state.filmId,
      sourceId: source?.id,
    })

    // 直播流：没有固定进度可恢复，直接按播放意图起播
    if (!Number.isFinite(video.duration)) {
      pendingTimeRef.current = null
      if (pendingPlayRef.current) {
        pendingPlayRef.current = false
        setCenterPending(false)
        // 走 resumeNow：起播要把 play 事件广播出去，否则对方以为这边还在暂停。
        resumeNow()
      }
      return
    }

    const pending = pendingTimeRef.current
    if (pending !== null) {
      const elapsed = pendingPlayRef.current ? (Date.now() - pendingSetAtRef.current) / 1000 : 0
      const target = pending + Math.max(0, elapsed)
      const max = Number.isFinite(video.duration) ? video.duration : target
      video.currentTime = Math.min(Math.max(0, target), max)
      pendingTimeRef.current = null
      setCurrentTime(video.currentTime)
    }

    if (pendingPlayRef.current) {
      pendingPlayRef.current = false
      setCenterPending(false)
      // 首帧前点下的播放意图：到首帧就播，并且必须广播 play，两端状态才一致。
      resumeNow()
    }
  }

  const handleNativeError = () => {
    const video = videoRef.current
    if (!video) return
    const source = currentSourceRef.current
    if (!source) return
    const diagnostic = nativeError(video.error?.code)
    pushDiagnostic(source, diagnostic)
    if (video.error?.code === 2) scheduleRetry(source, diagnostic)
    else failover(source, diagnostic)
  }

  const retryCurrent = () => {
    const source = currentSourceRef.current
    const video = videoRef.current
    if (!source || !video) return
    failureDoneRef.current = false
    retryCountRef.current = 0
    setLoadError('')
    void loadSource(source, {
      resumeTime: video.currentTime,
      play: !video.paused,
      override: overrideSourceRef.current?.id === source.id,
    })
  }

  const toggle = () => {
    const video = videoRef.current
    if (!video) return
    // 单人等待提示只是提示，不能当墙：点播放键就等于「我先试一下」。
    if (soloWaiting && !soloDismissed) setSoloDismissedFor(state.url)
    if (countdownActiveRef.current) {
      clearCountdown()
      pendingPlayRef.current = false
      setCenterPending(false)
      userPausedRef.current = true
      emit('pause', video.currentTime, true, true)
      return
    }
    if (partnerWaitRef.current && partnerBuffering) return
    if (video.paused) {
      resumeNow()
    } else {
      pendingPlayRef.current = false
      setCenterPending(false)
      clearCountdown()
      userPausedRef.current = true
      video.pause()
      emit('pause', video.currentTime, true, true)
    }
  }

  const seekFromPointer = (event: React.PointerEvent<HTMLInputElement>) => {
    const video = videoRef.current
    if (!video) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const raw = clamp((event.clientX - rect.left - 6.5) / (rect.width - 13), 0, 1)
    const safeDuration = Number.isFinite(video.duration) ? video.duration : duration
    if (!Number.isFinite(safeDuration) || safeDuration <= 0) return
    const value = raw * safeDuration
    setScrubbing(value)
    // 受控 range 的 value 取自 currentTime，不把 state 一起推过去，
    // 松手瞬间会回跳到旧值并触发 change，把刚 seek 好的进度又写回去。
    setCurrentTime(value)
    lastTimeUiRef.current = value
    // 拖动全程占住本地意图窗口，否则对端每秒一次的 tick 会把进度拽回去，
    // 松手时广播出去的还是被拽回来的旧位置（「进度对不齐」就是这么来的）。
    localIntentUntilRef.current = Date.now() + 2000
    video.currentTime = value
  }

  const commitSeek = () => {
    const video = videoRef.current
    if (!video) return
    // 先把 UI 时间对齐到真实播放位置，再放开 scrubbing，
    // 否则受控 range 会用旧的 currentTime 回填并触发一次 change，把 seek 覆盖掉。
    const committed = video.currentTime
    lastTimeUiRef.current = committed
    setCurrentTime(committed)
    setScrubbing(null)
    setScrubTip(null)
    localIntentUntilRef.current = Date.now() + 1500
    onLocalTimeRef.current?.(committed, video.duration)
    emit('seek', committed, video.paused, true)
    reportPosition(true)
  }

  const handleTimeUpdate = () => {
    const video = videoRef.current
    if (!video) return
    if (scrubbing !== null) return
    if (Math.abs(video.currentTime - lastTimeUiRef.current) < 0.25) return
    lastTimeUiRef.current = video.currentTime
    onLocalTimeRef.current?.(video.currentTime, video.duration)
    setCurrentTime(video.currentTime)
    reportPosition()
  }

  const handleBufferedProgress = () => {
    const video = videoRef.current
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return
    const ranges = video.buffered
    if (!ranges.length) return
    // 取当前播放位置所在的那一段；没有命中就退化成最后一段的末尾。
    let end = 0
    for (let i = 0; i < ranges.length; i += 1) {
      if (ranges.start(i) <= video.currentTime + 0.5 && ranges.end(i) >= video.currentTime - 0.5) {
        end = ranges.end(i)
        break
      }
    }
    if (!end) end = ranges.end(ranges.length - 1)
    const next = Math.min(1, Math.max(0, end / video.duration))
    setBuffered(previous => (Math.abs(previous - next) < 0.002 ? previous : next))
  }

  const toggleMute = () => {
    const video = videoRef.current
    if (!video) return
    video.muted = !video.muted
    setMuted(video.muted)
    persistAudioPref()
  }

  // 片源迟迟没有首帧：先转圈，再判定这条线路不行。
  // 采集站的源经常要两三秒才吐 metadata，原来这段时间界面只有一块黑 + 0:00，
  // 用户会以为站坏了去乱点，反而把同步状态搞乱。
  useEffect(() => {
    if (!state.url) {
      setSourcePhase('ready')
      setSourcingSeconds(0)
      return
    }
    const video = videoRef.current
    if (!video) return
    if (video.readyState >= 1) {
      setSourcePhase('ready')
      setSourcingSeconds(0)
      return
    }
    setSourcePhase('ready')
    setSourcingSeconds(0)
    // 进房到首帧这段经常 8–12 秒，光转圈用户会以为死了。
    // 把“已经等了多久”直接写在界面上，比任何进度条都诚实。
    const startedAt = Date.now()
    const ticker = window.setInterval(() => {
      setSourcingSeconds(Math.round((Date.now() - startedAt) / 1000))
    }, 500)
    let shortTimer: number | undefined
    let longTimer: number | undefined
    let autoTimer: number | undefined
    const markReady = () => {
      window.clearTimeout(shortTimer)
      window.clearTimeout(longTimer)
      window.clearTimeout(autoTimer)
      setSourcePhase('ready')
      setSourcingSeconds(0)
    }
    shortTimer = window.setTimeout(() => {
      if (video.readyState < 1) setSourcePhase('loading')
    }, 1500)
    longTimer = window.setTimeout(() => {
      if (video.readyState < 1) setSourcePhase('stalled')
    }, 8000)
    // 12 秒还没首帧：与其让用户自己看出「这条线路死了」，不如自动换一次。
    // 只换一次——两条都慢的线路来回跳，比不动更难受。
    if (onSwapSourceRef.current && !autoSwappedRef.current) {
      autoTimer = window.setTimeout(() => {
        const swap = onSwapSourceRef.current
        if (video.readyState >= 1 || autoSwappedRef.current || !swap) return
        autoSwappedRef.current = true
        setFailoverNotice('这条线路 12 秒没出首帧，已自动换到下一条')
        setSourcingSeconds(0)
        swap()
      }, 12_000)
    }
    video.addEventListener('loadedmetadata', markReady)
    video.addEventListener('canplay', markReady)
    return () => {
      window.clearTimeout(shortTimer)
      window.clearTimeout(longTimer)
      window.clearTimeout(autoTimer)
      window.clearInterval(ticker)
      video.removeEventListener('loadedmetadata', markReady)
      video.removeEventListener('canplay', markReady)
    }
  }, [state.url])

  // 竖屏全屏：画面尺寸不会变大，只有黑边变大。给 3 秒提示，别让用户以为全屏坏了。
  const flashRotateHint = () => {
    if (window.innerHeight <= window.innerWidth) return
    setRotateHint(true)
    window.clearTimeout(rotateHintTimerRef.current)
    rotateHintTimerRef.current = window.setTimeout(() => setRotateHint(false), 3400)
  }

  useEffect(() => {
    const handleFullscreenChange = () => {
      if (!document.fullscreenElement) {
        setRotateHint(false)
        return
      }
      flashRotateHint()
    }
    document.addEventListener('fullscreenchange', handleFullscreenChange)
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange)
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange)
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange)
      window.clearTimeout(rotateHintTimerRef.current)
    }
  }, [])

  const toggleFullscreen = () => {
    const shell = shellRef.current
    const video = videoRef.current as (HTMLVideoElement & {
      webkitEnterFullscreen?: () => void
    }) | null
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null
      webkitExitFullscreen?: () => void
    }

    if (document.fullscreenElement) {
      void document.exitFullscreen()
      return
    }
    if (doc.webkitFullscreenElement) {
      doc.webkitExitFullscreen?.()
      return
    }

    if (shell?.requestFullscreen) {
      void shell.requestFullscreen().catch(() => {
        // iOS Safari 不支持元素级全屏，只能退到 video 原生全屏，也不会触发 fullscreenchange。
        video?.webkitEnterFullscreen?.()
        flashRotateHint()
      })
      return
    }
    video?.webkitEnterFullscreen?.()
    flashRotateHint()
  }

  // 投屏：
  // - MP4 / Safari 原生 HLS 仍走浏览器 RemotePlayback / AirPlay；
  // - Chrome / Edge 的 hls.js 是 blob MSE，原生投屏拿不到，改走 Google Cast
  //   默认接收器，把原始 m3u8 地址交给电视自己拉流。
  const openCast = async () => {
    const video = videoRef.current as CastVideo | null
    if (!video) return
    if (state.url.startsWith('blob:') || state.url.startsWith('data:')) {
      showCastNotice('本地文件只在当前设备上，电视打不开；换成在线片源再投。')
      return
    }

    const currentSrc = video.currentSrc || video.src
    if (currentSrc.startsWith('blob:') || hlsRef.current) {
      if (castState === 'connecting') return
      setCastState('connecting')
      try {
        await ensureGoogleCast()
        castUnsubRef.current?.()
        castUnsubRef.current = watchCastState(next => {
          setCastState(next)
          if (next === 'connected') {
            castWasConnectedRef.current = true
            return
          }
          if (next === 'idle' && castWasConnectedRef.current) {
            castWasConnectedRef.current = false
            restoreCastAudio()
            showCastNotice('投屏已断开')
          }
        })
        const castUrl = new URL(state.url, window.location.href).href
        await castHls(castUrl, {
          title: currentSourceRef.current?.name ?? state.title,
          currentTime: video.currentTime,
          autoplay: !video.paused,
        })
        castWasConnectedRef.current = true
        setCastState('connected')
        muteForCast()
        showCastNotice('已投到电视 · 本机静音，电视负责出声')
      } catch (error) {
        castWasConnectedRef.current = false
        setCastState('idle')
        showCastNotice(castErrorMessage(error))
      }
      return
    }

    const remote = video.remote
    if (remote && typeof remote.prompt === 'function') {
      if (castState === 'connecting') return
      setCastState('connecting')
      void remote
        .prompt()
        .then(() => {
          if (remote.state === 'connected') {
            setCastState('connected')
            showCastNotice('已投到电视')
          } else if (remote.state !== 'connecting') {
            setCastState('idle')
          }
        })
        .catch(error => {
          setCastState(remote.state === 'connected' ? 'connected' : 'idle')
          const name = error instanceof DOMException ? error.name : ''
          showCastNotice(
            name === 'NotAllowedError'
              ? '投屏请求被浏览器拦住了，再点一次「投屏」；还不行就确认电视和这台设备在同一 Wi-Fi。'
              : '没有找到可投屏的电视。确认电视和这台设备在同一 Wi-Fi，且浏览器支持 Cast / AirPlay。',
          )
        })
      return
    }

    if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
      video.webkitShowPlaybackTargetPicker()
      return
    }

    showCastNotice('当前浏览器不支持原生投屏。试试 Chrome / Edge 或 iPhone 的 AirPlay。')
  }

  const togglePictureInPicture = () => {
    const video = videoRef.current
    if (!video || !document.pictureInPictureEnabled) return
    if (document.pictureInPictureElement) {
      void document.exitPictureInPicture().catch(() => undefined)
    } else {
      void video.requestPictureInPicture().catch(() => undefined)
    }
  }

  const changeRate = (rate: number) => {
    const video = videoRef.current
    if (!video) return
    video.playbackRate = rate
    emit('playbackRate', video.currentTime, video.paused, true, rate)
  }

  const changeQuality = (level: number) => {
    const hls = hlsRef.current
    if (!hls) return
    hls.currentLevel = level
    setQualityLevel(level)
  }

  // 音量拖动会高频触发，写库做 400ms 去抖。
  const persistAudioPref = () => {
    if (audioPrefTimerRef.current !== null) window.clearTimeout(audioPrefTimerRef.current)
    audioPrefTimerRef.current = window.setTimeout(() => {
      audioPrefTimerRef.current = null
      const video = videoRef.current
      if (!video) return
      const pref: AudioPref = { volume: video.volume, muted: video.muted }
      void saveSetting(AUDIO_PREF_KEY, pref).catch(() => undefined)
    }, 400)
  }

  const changeVolume = (value: number) => {
    const video = videoRef.current
    if (!video) return
    const next = clamp(value, 0, 1)
    video.volume = next
    if (next > 0 && video.muted) video.muted = false
    setVolume(next)
    setMuted(video.muted)
    persistAudioPref()
  }

  const nudgeVolume = (delta: number) => {
    const video = videoRef.current
    if (!video) return
    changeVolume(video.volume + delta)
  }

  // quiet=true 用于双击手势：动作要快，不把控制条唤出来挡画面。
  const seekBy = (delta: number, quiet = false) => {
    const video = videoRef.current
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return
    const next = clamp(video.currentTime + delta, 0, video.duration)
    localIntentUntilRef.current = Date.now() + 1500
    video.currentTime = next
    lastTimeUiRef.current = next
    setCurrentTime(next)
    onLocalTimeRef.current?.(next, video.duration)
    emit('seek', next, video.paused, true)
    reportPosition(true)
    // 键盘步进没有鼠标位移，控制条此时多半是隐藏的。唤回一次，
    // 让进度条和时间的跳变被看见，否则用户会以为按键没生效。
    if (!quiet) revealControls()
  }

  // ---- 画面手势：双击两侧 ±10 秒、双击中间全屏、长按 2 倍速 ----
  const endFastHold = () => {
    const video = videoRef.current
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
    const press = pressRef.current
    if (press?.hold && video) {
      video.playbackRate = holdPrevRateRef.current
      setFastHold(false)
    }
    pressRef.current = null
  }

  const pulseSeek = (dir: 'fwd' | 'back') => {
    seekBy(dir === 'fwd' ? SEEK_TAP_SECONDS : -SEEK_TAP_SECONDS, true)
    setSeekPulse({ dir, id: Date.now() })
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current)
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null
      setSeekPulse(null)
    }, 620)
  }

  const isChromeHit = (target: EventTarget | null, allowCenterPlay = false) => {
    const el = target as HTMLElement | null
    if (!el || typeof el.closest !== 'function') return true
    // 中央播放键在播放时就是个“遮挡物”：长按想加速却按在它身上按不动，所以单独放行。
    if (allowCenterPlay && el.closest('.player-center-play')) return false
    return Boolean(
      el.closest('.player-controls, .player-center-play, .player-sourcing, .player-error, .player-wait-veil, .reaction-layer, button, input, select, a'),
    )
  }

  // 双击分区：两侧 35% 各快退/快进 10 秒，中间 30% 播放/暂停。
  // 全屏不再挂在双击上（和中央播放键语义打架），走 F 键和控制条按钮。
  const handleSurfaceDouble = (clientX: number, rect: DOMRect) => {
    const ratio = (clientX - rect.left) / Math.max(rect.width, 1)
    // 双击中间不再暂停：想停只在画面中心那颗键上停。
    // 原来这里 toggle()，手指一抖就把两个人的片子按停，是最招人烦的误触。
    if (ratio < 0.35) pulseSeek('back')
    else if (ratio > 0.65) pulseSeek('fwd')
  }

  const handleSurfacePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    revealControls()
    // 每次按下都重置，避免上一轮长按留下的标记把后面正常的一次点击吃掉。
    holdFiredRef.current = false
    if (isChromeHit(event.target, true)) return
    pressRef.current = { x: event.clientX, y: event.clientY, id: event.pointerId, moved: false, hold: false }
    if (holdTimerRef.current !== null) window.clearTimeout(holdTimerRef.current)
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null
      const press = pressRef.current
      const video = videoRef.current
      if (!press || press.moved || !video || video.paused) return
      press.hold = true
      holdFiredRef.current = true
      holdPrevRateRef.current = video.playbackRate
      video.playbackRate = HOLD_RATE
      setFastHold(true)
    }, HOLD_DELAY_MS)
  }

  const handleSurfacePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    revealControls()
    const press = pressRef.current
    if (!press || press.hold) return
    if (Math.abs(event.clientX - press.x) > 12 || Math.abs(event.clientY - press.y) > 12) {
      press.moved = true
      if (holdTimerRef.current !== null) {
        window.clearTimeout(holdTimerRef.current)
        holdTimerRef.current = null
      }
    }
  }

  const handleSurfacePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const press = pressRef.current
    const wasHold = Boolean(press?.hold)
    const moved = Boolean(press?.moved)
    endFastHold()
    if (!press || wasHold || moved) return
    // 鼠标的双击交给原生 dblclick（更准），这里只处理触摸的双击。
    if (event.pointerType !== 'touch') return
    const now = performance.now()
    tapLastTsRef.current = now
    if (now - tapPrevTsRef.current < 320) {
      tapPrevTsRef.current = 0
      const rect = event.currentTarget.getBoundingClientRect()
      handleSurfaceDouble(event.clientX, rect)
      return
    }
    tapPrevTsRef.current = now
  }

  const handleSurfaceDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    // 触摸的双击已经在 pointerup 里处理过，避免一次双击算两遍。
    if (performance.now() - tapLastTsRef.current < 500) return
    const el = event.target as HTMLElement | null
    // 中央播放键自己处理单击（detail>1 时忽略第二下），这里别再补一刀，否则一次双击会切成两回。
    if (!el || typeof el.closest !== 'function' || el.closest('.player-center-play')) return
    if (isChromeHit(event.target)) return
    handleSurfaceDouble(event.clientX, event.currentTarget.getBoundingClientRect())
  }

  useEffect(() => {
    actionsRef.current = { toggle, seekBy, nudgeVolume, toggleMute, toggleFullscreen, react: sendReaction }
  })

  useEffect(() => {
    return () => {
      if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current)
      if (countdownTimerRef.current !== null) window.clearInterval(countdownTimerRef.current)
      if (castNoticeTimerRef.current !== null) window.clearTimeout(castNoticeTimerRef.current)
      if (reactionCooldownTimerRef.current !== null) window.clearTimeout(reactionCooldownTimerRef.current)
      if (partnerWaitTimerRef.current !== null) window.clearTimeout(partnerWaitTimerRef.current)
      for (const timer of reactionTimersRef.current.values()) window.clearTimeout(timer)
      reactionTimersRef.current.clear()
    }
  }, [])

  const progress = duration > 0 ? (scrubbing ?? currentTime) : 0
  const isEmpty = !state.url
  const isLive = !Number.isFinite(duration)
  const sourceCount = Math.max(sources.length, 1)

  // TA 的位置：只用收到的绝对值 + CSS 过渡补间（不猜、不外推）。
  // 失效只对“TA 在播却没消息”生效——暂停时位置本来就不变，点不该消失。
  const partnerMark = (() => {
    if (isLive || !partnerView) return null
    const raw = partnerView.time
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null
    if (partnerView.filmId && state.filmId && partnerView.filmId !== state.filmId) return null
    const total = duration > 0 ? duration : Number(partnerView.duration) || 0
    if (!(total > 0)) return null
    if (partnerView.playing !== false && nowTs > 0 && nowTs - partnerView.receivedAt > 12000) return null
    const clamped = Math.min(Math.max(raw, 0), total)
    return {
      ratio: clamped / total,
      label: formatTime(clamped),
      paused: partnerView.playing === false,
    }
  })()

  return (
    <div
      className={`player-shell${isEmpty ? ' is-empty' : ''}${!controlsVisible && !isEmpty ? ' is-controls-hidden' : ''}${sourcePhase !== 'ready' && !isEmpty ? ' is-sourcing' : ''}`}
      ref={shellRef}
      style={{ '--ar': videoAspect > 0 ? videoAspect : 16 / 9 } as CSSProperties}
      onPointerMove={handleSurfacePointerMove}
      onPointerDown={handleSurfacePointerDown}
      onPointerUp={handleSurfacePointerUp}
      onPointerCancel={endFastHold}
      onPointerLeave={endFastHold}
      onDoubleClick={handleSurfaceDoubleClick}
      onFocusCapture={revealControls}
    >
      <video
        ref={videoRef}
        className="player-video"
        playsInline
        preload="metadata"
        poster={poster}
        onLoadedMetadata={handleLoadedMetadata}
        onPlay={() => {
          setPlaying(true)
          reportPosition(true)
        }}
        onPause={() => {
          setPlaying(false)
          clearStall()
          reportPosition(true)
        }}
        onWaiting={() => {
          setBuffering(true)
          // 已经在放的时候又卡住：连续 6 秒才提示换线；起播/seek 的短暂 waiting 不算。
          // 用 video.paused 判断而不是 React 的 playing：seek/补帧时 playing 状态可能滞后。
          if (!videoRef.current?.paused && stallTimerRef.current === null) {
            stallTimerRef.current = window.setTimeout(() => {
              stallTimerRef.current = null
              setStallTip(true)
            }, 6000)
          }
          onPresenceRef.current?.({
            buffering: true,
            ready: false,
            filmId: state.filmId,
            sourceId: currentSourceRef.current?.id,
          })
        }}
        onCanPlay={() => {
          setBuffering(false)
          clearStall()
          setCenterPending(false)
          // metadata 早就过了才点的（readyState 0/1 卡在 canplay 前）：到这里补一次，不然意图永远挂空。
          if (pendingPlayRef.current) {
            pendingPlayRef.current = false
            resumeNow()
          }
        }}
        onPlaying={() => {
          setBuffering(false)
          clearStall()
          setCenterPending(false)
          setPlaying(true)
          onPresenceRef.current?.({
            ready: true,
            buffering: false,
            filmId: state.filmId,
            sourceId: currentSourceRef.current?.id,
          })
        }}
        onError={handleNativeError}
        onTimeUpdate={event => {
          // 只在 0:00 附近挂等待层；已经开始放了就别再挡在画面上。
          const head = event.currentTarget.currentTime < 2
          setAtHead(previous => (previous === head ? previous : head))
          handleTimeUpdate()
        }}
        onProgress={handleBufferedProgress}
        onEnded={() => {
          setPlaying(false)
          emit('pause', videoRef.current?.duration ?? 0, true)
        }}
        onVolumeChange={() => {
          const video = videoRef.current
          if (!video) return
          setMuted(video.muted)
          setVolume(video.volume)
        }}
      />

      {!isEmpty && (title || episodeLabel) && (
        <div className={`player-topbar${controlsVisible ? ' is-visible' : ''}`}>
          <div className="player-topbar-text">
            {title && <strong>{title}</strong>}
            {episodeLabel && <span>{episodeLabel}</span>}
          </div>
        </div>
      )}

      {!isEmpty && !loadError && (
        <button
          className={`player-center-play${playing ? ' is-playing' : ''}${centerPending && !playing ? ' is-loading' : ''}${controlsVisible ? ' is-visible' : ''}`}
          type="button"
          onClick={event => {
            // 双击里的第二下（detail=2）不再切一次，否则一次双击会播放→暂停。
            if (event.detail > 1) return
            // 长按加速松手后浏览器还会补一次 click，这里吃掉，别再切成暂停。
            if (holdFiredRef.current) {
              holdFiredRef.current = false
              return
            }
            const video = videoRef.current
            // 片源还在首帧前：记下播放意图，等 canplay 自己起播；这期间重复点击不再 toggle。
            if (video && video.paused && video.readyState < 2) {
              pendingPlayRef.current = true
              pendingSetAtRef.current = Date.now()
              setCenterPending(true)
              return
            }
            toggle()
          }}
          aria-label={playing ? '暂停' : centerPending ? '正在加载' : '播放'}
          tabIndex={-1}
        >
          {playing ? (
            <svg viewBox="0 0 24 24" width="34" height="34" aria-hidden="true">
              <path d="M7.4 4.4h3.5v15.2H7.4zM13.1 4.4h3.5v15.2h-3.5z" fill="currentColor" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="34" height="34" aria-hidden="true">
              <path d="M8.2 4.5 20 12 8.2 19.5z" fill="currentColor" />
            </svg>
          )}
        </button>
      )}

      {!isEmpty && !loadError && seekPulse && (
        <div
          key={seekPulse.id}
          className={`player-seek-pulse is-${seekPulse.dir}`}
          aria-hidden="true"
        >
          <span>{seekPulse.dir === 'fwd' ? `+${SEEK_TAP_SECONDS}` : `−${SEEK_TAP_SECONDS}`}</span>
          <em>秒</em>
        </div>
      )}

      {!isEmpty && fastHold && (
        <div className="player-hold-badge" role="status">
          {HOLD_RATE}× 加速中
        </div>
      )}

      {isEmpty && (
        <div className="player-empty">
          <div className="empty-orbit" aria-hidden="true">
            <span />
            <span />
          </div>
          {/* 已经选过片但房间没有 url：这是「线路没抓到地址」，不是「还没选片」。
              原来两种情况共用一句话，用户会以为自己没点上「一起看」。 */}
          <strong>{title ? '这条线路没有可播地址' : '选一部片，开始一起看'}</strong>
          <p>
            {title
              ? '在右侧选集里换一条线路；没有别的线路，就回首页换一部片。'
              : '房码已经建好。下面片库里的片子会同时出现在两个人的屏幕上。'}
          </p>
        </div>
      )}

      {!isEmpty && !loadError && partnerWait && (
        <div className="player-wait-veil" role="status" aria-live="polite">
          <strong>等 TA 一下</strong>
          <em>她在缓冲，马上继续</em>
        </div>
      )}

      {!isEmpty && !loadError && countdown !== null && (
        <div className="countdown-veil" role="status" aria-live="polite">
          <strong>{countdown}</strong>
          <em>一起继续</em>
        </div>
      )}

      {!isEmpty && !loadError && soloWaiting && !soloDismissed && !playing && atHead && (
        <div className="solo-wait">
          <div className="solo-wait-card" role="status" aria-live="polite">
            <strong>等 TA 进来就同步开始</strong>
            <p>房码已经建好。TA 打开你发的链接，就会坐进同一块银幕。</p>
            <div className="solo-wait-actions">
              {onCopyInvite && (
                <button type="button" className="solo-wait-copy" onClick={onCopyInvite}>
                  复制邀请链接
                </button>
              )}
              <button type="button" className="solo-wait-dismiss" onClick={() => setSoloDismissedFor(state.url)}>
                我先试一下
              </button>
            </div>
          </div>
        </div>
      )}

      {!isEmpty && !loadError && pauseNotice && countdown === null && !partnerWait && (
        <div className="pause-veil" role="status" aria-live="polite">
          <strong>{pauseNotice.remote ? 'TA 暂停了' : '已暂停'} · {formatTime(pauseNotice.time)}</strong>
          <em>按空格或点播放继续</em>
        </div>
      )}

      {!isEmpty && floatingReactions.length > 0 && (
        <div className="reaction-layer" aria-live="polite">
          {floatingReactions.map(item => (
            <span key={item.id} className={`reaction-bubble is-${item.side}`}>
              <b>{item.emoji}</b>
              <small>{item.side === 'partner' ? 'TA ' : ''}{item.label}</small>
            </span>
          ))}
        </div>
      )}

      {needsGesture && !isEmpty && (
        <button className="gesture-btn" type="button" onClick={() => {
          setNeedsGesture(false)
          const video = videoRef.current
          if (!video) return
          void video
            .play()
            .then(() => emit('play', video.currentTime, false, true))
            .catch(() => setNeedsGesture(true))
        }}>
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <path d="M8 5v14l11-7z" fill="currentColor" />
          </svg>
          点击继续播放
        </button>
      )}

      {(failoverNotice || castNotice) && !isEmpty && (
        <div className="player-toast">{castNotice || failoverNotice}</div>
      )}

      {stallTip && !isEmpty && !loadError && onSwapSource && (
        <div className="player-toast player-stall-toast" role="status">
          <span>这条线路卡住了 · 已等 6 秒</span>
          <button
            type="button"
            onClick={() => {
              setStallTip(false)
              onSwapSource()
            }}
          >
            换一条线路
          </button>
        </div>
      )}

      {!isEmpty && !loadError && sourcePhase === 'loading' && (
        <div
          className="player-sourcing"
          role="status"
          aria-live="polite"
          onClick={() => {
            // 首帧前整层可点（大圆被这层盖住）：点了就记账，片源一到自动播，不能再是「点了没反应」。
            if (!pendingPlayRef.current) {
              pendingPlayRef.current = true
              pendingSetAtRef.current = Date.now()
            }
            setCenterPending(true)
          }}
        >
          <span className="sourcing-ring" aria-hidden="true" />
          <strong>{sourcingSeconds >= 4 ? '正在连接线路…' : '正在拉取片源…'}</strong>
          <em>
            {sourceLabel ?? '在线片源'}
            {sourcingSeconds >= 2 ? ` · 已等 ${sourcingSeconds} 秒` : ''}
            {centerPending ? ' · 已记下，片源一到就播' : ''}
          </em>
        </div>
      )}

      {!isEmpty && !loadError && sourcePhase === 'stalled' && (
        <div className="player-sourcing is-stalled" role="alert">
          <strong>这条线路没响应</strong>
          <em>
            {sourceLabel ? `${sourceLabel} · ` : ''}
            已经 {Math.max(sourcingSeconds, 8)} 秒没有首帧
          </em>
          {onSwapSource ? (
            <button
              type="button"
              onClick={() => {
                setSourcePhase('ready')
                onSwapSource()
              }}
            >
              换一条线路
            </button>
          ) : (
            <span className="sourcing-tip">再等等，或者回首页换一个片源</span>
          )}
        </div>
      )}

      {rotateHint && <div className="rotate-hint">横屏看更大</div>}

      {loadError && !isEmpty && (
        <div className="player-error">
          <strong>这个片源没加载成功</strong>
          <p>{loadError}</p>
          {diagnostics.length > 0 && (
            <div className="diagnostic-list">
              {diagnostics.slice(-3).map((item, index) => (
                <span key={`${item.at}-${index}`}>
                  {item.stage}{item.httpStatus ? ` HTTP ${item.httpStatus}` : ''} · {item.reason}
                </span>
              ))}
            </div>
          )}
          <div className="player-error-actions">
            <button type="button" onClick={retryCurrent}>重试当前源</button>
            <a href={state.url} target="_blank" rel="noreferrer">在新标签打开直链</a>
          </div>
          <span className="player-error-meta">
            已尝试 {Math.min(sourceIndexRef.current + 1, sourceCount)} / {sourceCount} 个片源
            {stage ? ` · ${stage}` : ''}
          </span>
        </div>
      )}

      {!isEmpty && (
        <div className={`player-controls${controlsVisible ? ' is-visible' : ''}`}>
          {!isLive && (
            <div className="player-scrub">
              <div className="scrub-inner">
                <input
                  className="seek-bar"
                  type="range"
                  min={0}
                  max={Math.max(duration, 0.1)}
                  step={0.1}
                  value={Math.min(progress, Math.max(duration, 0.1))}
                  style={{ '--p': `${duration > 0 ? Math.min(100, Math.max(0, (progress / duration) * 100)) : 0}%` } as CSSProperties}
                  onChange={event => {
                    const value = Number(event.target.value)
                    setScrubbing(value)
                    if (videoRef.current) videoRef.current.currentTime = value
                  }}
                  onPointerDown={event => {
                    // 自绘 range 在移动端点击轨道不会跳（原生行为只认拇指拖拽），
                    // 这里按坐标自己算，点哪儿跳哪儿，按住还能接着跟手。
                    if (!Number.isFinite(duration) || duration <= 0) return
                    event.currentTarget.setPointerCapture(event.pointerId)
                    seekFromPointer(event)
                  }}
                  onPointerMove={event => {
                    if (!Number.isFinite(duration) || duration <= 0) return
                    const rect = event.currentTarget.getBoundingClientRect()
                    if (rect.width <= 0) return
                    // 手柄有 13px 直径，实际行程要扣掉两边各半个手柄，否则预览点比滑块跑得更远。
                    const raw = clamp((event.clientX - rect.left - 6.5) / (rect.width - 13), 0, 1)
                    // 鼠标每像素都会进来一次，差得不多就别重渲染。
                    setScrubTip(previous =>
                      previous && Math.abs(previous.ratio - raw) < 0.002 ? previous : { ratio: raw, time: raw * duration },
                    )
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) seekFromPointer(event)
                  }}
                  onPointerLeave={() => setScrubTip(null)}
                  onPointerCancel={event => {
                    setScrubTip(null)
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                      event.currentTarget.releasePointerCapture(event.pointerId)
                    }
                  }}
                  onPointerUp={event => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                      event.currentTarget.releasePointerCapture(event.pointerId)
                    }
                    commitSeek()
                  }}
                  onKeyUp={commitSeek}
                  onTouchEnd={commitSeek}
                  aria-label="播放进度"
                />
                {buffered > 0 && (
                  <span
                    className="scrub-buffered"
                    style={{ '--b': buffered } as CSSProperties}
                    aria-hidden="true"
                  />
                )}
                {partnerMark && (
                  <span
                    className={`peer-dot${partnerMark.paused ? ' is-paused' : ''}`}
                    style={{ '--peer': partnerMark.ratio } as CSSProperties}
                    title={`TA 在 ${partnerMark.label}`}
                    aria-label={`TA 在 ${partnerMark.label}`}
                  />
                )}
                {scrubTip && (
                  <span
                    className="scrub-tip"
                    style={{ '--tip': scrubTip.ratio } as CSSProperties}
                    aria-hidden="true"
                  >
                    {formatTime(scrubbing ?? scrubTip.time)}
                  </span>
                )}
              </div>
            </div>
          )}

          <div className="player-bar">
            <button
              className="control-btn play-btn"
              type="button"
              onClick={toggle}
              aria-label={playing ? '暂停' : '播放'}
              aria-keyshortcuts="Space"
              title={playing ? '暂停（空格）' : '播放（空格）'}
            >
              {playing ? (
                <svg viewBox="0 0 24 24" width="22" height="22"><path d="M7.5 4.5h3.4v15H7.5zM13.1 4.5h3.4v15h-3.4z" fill="currentColor" /></svg>
              ) : (
                <svg viewBox="0 0 24 24" width="22" height="22"><path d="M7.2 4.4 20 12 7.2 19.6z" fill="currentColor" /></svg>
              )}
            </button>

            {isLive ? (
              <span className="live-pill"><i />LIVE {buffering && <em>缓冲中</em>}</span>
            ) : (
              <span className="time-label">
                <b>{formatTime(progress)}</b>
                <i>/</i>
                {formatTime(duration)}
              </span>
            )}

            {buffering && !isLive && <span className="buffering-dot" aria-hidden="true" />}

            <div className="player-tools" ref={menuAnchorRef}>

              {qualityLevels.length > 1 && (
                <div className="menu-wrap">
                  <button
                    className={`tool-btn tool-text${menu === 'quality' ? ' is-open' : ''}`}
                    type="button"
                    onClick={() => setMenu(menu === 'quality' ? null : 'quality')}
                    aria-label="清晰度"
                    aria-haspopup="true"
                    aria-expanded={menu === 'quality'}
                  >
                    {qualityLevel >= 0 ? (qualityLevels.find(level => level.index === qualityLevel)?.label ?? '自动') : '自动'}
                  </button>
                  {menu === 'quality' && (
                    <div className="player-menu" role="menu" aria-label="清晰度">
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={qualityLevel === -1}
                        className={`player-menu-item${qualityLevel === -1 ? ' is-active' : ''}`}
                        onClick={() => {
                          changeQuality(-1)
                          setMenu(null)
                        }}
                      >
                        自动
                        {qualityLevel === -1 && (
                          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M4.5 12.5 9 17l10.5-10.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /></svg>
                        )}
                      </button>
                      {qualityLevels.map(level => (
                        <button
                          key={level.index}
                          type="button"
                          role="menuitemradio"
                          aria-checked={qualityLevel === level.index}
                          className={`player-menu-item${qualityLevel === level.index ? ' is-active' : ''}`}
                          onClick={() => {
                            changeQuality(level.index)
                            setMenu(null)
                          }}
                        >
                          {level.label}
                          {qualityLevel === level.index && (
                            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M4.5 12.5 9 17l10.5-10.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /></svg>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="menu-wrap">
                <button
                  className={`tool-btn tool-text${menu === 'rate' ? ' is-open' : ''}`}
                  type="button"
                  onClick={() => setMenu(menu === 'rate' ? null : 'rate')}
                  aria-label={`播放倍速 ${Number(state.playbackRate || 1)}x`}
                  aria-haspopup="true"
                  aria-expanded={menu === 'rate'}
                >
                  {Number(state.playbackRate || 1)}x
                </button>
                {menu === 'rate' && (
                  <div className="player-menu" role="menu" aria-label="播放倍速">
                    {PLAYBACK_RATES.map(rate => {
                      const activeRate = Math.abs(Number(state.playbackRate || 1) - rate) < 0.01
                      return (
                        <button
                          key={rate}
                          type="button"
                          role="menuitemradio"
                          aria-checked={activeRate}
                          className={`player-menu-item${activeRate ? ' is-active' : ''}`}
                          onClick={() => {
                            changeRate(rate)
                            setMenu(null)
                          }}
                        >
                          {rate}x
                          {activeRate && (
                            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M4.5 12.5 9 17l10.5-10.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /></svg>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="volume-wrap">
                <button
                  className="control-btn tool-btn mute-btn"
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? '取消静音' : '静音'}
                  aria-keyshortcuts="M"
                  title={muted ? '取消静音（M）' : '静音（M）'}
                >
                  {muted ? (
                    <svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" /><path d="m15.1 9.3 1 1 1.4-1.4 1 1-1.4 1.4 1.4 1.4-1 1-1.4-1.4-1 1-1-1 1.4-1.4-1.4-1.4z" fill="currentColor" /></svg>
                  ) : (
                    <svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 9v6h4l5 4V5L8 9H4zm11.6-1.4a6.4 6.4 0 0 1 0 8.8l-1.1-1.1a4.8 4.8 0 0 0 0-6.6z" fill="currentColor" /></svg>
                  )}
                </button>
                <input
                  className="volume-bar"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={volume}
                  style={{ '--v': `${Math.round(volume * 100)}%` } as CSSProperties}
                  onChange={event => changeVolume(Number(event.target.value))}
                  aria-label="音量"
                />
              </div>

              <div className="reaction-launcher" ref={reactionLauncherRef}>
                <button
                  className={`control-btn tool-btn reaction-trigger${reactionOpen ? ' is-open' : ''}`}
                  type="button"
                  onClick={toggleReactionOpen}
                  aria-label="表情"
                  aria-haspopup="true"
                  aria-expanded={reactionOpen}
                  aria-controls="player-reaction-menu"
                  title="表情（1 / 2 / 3）"
                >
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                    <circle cx="12" cy="12" r="8.4" fill="none" stroke="currentColor" strokeWidth="1.6" />
                    <circle cx="9.2" cy="10.2" r="1.15" fill="currentColor" />
                    <circle cx="14.8" cy="10.2" r="1.15" fill="currentColor" />
                    <path d="M8.4 14.1c.95 1.3 2.1 2 3.6 2s2.65-.7 3.6-2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </button>
                {reactionOpen && (
                  <div className="reaction-popover" id="player-reaction-menu" role="group" aria-label="选择表情">
                    {REACTIONS.map((item, index) => (
                      <button
                        key={item.kind}
                        className="reaction-option"
                        type="button"
                        onClick={() => sendReaction(item.kind)}
                        disabled={!reactionReady}
                        aria-label={`${item.label}，发给 TA（快捷键 ${index + 1}）`}
                        title={`${item.label}（${index + 1}）`}
                      >
                        <span aria-hidden="true">{item.emoji}</span>
                        <em>{item.label}</em>
                        <kbd>{index + 1}</kbd>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {document.pictureInPictureEnabled && (
                <button
                  className="control-btn tool-btn pip-btn"
                  type="button"
                  onClick={togglePictureInPicture}
                  aria-label="画中画"
                  title="画中画"
                >
                  <svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 5.2h16v10.6H4z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /><path d="M9.6 9.6h8.2v4.2H9.6z" fill="currentColor" /></svg>
                </button>
              )}

              {castSupported && (
                <button
                  className={`control-btn tool-btn cast-btn${castState !== 'idle' ? ' is-active' : ''}`}
                  type="button"
                  onClick={() => {
                    void openCast()
                  }}
                  aria-label={castState === 'connected' ? '投屏到电视，当前已连接' : '投屏到电视'}
                  aria-pressed={castState === 'connected'}
                  title={castState === 'connected' ? '已投到电视，点击更换设备' : '投屏到电视'}
                >
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                    <rect x="3" y="4.5" width="18" height="11.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
                    <path d="M8 20h8M12 16v4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                    <path d="M3.5 12.5a7 7 0 0 1 7 7M3.5 9.5a10 10 0 0 1 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </button>
              )}

              <button
                className="control-btn tool-btn fullscreen-btn"
                type="button"
                onClick={toggleFullscreen}
                aria-label="全屏"
                aria-keyshortcuts="F"
                title="全屏（F）"
              >
                <svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 4h6v2H6v4H4V4zm10 0h6v6h-2V6h-4V4zM4 14h2v4h4v2H4v-6zm14 0h2v6h-6v-2h4v-4z" fill="currentColor" /></svg>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
