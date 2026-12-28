import { useCallback, useEffect, useRef, useState } from 'react'
import { PeerLink, type PeerSignal } from './p2p'
import { reportDiagnostic } from './telemetry'
import { prefetchHls, prefetchHlsManifest, prefetchHlsModule } from './hls-prefetch'
import { warmSourceHosts } from './preconnect'
import { EMPTY_STATE, type ReactionPayload, type RoomState, type RoomStatus, type SyncEvent } from './types'

const CLIENT_KEY = 'onlyus.lite.clientId'
const POLL_MS = 500
// 实时通道在线时的 D1 看门狗。移动网络下 WebSocket 会半死（没断、但收不到），
// 原来 30 秒才兜一次，用户体感就是「另一端没反应」；5 秒一次只读查询，成本可忽略。
const POLL_WATCHDOG_MS = 5_000
const POLL_TIMEOUT_MS = 8_000
const POST_TIMEOUT_MS = 10_000
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL?.trim() ?? ''
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim() ?? ''
const HEARTBEAT_MS = 5_000
// presence 超过这个时间没更新就当没这个人：D1 侧 presence 15 秒算新鲜，这里对齐。
const PRESENCE_FRESH_MS = 15_000
const STATE_RETRY_MS = 900
const JOIN_RETRY_MS = 1_500
const SOCKET_RETRY_MS = 500
const SOCKET_RETRY_MAX_MS = 5_000
const CLIENT_RE = /^[A-Za-z0-9_-]{16,64}$/

/** 浏览器 fetch / 超时类传输异常只用于诊断，不再原样展示给用户。 */
function isTransportError(message: string): boolean {
  return /failed to fetch|networkerror|network request failed|load failed|fetch failed|timed out|timeout|aborted/i.test(message)
}

/**
 * AbortSignal.timeout 是 Safari 16 / Chrome 103 才有的。
 * 旧 WebView、iOS 15 Safari、部分电视浏览器上它不存在，直接调用会抛 TypeError，
 * 结果是每一次 post / poll 都在发请求前就失败，房间永远连不上。
 */
function timeoutSignal(ms: number): { signal: AbortSignal; cancel: () => void } {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), cancel: () => undefined }
  }
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), ms)
  return { signal: controller.signal, cancel: () => window.clearTimeout(timer) }
}

export type PeerPresence = {
  ready: boolean
  buffering: boolean
  filmId?: string
  sourceId?: string
  // 在场感：TA 的播放位置只走实时通道（WS / P2P / Realtime），不落库。
  time?: number
  duration?: number
  playing?: boolean
  /** 本机因浏览器自动播放限制停在「点击继续播放」，等待用户手势 */
  waitingUser?: boolean
  /** 本机收到这条 presence 的时刻，只在本机内存里用，绝不上传输层 */
  seenAt?: number
  updatedAt: number
}

/** 对端（TA）的在场视图：位置 + 本地接收时间，用于插值出“TA 现在在哪一帧”。 */
export type PartnerView = {
  ready: boolean
  buffering: boolean
  filmId?: string
  sourceId?: string
  time?: number
  duration?: number
  playing?: boolean
  waitingUser?: boolean
  /** 本机收到这条 presence 的时刻，避免两端系统时钟不一致 */
  receivedAt: number
}

const EMPTY_PRESENCE: PeerPresence = {
  ready: false,
  buffering: false,
  updatedAt: 0,
}

const REACTION_KINDS = new Set(['laugh', 'scared', 'heart'])

/** 把房间快照换算到当前时刻的播放进度；上限 8 秒防止陈旧快照/时钟漂移把进度带飞。 */
function roomLiveAtNow(state: RoomState): number {
  const time = Math.max(0, Number(state.time) || 0)
  if (state.paused) return time
  const rate = Number(state.playbackRate) || 1
  const ts = Number(state.ts) || 0
  const age = ts > 0 ? Math.min(8, Math.max(0, (Date.now() - ts) / 1000)) : 0
  return time + age * rate
}

function isReactionPayload(value: unknown): value is ReactionPayload {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<ReactionPayload>
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    item.id.length <= 64 &&
    REACTION_KINDS.has(String(item.kind)) &&
    typeof item.emoji === 'string' &&
    item.emoji.length > 0 &&
    item.emoji.length <= 8 &&
    typeof item.at === 'number'
  )
}

type RoomGet = {
  version?: number
  owner?: string
  state?: RoomState | null
  presence?: Record<string, PeerPresence>
  /** 房间已经被建房者解散，或从来没存在过。 */
  gone?: boolean
  expired?: boolean
}

type RoomPost = {
  ok?: boolean
  version?: number
  owner?: string
  state?: RoomState | null
}

type PostInput = {
  state?: RoomState
  presence?: PeerPresence
  leave?: boolean
  /** 真空房回收：只有「真的退出这个房间」才带，挑片/刷新/切后台一律不带。 */
  final?: boolean
  /** 只有本地新开房首次进房才带 true：允许服务端建立空房间。加入者不带。 */
  create?: boolean
  /** 接管换线等关键写入的 CAS：只有服务端 rooms.version 等于此值且 Lamport 序胜出才生效。 */
  expectedVersion?: number
}

type Transport = {
  pushState: (state: RoomState, options?: { expectedVersion?: number }) => void
  setPresence: (presence: PeerPresence, options?: { persist?: boolean }) => void
  leave: (presence: PeerPresence, options?: { final?: boolean }) => void
}

function makeClientId(): string {
  try {
    const existing = window.sessionStorage.getItem(CLIENT_KEY)
    if (existing && CLIENT_RE.test(existing)) return existing
    const generated =
      typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
    window.sessionStorage.setItem(CLIENT_KEY, generated)
    return generated
  } catch {
    return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  }
}

function hostSeenStorageKey(code: string | null): string {
  return `onlyus.host-last-seen.${code || ''}`
}

function readHostLastSeen(code: string | null): number | null {
  if (!code) return null
  try {
    const value = Number(window.sessionStorage.getItem(hostSeenStorageKey(code)))
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

function persistHostLastSeen(code: string | null, value: number): void {
  if (!code) return
  try {
    window.sessionStorage.setItem(hostSeenStorageKey(code), String(value))
  } catch {
    /* ignore */
  }
}

function samePresence(a: Record<string, PeerPresence>, b: Record<string, PeerPresence>): boolean {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every(key => {
    const left = a[key]
    const right = b[key]
    return (
      Boolean(right) &&
      left.ready === right.ready &&
      left.buffering === right.buffering &&
      left.filmId === right.filmId &&
      left.sourceId === right.sourceId &&
      left.time === right.time &&
      left.playing === right.playing &&
      Boolean(left.waitingUser) === Boolean(right.waitingUser)
    )
  })
}

export type PushInput = Partial<
  Pick<RoomState, 'filmId' | 'sourceId' | 'url' | 'title' | 'paused' | 'time' | 'playbackRate' | 'clock' | 'sourceProvider' | 'sourceList' | 'dirtyLines' | 'lineIssue' | 'takeover'>
> & {
  event: SyncEvent
}

/**
 * 本机到房间同步通道的健康度。
 * ok：最近 9 秒内有成功通信；weak：9 秒没有；lost：15 秒没有，或者浏览器直接报离线。
 * 只看“有没有成功通信”，不看 promise 的形态，弱网抖动不会误报。
 */
export type LinkState = 'ok' | 'weak' | 'lost'

type UseRoomResult = {
  state: RoomState
  status: RoomStatus
  error: string
  /** 服务端房间状态版本号（rooms.version），用于接管等关键写入的 CAS。 */
  version: number
  /** 房主（建房者）clientId；老房间/空房间可能为空字符串。 */
  ownerId: string
  /** 本端最后一次观察到房主 presence 的本地时间（ms）；从未观察到为 null。 */
  hostLastSeenAt: number | null
  /** 最近一次接管 CAS 冲突的时间（ms），非 0 时上层可提示「已对齐最新房间状态」。 */
  takeoverConflictAt: number
  /** 本机链路健康度 */
  link: LinkState
  /** 进入 lost 的时刻（ms），手动重连按钮按它计时 */
  linkSince: number
  /** TA 的实时通道超过 25 秒没有 presence，判定掉线 */
  partnerStale: boolean
  /** 手动踢一次连接：补心跳 + 重建 WS / Realtime + 立刻拉一次快照 */
  retryLink: () => void
  peerCount: number
  selfPeerId: string
  selfUserId: string
  ready: boolean
  peerPresence: Record<string, PeerPresence>
  partnerView: PartnerView | null
  partnerReady: boolean
  partnerBuffering: boolean
  partnerWaitingUser: boolean
  partnerReaction: ReactionPayload | null
  setPresence: (patch: Partial<PeerPresence>, options?: { persist?: boolean }) => Promise<void>
  push: (patch: PushInput, options?: { expectedVersion?: number }) => void
  sendReaction: (reaction: ReactionPayload) => void
  /** 真正退出房间：如果房间里只剩自己，服务端会立刻回收房号。 */
  leaveRoom: () => void
  /** 建房者解散房间：服务端校验 owner，房号立刻失效。 */
  dissolveRoom: () => Promise<boolean>
  /** 房间已经不存在（解散/过期/房码错了）。 */
  gone: boolean
}

/**
 * 一个房码 = 一个 Cloudflare D1 房间。
 *
 * 视频仍由各自浏览器直接拉流，只有播放/暂停/进度这类极小的状态走同步通道。
 * 优先用 WebRTC DataChannel 直连；NAT / 防火墙阻断时自动回退到
 * WebSocket、Supabase Realtime 和 D1，不依赖单一中转。
 */
export function useRoom(code: string | null, createIfMissing = false): UseRoomResult {
  // 建房/加入的语义在第一次连接时定下来；后续重渲染不改变已经连上的房间。
  const createRef = useRef(createIfMissing)
  useEffect(() => {
    createRef.current = createIfMissing
  }, [createIfMissing])
  const [state, setState] = useState<RoomState>(EMPTY_STATE)
  const [status, setStatus] = useState<RoomStatus>('connecting')
  const [error, setError] = useState('')
  /** 房间没了（建房者解散 / 房号根本不存在）。 */
  const [gone, setGone] = useState(false)
  const [peerCount, setPeerCount] = useState(0)
  const [roomVersion, setRoomVersion] = useState(0)
  const [ownerId, setOwnerId] = useState('')
  const ownerIdRef = useRef('')
  const [hostLastSeenAt, setHostLastSeenAt] = useState<number | null>(() => readHostLastSeen(code))
  const hostLastSeenAtRef = useRef<number | null>(hostLastSeenAt)
  const [takeoverConflictAt, setTakeoverConflictAt] = useState(0)
  const [selfPeerId, setSelfPeerId] = useState('')
  const [selfUserId, setSelfUserId] = useState('')
  const [ready, setReady] = useState(false)
  const [peerPresence, setPeerPresence] = useState<Record<string, PeerPresence>>({})
  const [partnerReaction, setPartnerReaction] = useState<ReactionPayload | null>(null)
  const [link, setLink] = useState<LinkState>('ok')
  const [linkSince, setLinkSince] = useState(0)
  const [partnerStale, setPartnerStale] = useState(false)
  const [partnerBuffering, setPartnerBuffering] = useState(false)
  const [partnerWaitingUser, setPartnerWaitingUser] = useState(false)
  const linkRef = useRef<LinkState>('ok')
  const retryLinkRef = useRef<(() => void) | null>(null)

  const stateRef = useRef<RoomState>(EMPTY_STATE)
  const clockRef = useRef(0)
  const seqRef = useRef(0)
  const selfIdRef = useRef('')
  const currentPresenceRef = useRef<PeerPresence>(EMPTY_PRESENCE)
  const presenceMapRef = useRef<Record<string, PeerPresence>>({})
  const transportRef = useRef<Transport | null>(null)
  const p2pRef = useRef<PeerLink | null>(null)
  const reactionSenderRef = useRef<((reaction: ReactionPayload) => void) | null>(null)
  const reactionTimerRef = useRef<number | undefined>(undefined)
  const lastPartnerReactionRef = useRef('')

  useEffect(() => {
    if (!code) {
      transportRef.current = null
      reactionSenderRef.current = null
      retryLinkRef.current = null
      setPartnerReaction(null)
      setStatus('connecting')
      setReady(false)
      setGone(false)
      linkRef.current = 'ok'
      setLink('ok')
      setLinkSince(0)
      setPartnerStale(false)
      return
    }

    let cancelled = false
    let joined = false
    let joinAttempts = 0
    let polling = false
    let flushing = false
    // 房间在服务端已被回收（404）：停止轮询与心跳，只留明确提示，等用户重新进房。
    let roomDead = false
    let stateDirty = false
    let pendingExpectedVersion: number | undefined
    let pollTimer: number | undefined
    let heartbeatTimer: number | undefined
    let joinTimer: number | undefined
    let retryTimer: number | undefined
    let socket: WebSocket | null = null
    let socketRetryTimer: number | undefined
    let socketAttempts = 0
    let socketConnected = false
    let realtimeSocket: WebSocket | null = null
    let realtimeRetryTimer: number | undefined
    let realtimeHeartbeatTimer: number | undefined
    let realtimeAttempts = 0
    let realtimeConnected = false
    let realtimeRef = 0

    const clientId = makeClientId()
    const endpoint = `/api/room/${code}`

    // 任何一路通道（D1 poll / heartbeat / WS / Realtime）收到东西就刷新这个时刻。
    // 断网判定只看它，不依赖某一条链路的失败回调——某一路挂了不代表整个房间不可用。
    let lastOkAt = Date.now()
    const markOk = () => {
      lastOkAt = Date.now()
    }

    setStatus('connecting')
    // 换房码/从「房间不存在」重新建房时，旧的 gone 标记必须立刻清掉；
    // 否则新房间已经建好，弹窗仍按旧房码的失败状态挂着「房间不存在」。
    setGone(false)
    setError('')
    // 进房握手期间先预热播放器模块，别等快照回来才和 manifest 串行下载。
    prefetchHlsModule()
    setState(EMPTY_STATE)
    stateRef.current = EMPTY_STATE
    clockRef.current = 0
    seqRef.current = 0
    selfIdRef.current = clientId
    currentPresenceRef.current = { ...EMPTY_PRESENCE }
    presenceMapRef.current = {}
    setPeerCount(0)
    setRoomVersion(0)
    ownerIdRef.current = ''
    setOwnerId('')
    const savedHostSeen = readHostLastSeen(code)
    hostLastSeenAtRef.current = savedHostSeen
    setHostLastSeenAt(savedHostSeen)
    setTakeoverConflictAt(0)
    setReady(false)
    setSelfPeerId(clientId)
    setSelfUserId(clientId)
    setPeerPresence({})
    setPartnerBuffering(false)
    setPartnerWaitingUser(false)
    setPartnerReaction(null)
    lastPartnerReactionRef.current = ''

    const post = async (input: PostInput, keepalive = false): Promise<RoomPost> => {
      const timeout = keepalive ? null : timeoutSignal(POST_TIMEOUT_MS)
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ clientId, ...input }),
          cache: 'no-store',
          keepalive,
          // 页面卸载时的 keepalive 请求不挂 signal；正常同步 10 秒不返回就重试，避免 flushing 永久卡死。
          ...(timeout ? { signal: timeout.signal } : {}),
        })
        if (!response.ok) {
          let message = `房间同步服务返回 ${response.status}`
          let code = 'http_error'
          let payload: Record<string, unknown> | undefined
          try {
            const body = (await response.json()) as { error?: string; code?: string } & Record<string, unknown>
            payload = body
            if (body.error) message = body.error
            if (body.code) code = body.code
          } catch {
            /* 非 JSON 错误体 */
          }
          throw Object.assign(new Error(message), { code, payload })
        }
        return (await response.json()) as RoomPost
      } finally {
        timeout?.cancel()
      }
    }

    // 最后一次收到对端状态的时间：用于识别「链路单向 / clock 分叉」。
    let lastRemoteAt = 0
    let lastWarmedUrl = ''
    const warmRoomSource = (url: string) => {
      if (!url || url === lastWarmedUrl) return
      lastWarmedUrl = url
      // 快照里带片源地址时立刻预热：连接、清单、播放器模块并行出发，不用等 Player 那一帧。
      warmSourceHosts([url])
      prefetchHls({ url })
      prefetchHlsManifest({ url })
    }
    const applyRemote = (next: RoomState) => {
      const current = stateRef.current
      // 第一次同步必须接受 tick，否则晚加入的人会停在空房间，看不到对方正在播放的片。
      const initialSync = !current.url
      const isTick = next.event === 'tick'
      if (isTick && !initialSync) {
        // tick 只是「我现在放到第几秒」的心跳，不承载播放/暂停意图，所以不参与 actor 字典序全序：
        // 按 actor 比大小会把其中一端的整条心跳饿死（谁 id 小谁永远被丢），两端就再也对不齐。
        if (current.paused || next.paused) return
        // 旧心跳不能把画面往回拽：链路积压 20 秒以上、或时间戳比手上这份还旧，一律丢。
        if (Date.now() - Number(next.ts || 0) > 20_000) return
        if (Number(next.clock) < Number(current.clock)) return
        if (Number(next.ts || 0) < Number(current.ts || 0) - 500) return
        // 同一发送端的重放才按 seq 去重；两个发送端各有一条心跳链，seq 不能互相比。
        if (next.by && next.by === current.by && next.seq <= current.seq) return
        // 两端都在播时，心跳只允许把共享进度往前推：落后端的 tick 不能覆盖领先端的快照，
        // 否则下一轮另一侧会拿落后时间把画面往回拽（播放中加入的竞态）。
        if (!current.paused && !next.paused && roomLiveAtNow(next) < roomLiveAtNow(current) - 0.8) return
      } else {
        // 同一个发送端（含自己）的回放/旧快照一律按 seq 丢掉，先于下面的分叉兜底判。
        // 单人房里 lastRemoteAt 永远是 0，stalled 恒为真，原来所有排序保护都被跳过：
        // 轮询带回来的旧 paused=true 会把刚点下去的播放立刻按回去（电脑端点播放没反应）。
        const sameActor = (next.by || '') === (current.by || '')
        if (sameActor && next.seq <= current.seq) return
        // 链路的逃生阀：超过 8 秒没收到过对端任何状态，说明两边 clock 已经分叉
        // （对端没收到过我的，我也没有它的）。这时候再按 Lamport 丢弃，人就被卡死了。
        const stalled = Date.now() - lastRemoteAt > 8_000
        // Lamport clock + actorId 全序；clock 相同才由 actorId 字典序决定，seq 只处理同一 actor 的重放。
        if (!stalled && next.clock !== current.clock) {
          if (next.clock < current.clock) return
        } else if (!stalled) {
          const nextActor = next.by || ''
          const currentActor = current.by || ''
          if (nextActor !== currentActor) {
            if (nextActor < currentActor) return
          } else if (next.seq <= current.seq) {
            return
          }
        }
      }
      if (next.by && next.by !== clientId) lastRemoteAt = Date.now()
      if (next.url && next.url !== stateRef.current.url) warmRoomSource(next.url)
      seqRef.current = Math.max(seqRef.current, next.seq)
      clockRef.current = Math.max(clockRef.current, next.clock)
      stateRef.current = next
      setState(next)
    }

    // CAS 冲突时服务端返回的权威状态必须无条件覆盖本地乐观状态（不走 Lamport 丢弃）。
    const applyAuthoritative = (next: RoomState) => {
      if (next.url && next.url !== stateRef.current.url) warmRoomSource(next.url)
      seqRef.current = Math.max(seqRef.current, Number(next.seq) || 0)
      clockRef.current = Math.max(clockRef.current, Number(next.clock) || 0)
      stateRef.current = next
      setState(next)
    }

    const rememberOwner = (value?: string) => {
      const next = (value ?? '').trim()
      if (!next) return
      if (ownerIdRef.current === next) return
      ownerIdRef.current = next
      setOwnerId(next)
    }

    const markHostSeen = (at: number) => {
      const owner = ownerIdRef.current
      if (!owner || owner === clientId) return
      if (!presenceMapRef.current[owner]) return
      const previous = hostLastSeenAtRef.current ?? 0
      if (at - previous < 1000) return
      hostLastSeenAtRef.current = at
      persistHostLastSeen(code, at)
      setHostLastSeenAt(at)
    }

    let knownPeers = new Set<string>()
    let requestFlush: (() => void) | null = null

    const updatePresence = (map: Record<string, PeerPresence>) => {
      const others: Record<string, PeerPresence> = {}
      // 只在这条 presence 真的换了内容时刷新接收时刻（seenAt），重复包不能让 TA 的点往前跳。
      // seenAt 是本机字段，永远不外发；渲染时直接读它，避免渲染期访问 ref / Date.now。
      const now = Date.now()
      for (const [id, presence] of Object.entries(map)) {
        if (id === clientId) continue
        const previous = presenceMapRef.current[id]
        const same =
          previous &&
          previous.updatedAt === presence.updatedAt &&
          previous.ready === presence.ready &&
          previous.buffering === presence.buffering &&
          previous.time === presence.time &&
          previous.playing === presence.playing &&
          Boolean(previous.waitingUser) === Boolean(presence.waitingUser)
        others[id] = same && previous.seenAt ? { ...presence, seenAt: previous.seenAt } : { ...presence, seenAt: now }
      }
      const nextIds = Object.keys(others)
      const peerJoined = nextIds.some(id => !knownPeers.has(id))
      knownPeers = new Set(nextIds)
      presenceMapRef.current = others
      markHostSeen(now)
      setPeerPresence(previous => (samePresence(previous, others) ? previous : others))
      const count = nextIds.length
      setPeerCount(previous => (previous === count ? previous : count))
      if (joined) setStatus(count > 0 ? 'connected' : 'waiting')
      // 对端刚加入时立即把当前播放状态推过去，不能等下一个 4 秒 tick；
      // 否则重连后的第二端最多会落后一个 tick 周期。
      if (peerJoined && joined && stateRef.current.url) {
        requestFlush?.()
      }
      if (peerJoined) {
        const peerId = nextIds.find(id => id !== clientId)
        if (peerId) p2pRef.current?.ensure(peerId)
      }
    }

    const lastVersionRef = { current: 0 }
    const rememberVersion = (value: unknown) => {
      const version = Number(value) || 0
      lastVersionRef.current = Math.max(lastVersionRef.current, version)
      setRoomVersion(previous => (previous === lastVersionRef.current ? previous : lastVersionRef.current))
    }

    const acceptReaction = (reaction: unknown) => {
      if (!isReactionPayload(reaction)) return
      lastPartnerReactionRef.current = reaction.id
      setPartnerReaction(reaction)
      window.clearTimeout(reactionTimerRef.current)
      reactionTimerRef.current = window.setTimeout(() => {
        setPartnerReaction(current => (current?.id === reaction.id ? null : current))
      }, 2200)
    }

    const requestPoll = (delay = 0) => {
      if (cancelled) return
      window.clearTimeout(pollTimer)
      pollTimer = window.setTimeout(() => void poll(), delay)
    }

    const poll = async () => {
      if (cancelled || polling || roomDead) return
      polling = true
      const timeout = timeoutSignal(POLL_TIMEOUT_MS)
      try {
        const response = await fetch(`${endpoint}?since=${lastVersionRef.current}`, {
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: timeout.signal,
        })
        if (!response.ok) {
          // 已经进过房却拿到 404：房间在服务端没了（空闲回收 / 后台关房）。
          // 继续 500ms 一次地打只会刷满日志和限流额度，也永远不会自己好。
          if (response.status === 404 && joined) {
            roomDead = true
            joined = false
            setGone(true)
            setStatus('error')
            setError('房间已失效（可能过期或被关闭），返回首页重新进一次房间')
            return
          }
          throw new Error(`房间同步服务返回 ${response.status}`)
        }
        const body = (await response.json()) as RoomGet
        if (cancelled) return
        markOk()
        if ((body.gone || body.expired) && joined) {
          roomDead = true
          joined = false
          setGone(true)
          setStatus('error')
          setError('房间已解散或已过期，返回首页重新进一次房间')
          return
        }
        const version = Number(body.version) || 0
        rememberVersion(version)
        rememberOwner(body.owner)
        if (body.state) applyRemote(body.state)
        // 有实时通道时，presence 以 WS / Realtime 为准；D1 里的 30 秒 TTL 幽灵会短暂把已离开的人刷回来。
        if (!socketConnected && !realtimeConnected) updatePresence(body.presence ?? {})
        if (joined) setError('')
      } catch {
        if (!cancelled && joined) setError('同步连接中断，正在自动重连…')
      } finally {
        timeout.cancel()
        polling = false
        // 实时通道在线时只保留 30 秒一次 D1 看门狗，防止 WebSocket 静默假死；
        // 两路都断线才切回 500ms 高频回退。
        if (!cancelled && !roomDead) {
          requestPoll(socketConnected || realtimeConnected ? POLL_WATCHDOG_MS : POLL_MS)
        }
      }
    }

    const flushState = async () => {
      if (cancelled || flushing || !joined) return
      flushing = true
      let failed = false
      const snapshot = stateRef.current
      const sentExpectedVersion = pendingExpectedVersion
      try {
        const body = await post({
          state: snapshot,
          presence: currentPresenceRef.current,
          ...(sentExpectedVersion !== undefined ? { expectedVersion: sentExpectedVersion } : {}),
        })
        if (!cancelled) {
          markOk()
          rememberVersion(body.version)
          rememberOwner(body.owner)
          if (stateRef.current === snapshot) pendingExpectedVersion = undefined
          if (body.state) applyRemote(body.state)
          stateDirty = stateRef.current !== snapshot
          if (!stateDirty) setError('')
        }
      } catch (err) {
        stateDirty = true
        failed = true
        const failureCode = (err as { code?: string }).code
        if (failureCode === 'version_conflict') {
          const payload = (err as { payload?: { version?: number; owner?: string; state?: RoomState } }).payload
          if (payload?.state) {
            rememberOwner(payload.owner)
            lastVersionRef.current = Number(payload.version) || lastVersionRef.current
            setRoomVersion(lastVersionRef.current)
            applyAuthoritative(payload.state)
            setTakeoverConflictAt(Date.now())
            pendingExpectedVersion = undefined
            stateDirty = false
            return
          }
        }
        if (failureCode === 'room_not_found') {
          // 房间被回收后继续重发只会一直 404。
          roomDead = true
          setGone(true)
          setStatus('error')
          setError('房间已失效（可能过期或被关闭），返回首页重新进一次房间')
          return
        }
        if (!cancelled) {
          const message = err instanceof Error ? err.message : ''
          if (isTransportError(message)) {
            // 原始异常留给诊断日志；界面由 LinkBar 统一提示自动重连，不再露出 Failed to fetch。
            reportDiagnostic({ scope: 'room', stage: 'network', reason: message })
            setError('网络不稳，正在重连…')
          } else {
            setError(message || '同步状态失败')
          }
        }
      } finally {
        flushing = false
        if (stateDirty && !cancelled) {
          window.clearTimeout(retryTimer)
          // 成功但期间又产生了新状态：立刻续发，不要白等 900ms；只有失败才退避。
          retryTimer = window.setTimeout(() => void flushState(), failed ? STATE_RETRY_MS : 0)
        }
      }
    }

    requestFlush = () => {
      if (cancelled || !joined) return
      stateDirty = true
      void flushState()
    }

    const sendSocket = (message: unknown) => {
      if (!socketConnected || socket?.readyState !== WebSocket.OPEN) return false
      try {
        socket.send(JSON.stringify(message))
        return true
      } catch {
        return false
      }
    }

    const realtimeTopic = `realtime:room:${code}`

    const sendRealtime = (event: string, payload: unknown) => {
      if (!realtimeConnected || realtimeSocket?.readyState !== WebSocket.OPEN) return false
      try {
        realtimeSocket.send(
          JSON.stringify({
            topic: realtimeTopic,
            event: 'broadcast',
            payload: { type: 'broadcast', event, payload },
            ref: String(++realtimeRef),
          }),
        )
        return true
      } catch {
        return false
      }
    }

    const handleRealtimeMessage = (event: MessageEvent) => {
      let message: {
        event?: string
        topic?: string
        payload?: { status?: string; event?: string; payload?: Record<string, unknown> }
      }
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (!message || typeof message !== 'object') return
      markOk()
      if (message.event === 'phx_reply') {
        if (message.topic === realtimeTopic && message.payload?.status === 'ok') {
          realtimeConnected = true
          realtimeAttempts = 0
          sendRealtime('presence', { clientId, presence: currentPresenceRef.current })
          if (stateRef.current.url) sendRealtime('state', { state: stateRef.current })
          sendRealtime('hello', { clientId })
          // Supabase 也通了，之前丢掉的 offer 同样补一次。
          p2pRef.current?.kick()
          requestPoll(0)
        } else if (message.topic === realtimeTopic && message.payload?.status !== 'ok') {
          try {
            realtimeSocket?.close()
          } catch {
            /* already closed */
          }
        }
        return
      }
      if (message.event !== 'broadcast') return
      const kind = message.payload?.event
      const data = message.payload?.payload
      if (!kind || !data || typeof data !== 'object') return
      if (kind === 'signal') {
        if (typeof data.clientId === 'string' && data.clientId !== clientId && data.target === clientId && data.signal) {
          p2pRef.current?.handleSignal(data.clientId, data.signal as PeerSignal)
        }
        return
      }
      if (kind === 'state' && data.state) {
        applyRemote(data.state as RoomState)
        return
      }
      if (kind === 'presence' && typeof data.clientId === 'string') {
        if (data.clientId !== clientId) p2pRef.current?.ensure(data.clientId)
        applySocketPresence(data.clientId, data.presence as PeerPresence | undefined)
        return
      }
      if (kind === 'reaction') {
        if (data.clientId !== clientId) acceptReaction(data.reaction)
        return
      }
      if (kind === 'sync-request' || kind === 'hello') {
        if (typeof data.clientId === 'string') {
          if (data.clientId !== clientId) p2pRef.current?.ensure(data.clientId)
          sendRealtime('presence', { clientId, presence: currentPresenceRef.current })
        }
        if (stateRef.current.url) sendRealtime('state', { state: stateRef.current })
      }
    }

    const scheduleRealtimeReconnect = () => {
      if (cancelled || !joined) return
      window.clearTimeout(realtimeRetryTimer)
      const delay = Math.min(SOCKET_RETRY_MAX_MS, SOCKET_RETRY_MS * 2 ** realtimeAttempts)
      realtimeAttempts += 1
      realtimeRetryTimer = window.setTimeout(() => void connectRealtime(), delay)
    }

    const connectRealtime = () => {
      if (cancelled || !joined || !SUPABASE_URL || !SUPABASE_ANON_KEY) return
      if (realtimeSocket && (realtimeSocket.readyState === WebSocket.OPEN || realtimeSocket.readyState === WebSocket.CONNECTING)) {
        return
      }
      let url: URL
      try {
        url = new URL(`${SUPABASE_URL.replace(/^https:/, 'wss:')}/realtime/v1/websocket`)
        url.searchParams.set('apikey', SUPABASE_ANON_KEY)
        url.searchParams.set('vsn', '1.0.0')
      } catch {
        return
      }
      let ws: WebSocket
      try {
        ws = new WebSocket(url)
      } catch {
        scheduleRealtimeReconnect()
        return
      }
      realtimeSocket = ws
      ws.onopen = () => {
        if (cancelled || realtimeSocket !== ws) {
          ws.close()
          return
        }
        ws.send(
          JSON.stringify({
            topic: realtimeTopic,
            event: 'phx_join',
            payload: { config: { broadcast: { self: false }, presence: { key: clientId } } },
            ref: 'join',
          }),
        )
        window.clearInterval(realtimeHeartbeatTimer)
        realtimeHeartbeatTimer = window.setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return
          try {
            ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++realtimeRef) }))
          } catch {
            /* 下一轮重连处理 */
          }
        }, 25_000)
      }
      ws.onmessage = handleRealtimeMessage
      ws.onclose = () => {
        if (realtimeSocket === ws) {
          realtimeSocket = null
          realtimeConnected = false
        }
        window.clearInterval(realtimeHeartbeatTimer)
        if (!cancelled && joined) {
          requestPoll(0)
          scheduleRealtimeReconnect()
        }
      }
      ws.onerror = () => {
        try {
          ws.close()
        } catch {
          /* already closed */
        }
      }
    }

    const applySocketPresence = (id: string, presence?: PeerPresence) => {
      if (id === clientId) return
      const next = { ...presenceMapRef.current }
      if (presence) next[id] = presence
      else delete next[id]
      updatePresence(next)
    }

    const p2p = new PeerLink({
      selfId: clientId,
      sendSignal: (target, signal) => {
        sendSocket({ type: 'signal', target, signal })
        sendRealtime('signal', { clientId, target, signal })
      },
      handlers: {
        onState: state => applyRemote(state as RoomState),
        onPresence: (peerId, presence) => {
          applySocketPresence(peerId, presence as PeerPresence)
        },
        onReaction: acceptReaction,
        onOpen: () => {
          p2pRef.current?.send({ type: 'presence', presence: currentPresenceRef.current })
          if (stateRef.current.url) p2pRef.current?.send({ type: 'state', state: stateRef.current })
        },
      },
    })
    p2pRef.current = p2p

    const handleSocketMessage = (event: MessageEvent) => {
      let message: {
        type?: string
        clientId?: string
        peers?: string[]
        state?: RoomState
        presence?: PeerPresence
        reaction?: ReactionPayload
        signal?: PeerSignal
      }
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (!message || typeof message !== 'object') return
      markOk()
      if (message.type === 'state' && message.state) {
        applyRemote(message.state)
        return
      }
      if (message.type === 'presence' && message.clientId) {
        applySocketPresence(message.clientId, message.presence)
        return
      }
      if (message.type === 'signal' && message.clientId && message.signal) {
        if (message.clientId !== clientId) p2pRef.current?.handleSignal(message.clientId, message.signal)
        return
      }
      if (message.type === 'peer-left' && message.clientId) {
        applySocketPresence(message.clientId, undefined)
        return
      }
      if (message.type === 'reaction' && message.clientId !== clientId) {
        acceptReaction(message.reaction)
        return
      }
      if (message.type === 'peer-joined' && message.clientId) {
        // 新对端一上线就收到当前快照；D1 仍作为持久化与断线兜底。
        if (message.clientId !== clientId) p2pRef.current?.ensure(message.clientId)
        if (stateRef.current.url) sendSocket({ type: 'state', state: stateRef.current })
        return
      }
      if (message.type === 'sync-request') {
        // 对端刚连上、握手早于 peer-joined 时，主动补一份当前快照。
        if (message.clientId && message.clientId !== clientId) p2pRef.current?.ensure(message.clientId)
        if (stateRef.current.url) sendSocket({ type: 'state', state: stateRef.current })
        return
      }
      if (message.type === 'ready') {
        // 进房时 D1 快照里可能还带着已经关掉的旧会话（页面被杀，没来得及 leave）。
        // 那批幽灵会一直留在本地 presence 里，把「2 人」顶成「3 人」。
        // 实时通道是权威：以它报上来的在线名单为准，名单外的先清掉；
        // 真对端每 5 秒一次心跳，万一被误清也会在下一拍回来。
        if (message.peers) {
          const online = new Set(message.peers)
          const next: Record<string, PeerPresence> = {}
          for (const [id, presence] of Object.entries(presenceMapRef.current)) {
            if (id === clientId) continue
            if (online.has(id)) next[id] = presence
          }
          if (Object.keys(next).length !== Object.keys(presenceMapRef.current).length) {
            updatePresence(next)
          }
          for (const peerId of message.peers) {
            if (peerId !== clientId) p2pRef.current?.ensure(peerId)
          }
        }
        sendSocket({ type: 'presence', presence: currentPresenceRef.current })
        sendSocket({ type: 'sync' })
        // 连接建立后补一次 D1 快照，防止 WebSocket 重连期间漏掉状态。
        requestPoll(0)
      }
    }

    const scheduleSocketReconnect = () => {
      if (cancelled || !joined) return
      window.clearTimeout(socketRetryTimer)
      const delay = Math.min(SOCKET_RETRY_MAX_MS, SOCKET_RETRY_MS * 2 ** socketAttempts)
      socketAttempts += 1
      socketRetryTimer = window.setTimeout(() => void connectSocket(), delay)
    }

    const connectSocket = () => {
      if (cancelled || !joined) return
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return
      let url: URL
      try {
        url = new URL(`${endpoint}/ws`, window.location.href)
        url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
        url.searchParams.set('clientId', clientId)
      } catch {
        return
      }
      let ws: WebSocket
      try {
        ws = new WebSocket(url)
      } catch {
        scheduleSocketReconnect()
        return
      }
      socket = ws
      ws.onopen = () => {
        if (cancelled || socket !== ws) {
          ws.close()
          return
        }
        socketConnected = true
        socketAttempts = 0
        sendSocket({ type: 'presence', presence: currentPresenceRef.current })
        // 早前发不出去的 offer 在这里补一次，别让 P2P 干等看门狗。
        p2pRef.current?.kick()
        requestPoll(0)
      }
      ws.onmessage = handleSocketMessage
      ws.onclose = () => {
        if (socket === ws) {
          socketConnected = false
          socket = null
        }
        if (!cancelled && joined) {
          requestPoll(0)
          scheduleSocketReconnect()
        }
      }
      ws.onerror = () => {
        try {
          ws.close()
        } catch {
          /* already closed */
        }
      }
    }

    const join = async () => {
      if (cancelled) return
      try {
        const body = await post({ presence: currentPresenceRef.current, create: createRef.current })
        if (cancelled) return
        joined = true
        joinAttempts = 0
        rememberVersion(body.version)
        rememberOwner(body.owner)
        if (body.state) applyRemote(body.state)
        setReady(true)
        setError('')
        setStatus('waiting')
        updatePresence({})
        requestPoll(0)
        connectSocket()
        connectRealtime()
        heartbeatTimer = window.setInterval(() => {
          if (cancelled || !joined || roomDead) return
          // 心跳不只是“证明我还活着”：presence 必须带新的 updatedAt，
          // 否则对端的 seenAt 不刷新，TA 掉线判定会误报。
          const presence = { ...currentPresenceRef.current, updatedAt: Date.now() }
          p2pRef.current?.send({ type: 'presence', presence })
          sendSocket({ type: 'presence', presence })
          sendRealtime('presence', { clientId, presence })
          void post({ presence })
            .then(() => markOk())
            .catch((err: { code?: string }) => {
              // 被封 IP 时要说明白，否则页面只是「不动」，用户会怀疑是播放器坏了。
              if (err?.code === 'ip_blocked') setError('当前网络的访问被限制，换移动网络或等解封后再试')
            })
        }, HEARTBEAT_MS)
        if (stateDirty) void flushState()
      } catch (err) {
        if (cancelled) return
        joinAttempts += 1
        const failureCode = (err as { code?: string }).code
        if (failureCode === 'room_full') {
          // 被杀掉的旧会话可能还占着座位，服务端会在 10 秒内核对在线名单后释放。
          // 这里短退避重试，别让第二个人第一次进来就被判死刑。
          if (joinAttempts >= 4) {
            setStatus('error')
            setError('房间已满，最多 2 人')
            return
          }
          setError('房间已满，正在确认对方是不是真的还在…')
          joinTimer = window.setTimeout(() => void join(), 2_500)
          return
        }
        if (failureCode === 'ip_blocked') {
          // 被封时所有 /api 都是 403，继续每 1.5 秒重试只会白刷。停下来把话说清楚。
          setStatus('error')
          setError('当前网络的访问被限制，换移动网络或等解封后再试')
          return
        }
        if (
          failureCode === 'room_relay_unavailable' ||
          failureCode === 'invalid_room_code'
        ) {
          setStatus('error')
          setError(err instanceof Error ? err.message : '房间同步服务不可用')
          return
        }
        if (failureCode === 'room_not_found') {
          setGone(true)
          setStatus('error')
          setError('这个房间不存在，可能房码输错了，或者已经被建房者解散')
          return
        }
        if (joinAttempts >= 2) {
          setError('房间同步服务连接失败，正在自动重试…')
        }
        joinTimer = window.setTimeout(() => void join(), JOIN_RETRY_MS)
      }
    }

    transportRef.current = {
      pushState: (next, options) => {
        if (cancelled) return
        pendingExpectedVersion = options?.expectedVersion
        if (!joined) {
          stateDirty = true
          return
        }
        // WebRTC 直连优先；失败或未建立时继续走 WebSocket / Supabase，D1 负责持久化与断线兜底。
        p2pRef.current?.send({ type: 'state', state: next })
        sendSocket({ type: 'state', state: next })
        sendRealtime('state', { state: next })
        stateDirty = true
        void flushState()
      },
      setPresence: (presence, options) => {
        if (cancelled || !joined) return
        p2pRef.current?.send({ type: 'presence', presence })
        sendSocket({ type: 'presence', presence })
        sendRealtime('presence', { clientId, presence })
        // 位置心跳（每 1 秒一次）只走实时通道，不写 D1，避免无意义的写入放大。
        if (options?.persist !== false) void post({ presence }).catch(() => undefined)
        const peerId = Object.keys(presenceMapRef.current).find(id => id !== clientId)
        if (peerId) p2pRef.current?.ensure(peerId)
      },
      leave: (presence, options) => {
        if (cancelled) return
        void post({ presence, leave: true, final: options?.final === true }, true).catch(() => undefined)
      },
    }

    reactionSenderRef.current = reaction => {
      if (cancelled || !joined) return
      p2pRef.current?.send({ type: 'reaction', reaction })
      sendSocket({ type: 'reaction', reaction })
      sendRealtime('reaction', { clientId, reaction })
    }

    const onPageHide = (event: PageTransitionEvent) => {
      // 进入 bfcache 不算离场；真正关闭 / 刷新时才清 Presence，避免 30 秒 TTL 挡住重连。
      if (event.persisted) return
      const body = JSON.stringify({ clientId, presence: currentPresenceRef.current, leave: true })
      try {
        if (navigator.sendBeacon?.(endpoint, new Blob([body], { type: 'application/json' }))) return
      } catch {
        /* sendBeacon 失败时走 keepalive fetch */
      }
      void post({ presence: currentPresenceRef.current, leave: true }, true).catch(() => undefined)
    }
    window.addEventListener('pagehide', onPageHide)

    // 链路体检：每秒算一次“最近一次成功通信距今多久”。
    // 断网时 navigator.onLine 会立刻变 false，这是最快的一路；其余靠 gap 兜底。
    const linkTimer = window.setInterval(() => {
      if (cancelled) return
      if (!joined) {
        if (linkRef.current !== 'ok') {
          linkRef.current = 'ok'
          setLink('ok')
          setLinkSince(0)
        }
        setPartnerStale(false)
        return
      }
      const now = Date.now()
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false
      const gap = now - lastOkAt
      const next: LinkState = offline || gap > 15_000 ? 'lost' : gap > 9_000 ? 'weak' : 'ok'
      if (next !== linkRef.current) {
        linkRef.current = next
        setLink(next)
        setLinkSince(next === 'lost' ? now : 0)
      }
      // presence 幽灵清理（兜底）：对端页面被杀掉后不会再发心跳，它的最后一条 presence
      // 可能被读进本地再没人删。主清理在 WS ready 时按在线名单做；这里只做长周期卫生，
      // 阈值取 5 分钟：手机切后台后系统会挂起 JS 和连接，真对端可能几分钟没有心跳，
      // 短阈值会把她误判成幽灵。主清理仍以 WS ready 的在线名单为准。
      const peerTtl = 300_000
      const live = Object.entries(presenceMapRef.current).filter(([, presence]) => now - (presence.seenAt ?? 0) <= peerTtl)
      if (live.length !== Object.keys(presenceMapRef.current).length) {
        const next: Record<string, PeerPresence> = {}
        for (const [id, presence] of live) next[id] = presence
        updatePresence(next)
      }
      // TA 掉线只在实时通道在线时判定：纯 D1 轮询时 presence 是 30 秒级的，拿它当下线依据会误报。
      const partner = Object.entries(presenceMapRef.current).find(([id]) => id !== clientId)
      const stale =
        Boolean(partner) &&
        (socketConnected || realtimeConnected) &&
        next !== 'lost' &&
        now - (partner?.[1].seenAt ?? 0) > 25_000
      setPartnerStale(previous => (previous === stale ? previous : stale))
      // 对端的「正在缓冲」只在真正新鲜时才算数。坑位：她切后台/被拦/断网后，D1 里最后一条
      // buffering=true 还能活 30 秒；换个全新浏览器上下文（clientId 变了）进来，这条旧 presence
      // 会被当成「对端」读出来，于是本机一点播放就被自己暂停。所以两道闸：
      //   1) 本机收到它的时间 < 15s；
      //   2) 它自己带的 updatedAt 距今 < 15s（负数=两端时钟有偏差，按新鲜算）。
      const fresh = (presence: PeerPresence) => {
        if (now - (presence.seenAt ?? 0) >= PRESENCE_FRESH_MS) return false
        const age = now - Number(presence.updatedAt ?? 0)
        return !Number.isFinite(age) || age < PRESENCE_FRESH_MS
      }
      const buffering = Object.entries(presenceMapRef.current).some(
        ([id, presence]) => id !== clientId && Boolean(presence.buffering) && fresh(presence),
      )
      setPartnerBuffering(previous => (previous === buffering ? previous : buffering))
      const waitingUser = Object.entries(presenceMapRef.current).some(
        ([id, presence]) => id !== clientId && Boolean(presence.waitingUser) && fresh(presence),
      )
      setPartnerWaitingUser(previous => (previous === waitingUser ? previous : waitingUser))
    }, 1_000)

    retryLinkRef.current = () => {
      if (cancelled || !joined) return
      // 不重建 hook、不重跑 join：补一次心跳、踢掉两路实时通道重建、立刻拉一次快照。
      lastOkAt = Date.now()
      const presence = { ...currentPresenceRef.current, updatedAt: Date.now() }
      void post({ presence })
        .then(() => markOk())
        .catch(() => undefined)
      const oldSocket = socket
      socket = null
      socketConnected = false
      if (oldSocket) {
        oldSocket.onclose = null
        try {
          oldSocket.close()
        } catch {
          /* already closed */
        }
      }
      const oldRealtime = realtimeSocket
      realtimeSocket = null
      realtimeConnected = false
      if (oldRealtime) {
        oldRealtime.onclose = null
        try {
          oldRealtime.close()
        } catch {
          /* already closed */
        }
      }
      connectSocket()
      connectRealtime()
      requestPoll(0)
    }

    void join()

    return () => {
      cancelled = true
      transportRef.current = null
      retryLinkRef.current = null
      window.clearInterval(linkTimer)
      p2pRef.current?.close()
      p2pRef.current = null
      reactionSenderRef.current = null
      window.clearTimeout(reactionTimerRef.current)
      window.removeEventListener('pagehide', onPageHide)
      window.clearTimeout(pollTimer)
      window.clearTimeout(joinTimer)
      window.clearTimeout(retryTimer)
      window.clearTimeout(socketRetryTimer)
      window.clearTimeout(realtimeRetryTimer)
      window.clearInterval(realtimeHeartbeatTimer)
      window.clearInterval(heartbeatTimer)
      socketConnected = false
      realtimeConnected = false
      if (socket) {
        try {
          socket.close()
        } catch {
          /* already closed */
        }
        socket = null
      }
      if (realtimeSocket) {
        try {
          realtimeSocket.close()
        } catch {
          /* already closed */
        }
        realtimeSocket = null
      }
      if (joined) {
        void post({ presence: currentPresenceRef.current, leave: true }, true).catch(() => undefined)
      }
    }
  }, [code])

  const setPresence = useCallback(async (patch: Partial<PeerPresence>, options?: { persist?: boolean }) => {
    const next = { ...currentPresenceRef.current, ...patch, updatedAt: Date.now() }
    currentPresenceRef.current = next
    transportRef.current?.setPresence(next, options)
  }, [])

  const push = useCallback((patch: PushInput, options?: { expectedVersion?: number }) => {
    const prev = stateRef.current
    // tick 只作为时钟主的心跳，不推进 Lamport clock；显式操作才 clock+1。
    const isTick = patch.event === 'tick'
    const nextClock = isTick
      ? Math.max(clockRef.current, prev.clock ?? 0, patch.clock ?? 0)
      : Math.max(clockRef.current, prev.clock ?? 0, patch.clock ?? 0) + 1
    const nextSeq = Math.max(prev.seq, seqRef.current) + 1
    clockRef.current = nextClock
    seqRef.current = nextSeq
    const next: RoomState = {
      ...prev,
      ...patch,
      playbackRate: patch.playbackRate ?? prev.playbackRate ?? 1,
      by: selfIdRef.current,
      ts: Date.now(),
      clock: nextClock,
      seq: nextSeq,
    }
    stateRef.current = next
    setState(next)
    transportRef.current?.pushState(next, options)
  }, [])

  const sendReaction = useCallback((reaction: ReactionPayload) => {
    reactionSenderRef.current?.(reaction)
  }, [])

  // 只服务两个人：TA 就是房间里的另一端。取 updatedAt 最新的那条，避免重连残留。
  let partnerView: PartnerView | null = null
  let partnerStamp = -1
  for (const [id, presence] of Object.entries(peerPresence)) {
    if (id === selfUserId) continue
    const stamp = presence.updatedAt ?? 0
    if (stamp < partnerStamp) continue
    partnerStamp = stamp
    partnerView = {
      ready: presence.ready,
      buffering: presence.buffering,
      filmId: presence.filmId,
      sourceId: presence.sourceId,
      time: presence.time,
      duration: presence.duration,
      playing: presence.playing,
      waitingUser: presence.waitingUser,
      receivedAt: presence.seenAt ?? 0,
    }
  }

  const leaveRoom = useCallback(() => {
    transportRef.current?.leave(currentPresenceRef.current, { final: true })
  }, [])

  const dissolveRoom = useCallback(async (): Promise<boolean> => {
    const id = selfIdRef.current
    if (!code || !id) return false
    try {
      const response = await fetch(`/api/room/${code}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ clientId: id, dissolve: true }),
      })
      if (!response.ok) return false
      setGone(true)
      setStatus('error')
      setError('房间已解散')
      return true
    } catch {
      return false
    }
  }, [code])

  return {
    state,
    status,
    error,
    version: roomVersion,
    ownerId,
    hostLastSeenAt,
    takeoverConflictAt,
    gone,
    link,
    linkSince,
    partnerStale,
    retryLink: () => retryLinkRef.current?.(),
    peerCount,
    selfPeerId,
    selfUserId,
    ready,
    peerPresence,
    partnerView,
    partnerReady: Object.entries(peerPresence).some(([userId, presence]) => userId !== selfUserId && presence.ready),
    // 只认 15 秒内的 presence，见上面 1 秒定时器里的收敛逻辑。
    partnerBuffering,
    partnerWaitingUser,
    partnerReaction,
    setPresence,
    push,
    sendReaction,
    leaveRoom,
    dissolveRoom,
  }
}
