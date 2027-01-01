import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { usePreferences } from '../lib/prefs'
import type Hls from 'hls.js/light'
import { castHls, ensureGoogleCast, watchCastState } from '../lib/cast'
import { getSetting, saveSetting } from '../lib/db'
import {
  clearLineSpeed,
  cmsLineIdOf,
  hasRecentPlaybackSuccess,
  isLineBad,
  isLineLocked,
  isLineWatermarked,
  lineHealthOf,
  linePreferenceScore,
  noteLineHardFail,
  noteLinePlaybackFail,
  noteLinePlaybackOk,
  noteLinePlaybackStall,
  noteLineResult,
  probeLine,
  recentPlaybackSuccessMs,
  sourceProbeTarget,
  sourceRouteOf,
} from '../lib/line-probe'
import { reportPlaybackEvent } from '../lib/playback-report'
import {
  filmLineCanAttempt,
  filmLineTrustOf,
  hasFreshFirstFrameProbe,
  hasVerifiedFilmLine,
  recordFilmLineAttempt,
  recordFilmLineFirstFrame,
} from '../lib/playback-trust'
import { probeCmsFirstFrame } from '../lib/first-frame-probe'
import { MAX_STARTUP_LINES, PLAYBACK_SUCCESS_CONFIRM_MS } from '../../shared/playback-rules'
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
// 对端缓冲 2 秒就停自己，Wi-Fi 的一次抖动就会把两边反复按暂停。
// 3 秒是「真的卡住了」和「只是慢半拍」的分界。
const BUFFER_WAIT_MS = 3000
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]
// 投屏连接等待上限：浏览器/电视端无响应时不能一直停在「正在连接电视…」。
const CAST_CONNECT_TIMEOUT_MS = 9000
const CAST_TIMEOUT_NOTICE = '投屏没成功。确认电视和电脑在同一 Wi-Fi，或者改在手机 / 电脑上直接看。'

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
  if (detail.includes('load')) return '电视连上了，但片源没拉起来。换一条线路再投一次。'
  return '投屏没成功。确认电视和电脑在同一 Wi-Fi，或者改在手机 / 电脑上直接看。'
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
  reveal: () => void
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
  /** 当前线路 8 秒没首帧时，直接切到下一条可用线路；可带上已预探活成功的线路 id。 */
  onSwapSource?: (preferredSourceId?: string) => void
  /** 下一集：有下一集时，播完在当前画面给一张明确的续播卡。 */
  nextEpisodeLabel?: string
  /** 只有房主自动倒计时；加入者等房间同步，避免两端各推一次。 */
  nextEpisodeAuto?: boolean
  onNextEpisode?: () => void
  /** 本机连不上刚切过去的线路时，让上层把房间也切到备用源，别让两端各看各的。 */
  onSourceFallback?: (source: FilmSource) => void
  /** 双人房里非房主端：失败只上报房间，不自己偷偷换线，等房主统一决策。 */
  deferLineFailover?: boolean
  onLineFailure?: (reason: string, sourceId?: string) => void
  /** 当前干净线失败、只剩未抽检/脏线时，不静默换线：交给上层让房主选“等干净线恢复 / 切未抽检线”。 */
  onCleanFallbackChoice?: (from: FilmSource, next: FilmSource) => void
  /** 房主已记住的换线偏好：fast 允许直接切；clean/空 需要先问。 */
  cleanFailoverPref?: 'clean' | 'fast' | ''
  /** 所有线路都试完仍失败：上层展示兜底推荐与返回选片；attempts 是每条线路的失败原因。 */
  onAllSourcesFailed?: (
    reason: string,
    attempts?: Array<{ sourceId: string; name: string; reason: string }>,
  ) => void
  sources?: FilmSource[]
  partnerReaction?: ReactionPayload | null
  partnerBuffering?: boolean
  /** TA 的在场视图：时间与接收时刻，用来在进度条上画出 TA 的位置。 */
  partnerView?: PartnerView | null
  /** 房里只有自己一个人：画面停在 0:00 时给一句明确的「在等谁、怎么把人叫进来」。 */
  soloWaiting?: boolean
  /** 单人观看：隐藏等待/邀请/TA/表情等双人协作 UI，复用同一播放内核。 */
  solo?: boolean
  /** 带着观看进度进房、独自等待时：把进度秒数亮出来，说明 TA 进来会从这一秒对齐。 */
  soloResumeTime?: number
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
    waitingUser?: boolean
  }) => void
}

type HlsErrorData = {
  fatal: boolean
  type: string
  details: string
  reason?: string
  response?: { code?: number; text?: string }
  /** 分片级错误才带 frag；manifest / level 级是 undefined。 */
  frag?: unknown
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
  // 站内代理地址没有 .m3u8 后缀，但一定是 HLS：先去探测只会白等 3 秒，
  // 探测失败还会被误判成原生视频——Chrome 原生播不了 m3u8，画面就永远不来。
  if (/\/api\/hls(?:[?#]|$)/i.test(value)) return 'hls'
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

/**
 * 自动换线总预算。首帧超时、播中卡死、加载失败三条自动路径共用。
 * 用完就不许再自动换，只能报错让用户手动选线路——
 * 所有线路对本机都不可达时（典型：wifi 出口被源站风控、手机流量正常），
 * 无限轮询只会让界面一直跳，比停下来更差。
 */
const AUTO_SWAP_LIMIT = 3

type AutoAttempt = { sourceId: string; name: string; reason: string }

/** 从房间/片源里的 cms filmId 取回稳定 filmKey，仅接受短 key（与后端遥测白名单一致）。 */
function cmsFilmKeyOf(filmId: string | undefined): string {
  const match = /^cms-([a-z0-9]{1,40})(?:-|$)/.exec(String(filmId || '').trim().toLowerCase())
  return match?.[1] ?? ''
}

function hostOf(url: string): string {
  try {
    return new URL(url, 'https://local.invalid').hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** 本机账本里最能放的一条（排除当前那条）。没测过的线不算「能放」。 */
function pickLocalBest(list: FilmSource[], excludeId?: string): FilmSource | undefined {
  let best: { source: FilmSource; score: number } | undefined
  for (const item of list) {
    if (item.id === excludeId) continue
    const lineId = cmsLineIdOf(item.id)
    if (!lineId || isLineLocked(lineId) || isLineBad(lineId)) continue
    const health = lineHealthOf(lineId)
    if (!health || (health.ok ?? 0) <= 0) continue
    if ((health.lastPlaybackFailAt ?? 0) > (health.lastPlaybackOkAt ?? 0)) continue
    const score = linePreferenceScore(lineId)
    if (!best || score > best.score) best = { source: item, score }
  }
  return best?.source
}

/**
 * 换线选择：优先「不同域名 + 没被判过死刑」的线路。
 * 同域名换了还是同一个源站、同一套风控，等于没换。
 *
 * `tried` 是本轮已经失败过的片源 id：全部线路都不通时，这里会优先挑没试过的，
 * 试完了才回绕。否则 A↔B 会来回跳，界面看着像「一直在切线路」，实际一次也没播起来。
 *
 * 锁定的线路直接不进候选：锁的意义就是「别在死线上耗时间」。
 */
function pickFallbackSource(
  source: FilmSource,
  list: FilmSource[],
  tried?: Set<string>,
  verified?: Set<string>,
  filmKey?: string,
): FilmSource | undefined {
  if (list.length < 2) return undefined
  const index = Math.max(0, list.findIndex(item => item.id === source.id))
  const rest = list.slice(index + 1).filter(item => item.id !== source.id)
  const rawPool = rest.length ? rest : list.filter(item => item.id !== source.id)
  const pool = rawPool
  if (pool.length === 0) return undefined
  const host = hostOf(source.url)
  const usable = pool.filter(item => {
    const lineId = cmsLineIdOf(item.id)
    if (!lineId) return true
    // 有本片上下文时只认「影片 × 线路」账本；线路级历史失败不跨片连坐。
    // 已经记录 failing（最近一次真实失败晚于成功）的线排除；熔断线由 filmLineCanAttempt 拦。
    if (filmKey) {
      if (!filmLineCanAttempt(filmKey, lineId)) return false
      return filmLineTrustOf(filmKey, lineId).state !== 'failing'
    }
    if (isLineBad(lineId) || isLineLocked(lineId)) return false
    return true
  })
  // 全被排除时退一步：至少找没锁/没熔断的（failing 线可作最后备选），别把换线彻底堵死。
  const fallbackPool = usable.length
    ? usable
    : pool.filter(item => {
        const lineId = cmsLineIdOf(item.id)
        if (!lineId) return true
        return filmKey ? filmLineCanAttempt(filmKey, lineId) : !isLineLocked(lineId)
      })
  const healthy = fallbackPool.length ? fallbackPool : pool
  const listOrder = new Map(healthy.map((item, index) => [item.id, index]))
  // 同一优先级里按真实账本排序：播过且快的排前，失败/卡顿多的靠后；没记录的保持原顺序。
  const rankByLedger = (items: FilmSource[]) =>
    items.toSorted((a, b) => {
      const la = cmsLineIdOf(a.id)
      const lb = cmsLineIdOf(b.id)
      const sa = la ? linePreferenceScore(la) : 0
      const sb = lb ? linePreferenceScore(lb) : 0
      if (sa !== sb) return sb - sa
      return (listOrder.get(a.id) ?? 0) - (listOrder.get(b.id) ?? 0)
    })
  const fresh = tried && tried.size ? healthy.filter(item => !tried.has(item.id)) : healthy
  if (!fresh.length) return undefined
  // 1.9.20：优先本片 × 本线 72h 内真实 5 秒确认成功，其次本片主动拨测已出首帧；
  // 换线同样按真实证据排序，不再只信别的片带来的历史成功。
  if (filmKey) {
    const filmVerified = fresh.filter(item => {
      const lineId = cmsLineIdOf(item.id)
      return Boolean(lineId && hasVerifiedFilmLine(filmKey, lineId))
    })
    if (filmVerified.length) {
      const ranked = filmVerified.toSorted((a, b) => {
        const la = cmsLineIdOf(a.id) ?? ''
        const lb = cmsLineIdOf(b.id) ?? ''
        const ma = filmLineTrustOf(filmKey, la).ms
        const mb = filmLineTrustOf(filmKey, lb).ms
        return ma - mb || linePreferenceScore(lb) - linePreferenceScore(la) || (listOrder.get(a.id) ?? 0) - (listOrder.get(b.id) ?? 0)
      })
      return ranked.find(item => hostOf(item.url) !== host) ?? ranked[0]
    }
    const filmFirstFrame = fresh.filter(item => {
      const lineId = cmsLineIdOf(item.id)
      return Boolean(lineId && hasFreshFirstFrameProbe(filmKey, lineId))
    })
    if (filmFirstFrame.length) {
      const ranked = filmFirstFrame.toSorted((a, b) => {
        const la = cmsLineIdOf(a.id) ?? ''
        const lb = cmsLineIdOf(b.id) ?? ''
        const ta = filmLineTrustOf(filmKey, la).firstFrameAt
        const tb = filmLineTrustOf(filmKey, lb).firstFrameAt
        return tb - ta || (listOrder.get(a.id) ?? 0) - (listOrder.get(b.id) ?? 0)
      })
      return ranked.find(item => hostOf(item.url) !== host) ?? ranked[0]
    }
  }
  // 1.9.19：自动换线先只挑「近期真实播放成功」的线，按成功耗时从快到慢；同源站尽量避开，避免又撞同一个出口。
  const recentSuccess = fresh.filter(item => {
    const lineId = cmsLineIdOf(item.id)
    return Boolean(lineId && hasRecentPlaybackSuccess(lineId))
  })
  if (recentSuccess.length) {
    const rankedRecent = recentSuccess.toSorted((a, b) => {
      const la = cmsLineIdOf(a.id) ?? ''
      const lb = cmsLineIdOf(b.id) ?? ''
      const ma = la ? recentPlaybackSuccessMs(la) : Number.POSITIVE_INFINITY
      const mb = lb ? recentPlaybackSuccessMs(lb) : Number.POSITIVE_INFINITY
      if (ma !== mb) return ma - mb
      return linePreferenceScore(lb) - linePreferenceScore(la) || (listOrder.get(a.id) ?? 0) - (listOrder.get(b.id) ?? 0)
    })
    return rankedRecent.find(item => hostOf(item.url) !== host) ?? rankedRecent[0]
  }
  // 冷设备还没有真实成功样本：起播阶段提前探活成功的线优先，8 秒换线直接落到能出帧的线。
  if (verified && verified.size) {
    const warm = fresh.filter(item => verified.has(item.id))
    if (warm.length) {
      const rankedWarm = rankByLedger(warm)
      return rankedWarm.find(item => hostOf(item.url) !== host) ?? rankedWarm[0]
    }
  }
  const ranked = rankByLedger(fresh)
  return ranked.find(item => hostOf(item.url) !== host) ?? ranked[0]
}

/**
 * 起播失败后的候选预检池：按线路原始顺序取最多 `limit` 条，跳过当前已失败、已试过、
 * 熔断/冷却/硬锁/脏站的线路；优先不同源站域名，避免在同一个挂掉出口上重复耗 8 秒。
 * 真正换线前会用隐藏 video 并发拉到首帧才放行，不再盲选一条等 8 秒。
 */
function pickPreflightCandidates(
  source: FilmSource,
  list: FilmSource[],
  tried: Set<string> | undefined,
  filmKey: string | undefined,
  limit: number,
): FilmSource[] {
  if (limit <= 0 || list.length < 2) return []
  const index = list.findIndex(item => item.id === source.id)
  const ordered = index >= 0 ? [...list.slice(index + 1), ...list.slice(0, index)] : [...list]
  const blocked = new Set<string>([source.id])
  if (tried) for (const id of tried) blocked.add(id)
  const eligible = ordered.filter(item => {
    if (blocked.has(item.id)) return false
    const lineId = cmsLineIdOf(item.id)
    if (!lineId) return false
    if (isLineWatermarked(lineId) || isLineLocked(lineId) || isLineBad(lineId)) return false
    if (filmKey) {
      if (!filmLineCanAttempt(filmKey, lineId)) return false
      if (filmLineTrustOf(filmKey, lineId).state === 'failing') return false
    }
    return true
  })
  if (!eligible.length) return []
  const sourceHost = hostOf(source.url)
  const distinct = eligible.filter(item => !sourceHost || hostOf(item.url) !== sourceHost)
  const same = eligible.filter(item => sourceHost && hostOf(item.url) === sourceHost)
  const pool = distinct.length >= limit ? distinct : [...distinct, ...same]
  const picked: FilmSource[] = []
  const hosts = new Set<string>()
  for (const item of pool) {
    const h = hostOf(item.url)
    if (h && hosts.has(h)) continue
    picked.push(item)
    if (h) hosts.add(h)
    if (picked.length >= limit) break
  }
  if (picked.length < limit) {
    for (const item of pool) {
      if (picked.some(pick => pick.id === item.id)) continue
      picked.push(item)
      if (picked.length >= limit) break
    }
  }
  return picked
}

function resolveSource(sources: FilmSource[], state: RoomState): FilmSource | null {
  if (!state.url) return null
  const list = sources.toSorted((a, b) => a.priority - b.priority)
  const byId = state.sourceId ? list.find(source => source.id === state.sourceId) : undefined
  const byUrl = list.find(source => source.url === state.url)
  return byId ?? byUrl ?? (list[0] || syntheticSource(state))
}

/**
 * 房间状态里的 time 是发送方写入那一刻的进度；沿用播放中时，必须补上网络/加载延迟，
 * 否则后加入的一端会天然落后几秒。上限 8 秒防止时钟漂移或陈旧快照把进度带飞。
 */
function roomLiveTime(state: RoomState): number {
  const time = Math.max(0, Number(state.time) || 0)
  if (state.paused) return time
  const rate = Number(state.playbackRate) || 1
  const ts = Number(state.ts) || 0
  const age = ts > 0 ? Math.min(8, Math.max(0, (Date.now() - ts) / 1000)) : 0
  return time + age * rate
}

export function Player({
  state,
  selfPeerId,
  poster,
  title,
  episodeLabel,
  sourceLabel,
  onSwapSource,
  nextEpisodeLabel,
  nextEpisodeAuto = false,
  onNextEpisode,
  onSourceFallback,
  deferLineFailover = false,
  onLineFailure,
  onCleanFallbackChoice,
  cleanFailoverPref = '',
  onAllSourcesFailed,
  sources = [],
  partnerReaction = null,
  partnerBuffering = false,
  partnerView = null,
  soloWaiting = false,
  solo = false,
  soloResumeTime = 0,
  onCopyInvite,
  onReaction,
  onEvent,
  onLocalTime,
  onHealth,
  onDiagnostic,
  onLocalSourceChange,
  onPresence,
}: PlayerProps) {
  const [prefs] = usePreferences()
  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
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
  /** 本次 loadSource 开始时间 / 是否已上报首帧 / 本次卡顿开始时间（用于真实账本与遥测）。 */
  const loadStartedAtRef = useRef(0)
  const startupReportedRef = useRef(false)
  const firstFrameAtRef = useRef(0)
  const confirmStartedAtRef = useRef(0)
  const confirmTimerRef = useRef<number | null>(null)
  const attemptFailureReportedRef = useRef(false)
  const waitStartedAtRef = useRef(0)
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
  const lastWaitingUserRef = useRef(false)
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
  // 播中卡住的三级兜底：6 秒提示 → 9 秒软重连（保缓冲）→ 15 秒换线。
  const stallSoftRef = useRef<number | null>(null)
  const stallSwapTimerRef = useRef<number | null>(null)
  /** 本片已经因为卡死自动换过几次线。上限 2 次：两条都慢就停手，来回跳比卡着更难受。 */
  const stallSwapsRef = useRef(0)
  /**
   * 三级兜底的装填函数。两条入口都要能起这套计时器：
   * 1) video 的 onWaiting（正常的「播着播着缓冲」）；
   * 2) 播放中的分片 fatal（hls.js 已经停加载，video 不一定会再触发 waiting，只等事件会一直没人救）。
   */
  const armStallRef = useRef<(() => void) | null>(null)
  const clearStall = () => {
    for (const ref of [stallTimerRef, stallSoftRef, stallSwapTimerRef]) {
      if (ref.current !== null) {
        window.clearTimeout(ref.current)
        ref.current = null
      }
    }
    setStallTip(false)
  }
  // 首帧还没到就点了播放：记下意图，等 canplay 自动起播，别再让用户点第二下（第二下会落成暂停）。
  const [centerPending, setCenterPending] = useState(false)
  const [loadError, setLoadError] = useState('')
  const loadErrorRef = useRef('')
  useEffect(() => {
    loadErrorRef.current = loadError
  }, [loadError])
  /** 报错态下已经试过「自己活过来就接上」的次数，避免反复抢跑 */
  const healRetryRef = useRef(0)
  // 片源加载态：readyState 迟迟不到 1 的时候，界面不能只留一块黑。
  // ready → 什么都没发生；loading → 1.5 秒还没首帧；stalled → 8 秒还没首帧。
  const [sourcePhase, setSourcePhase] = useState<'ready' | 'loading' | 'stalled'>('ready')
  /** 本机每次 loadSource 递增：本地自动换线不经过房间 state.url，也要重新武装 8 秒首帧超时。 */
  const [loadEpoch, setLoadEpoch] = useState(0)
  /** 自动换线试完仍失败时，错误卡逐条列出每条线路的失败原因。 */
  const [finalAttempts, setFinalAttempts] = useState<AutoAttempt[]>([])
  /** 进房等待首帧的秒数，直接写在加载态里 */
  const [sourcingSeconds, setSourcingSeconds] = useState(0)
  /** 本次进房已经自动换过一次线路，别在两条都慢的线上来回弹 */
  // 已因「8 秒没首帧」自动换过的线路。同一线路不重复换，整体最多三次，
  // 避免两条死线来回跳；换片后新线路仍能享受自动换线。
  const autoSwappedLinesRef = useRef<Set<string>>(new Set())
  /** 本轮进房已经自动换线几次（三条自动路径共用），以及已经试过的片源 id。 */
  const autoSwapUsedRef = useRef(0)
  const triedSourceIdsRef = useRef<Set<string>>(new Set())
  /** 本轮自动换线已经失败的线路与原因，按尝试顺序累积，全失败时原样给错误卡。 */
  const autoAttemptsRef = useRef<AutoAttempt[]>([])
  /** 首线等首帧时提前探活成功的备用线：8 秒换线直接用，不再盲选。 */
  const warmVerifiedRef = useRef<Set<string>>(new Set())
  /** 2 秒预热阶段已经用隐藏 video 真拿到首帧的候选；8 秒换线时可直接切过去，不再额外等预检。 */
  const warmFirstFrameRef = useRef<Set<string>>(new Set())
  const warmProbeAbortRef = useRef<AbortController | null>(null)
  /** 起播换线前的首帧预检控制器：换线加载/手动换片/卸载时立即取消，避免多余网络与幽灵回调。 */
  const preflightAbortRef = useRef<AbortController | null>(null)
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
  /** 自动换线提示要保留满 5 秒；播放成功只清旧失败横幅，不把“已自动换到 X”秒清掉。 */
  const swapNoticeActiveRef = useRef(false)
  const [swapNote, setSwapNote] = useState<{ filmId: string; text: string } | null>(null)
  const [remoteSeekNotice, setRemoteSeekNotice] = useState('')
  const remoteSeekTimerRef = useRef<number | null>(null)
  const lineName = (source: FilmSource) => source.name.split(' · ')[0]?.trim() || source.name
  const describeSwap = (from: FilmSource, to: FilmSource) => {
    const list = sourcesRef.current
    const index = list.findIndex(item => item.id === to.id)
    const step = index >= 0 && list.length > 1 ? `（${index + 1}/${list.length}）` : ''
    return `「${lineName(from)}」没出帧，已自动换到「${lineName(to)}」${step}`
  }
  useEffect(() => {
    if (solo) return
    if (lastWaitingUserRef.current === needsGesture) return
    lastWaitingUserRef.current = needsGesture
    onPresenceRef.current?.({ waitingUser: needsGesture })
  }, [needsGesture, solo])
  const handleToolsPointerFocus = (event: ReactMouseEvent<HTMLDivElement>) => {
    // 鼠标点完工具条把焦点还给播放器：否则按钮继续持有焦点，下一次空格会触发按钮而不是暂停。
    // 键盘激活（detail=0）保留原焦点，Enter / Tab 的可达性不变。
    if (event.detail === 0) return
    shellRef.current?.focus({ preventScroll: true })
  }
  const clearFailoverNotice = () => {
    if (failoverNoticeTimerRef.current !== null) {
      window.clearTimeout(failoverNoticeTimerRef.current)
      failoverNoticeTimerRef.current = null
    }
    swapNoticeActiveRef.current = false
    setFailoverNotice('')
  }
  const showFailoverNotice = (message: string, ms = 5000) => {
    setFailoverNotice(message)
    swapNoticeActiveRef.current = /已自动换到|已切到该线|已切到备用源/.test(message)
    if (failoverNoticeTimerRef.current !== null) window.clearTimeout(failoverNoticeTimerRef.current)
    failoverNoticeTimerRef.current = window.setTimeout(() => {
      failoverNoticeTimerRef.current = null
      swapNoticeActiveRef.current = false
      setFailoverNotice('')
    }, ms)
  }
  const [qualityLevels, setQualityLevels] = useState<Array<{ index: number; label: string }>>([])
  const [qualityLevel, setQualityLevel] = useState(-1)
  const manualQualityRef = useRef(false)
  const [controlsVisible, setControlsVisible] = useState(true)
  const [controlsHovered, setControlsHovered] = useState(false)
  // 仅保留给旧客户端发来的 countdown 事件做兼容；新客户端不再显示倒计时。
  const [countdown, setCountdown] = useState<number | null>(null)
  // 本集自然播完：显示下一集卡片。用户拖回去或切集时自动收起。
  const [episodeEnded, setEpisodeEnded] = useState(false)
  const [autoNextLeft, setAutoNextLeft] = useState(0)
  const onNextEpisodeRef = useRef(onNextEpisode)
  const onSourceFallbackRef = useRef(onSourceFallback)
  const deferLineFailoverRef = useRef(deferLineFailover)
  const onLineFailureRef = useRef(onLineFailure)
  const onCleanFallbackChoiceRef = useRef(onCleanFallbackChoice)
  const cleanFailoverPrefRef = useRef(cleanFailoverPref)
  const onAllSourcesFailedRef = useRef(onAllSourcesFailed)
  useEffect(() => {
    onNextEpisodeRef.current = onNextEpisode
  }, [onNextEpisode])
  useEffect(() => {
    onSourceFallbackRef.current = onSourceFallback
  }, [onSourceFallback])
  useEffect(() => {
    deferLineFailoverRef.current = deferLineFailover
  }, [deferLineFailover])
  useEffect(() => {
    onLineFailureRef.current = onLineFailure
  }, [onLineFailure])
  useEffect(() => {
    onCleanFallbackChoiceRef.current = onCleanFallbackChoice
  }, [onCleanFallbackChoice])
  useEffect(() => {
    cleanFailoverPrefRef.current = cleanFailoverPref
  }, [cleanFailoverPref])
  useEffect(() => {
    onAllSourcesFailedRef.current = onAllSourcesFailed
  }, [onAllSourcesFailed])
  // 播完 5 秒自动下一集：只给房主看倒计时，加入者跟着房间状态走。
  useEffect(() => {
    if (!episodeEnded || !nextEpisodeLabel || !nextEpisodeAuto || !onNextEpisodeRef.current) {
      setAutoNextLeft(0)
      return
    }
    let left = 5
    setAutoNextLeft(left)
    const timer = window.setInterval(() => {
      left -= 1
      if (left <= 0) {
        window.clearInterval(timer)
        setAutoNextLeft(0)
        setEpisodeEnded(false)
        onNextEpisodeRef.current?.()
        return
      }
      setAutoNextLeft(left)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [episodeEnded, nextEpisodeLabel, nextEpisodeAuto])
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
  // 鼠标停在控制条上时不自动隐藏；ref 给事件回调读，state 触发计时器重排。
  const controlsHoveredRef = useRef(false)
  // 控制条隐藏时点画面只唤醒、不触发中央暂停键：同一次点按的合成 click 短暂屏蔽。
  const centerClickGuardRef = useRef(0)
  const countdownTimerRef = useRef<number | null>(null)
  const castNoticeTimerRef = useRef<number | null>(null)
  const castUnsubRef = useRef<(() => void) | null>(null)
  const castTimeoutRef = useRef<number | null>(null)
  const castAttemptRef = useRef(0)
  const castStateRef = useRef<'idle' | 'connecting' | 'connected'>('idle')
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
    reveal: () => undefined,
  })

  useEffect(() => {
    sourcesRef.current = sources
    // 片源清单后到：进房瞬间先用「房间里的临时源」顶上（没有线路身份、也没法换线），
    // 真实清单到了补一次重载，换线列表才不会一直是空的。已经出画的不打断。
    if (!sources.length || !state.url) return
    const current = currentSourceRef.current
    if (current && !String(current.id).startsWith('state-')) return
    const video = videoRef.current
    if (!video || video.readyState >= 2) return
    const match = resolveSource(sources, state)
    if (!match || String(match.id).startsWith('state-')) return
    // 用户选的 / 房间给的是哪条就播哪条；本机账本只用于真正失败后的换线，不能开局偷换线路。
    const preferred = match
    const key = `${preferred.id}:${preferred.url}`
    if (loadedKeyRef.current === key) return
    pendingTimeRef.current = Math.max(0, pendingTimeRef.current ?? video.currentTime)
    pendingSetAtRef.current = Date.now()
    void loadSourceRef.current(preferred, {
      resumeTime: pendingTimeRef.current ?? 0,
      play: pendingPlayRef.current,
      override: true,
    })
    // 只在「片源清单变了」或「房间换了片源」时补一次，不跟每 4 秒的位置心跳。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources, state.url])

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
      castAttemptRef.current += 1
      if (castTimeoutRef.current !== null) {
        window.clearTimeout(castTimeoutRef.current)
        castTimeoutRef.current = null
      }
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
        if (tag === 'BUTTON') {
          // Enter 始终交给按钮自己处理；空格只在播放器纯动作工具按钮上收敛为播放/暂停。
          // 菜单触发器、菜单项、表情选项与播放器外按钮仍保留原生空格激活。
          if (event.key === 'Enter') return
          const playerAction =
            event.key === ' ' && Boolean(target.closest('.player-tools .control-btn:not([aria-haspopup="true"])'))
          if (!playerAction) return
        }
      }
      if (!videoRef.current) return
      const actions = actionsRef.current
      let handled = true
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
          // 表情只出气泡，不把控制条叫出来打断沉浸。
          handled = false
          break
        case '2':
          event.preventDefault()
          actions.react('scared')
          // 表情只出气泡，不把控制条叫出来打断沉浸。
          handled = false
          break
        case '3':
          event.preventDefault()
          actions.react('heart')
          // 表情只出气泡，不把控制条叫出来打断沉浸。
          handled = false
          break
        default:
          handled = false
          break
      }
      // 播放/音量/全屏等键盘操作没有鼠标位移，把控制条唤回来让状态变化看得见。
      if (handled) actions.reveal()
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

  const clearPlaybackConfirm = () => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
    confirmStartedAtRef.current = 0
  }

  /**
   * 真实播放成功的唯一入口：客户端已经解码首帧，并且连续播放 >= 5 秒且未暂停/卡顿/致命错误。
   * 5 秒确认前不算成功，任何失败继续按 startup 失败口径记账。
   */
  const recordStartupOk = (source: FilmSource) => {
    if (startupReportedRef.current) return
    const lineId = cmsLineIdOf(source.id)
    if (!lineId) return
    startupReportedRef.current = true
    clearPlaybackConfirm()
    const now = Date.now()
    const ms = Math.max(0, (firstFrameAtRef.current || now) - loadStartedAtRef.current)
    const path = sourceRouteOf(source)
    const filmKey = cmsFilmKeyOf(liveStateRef.current.filmId)
    noteLinePlaybackOk(lineId, ms, path)
    if (filmKey) recordFilmLineAttempt(filmKey, lineId, { ok: true, ms, at: now })
    reportPlaybackEvent({ kind: 'startup', ok: true, lineId, sourceId: source.id, filmKey, confirmed: true, path, ms })
    reportHealth(source, true, { stage: 'ready' })
  }

  /** 播放真正开始后启动 5 秒连续播放确认；暂停/卡顿/seek/换源立即清零重来。 */
  const armPlaybackConfirm = (source: FilmSource | null) => {
    if (!source || startupReportedRef.current || failureDoneRef.current) return
    const video = videoRef.current
    if (!video || video.paused || video.readyState < 2) return
    if (confirmStartedAtRef.current) return
    confirmStartedAtRef.current = Date.now()
    const token = loadTokenRef.current
    const tick = () => {
      confirmTimerRef.current = null
      if (token !== loadTokenRef.current || failureDoneRef.current) return
      const live = videoRef.current
      if (!live || live.paused || live.readyState < 2) {
        clearPlaybackConfirm()
        return
      }
      if (Date.now() - confirmStartedAtRef.current >= PLAYBACK_SUCCESS_CONFIRM_MS) {
        recordStartupOk(source)
        return
      }
      confirmTimerRef.current = window.setTimeout(tick, 250)
    }
    confirmTimerRef.current = window.setTimeout(tick, PLAYBACK_SUCCESS_CONFIRM_MS)
  }

  /**
   * 一次片源尝试失败（未出首帧 / 播中 fatal / 预算耗尽）：写健康账本，并上报遥测。
   * 403/404/444 这类硬拒绝一次就锁 30 分钟；其余累计两次锁线。
   */
  const recordAttemptFailure = (source: FilmSource, reason: string, httpStatus?: number) => {
    const entry: AutoAttempt = { sourceId: source.id, name: source.name, reason: reason || '加载失败' }
    const existing = autoAttemptsRef.current.findIndex(item => item.sourceId === source.id)
    if (existing >= 0) autoAttemptsRef.current[existing] = entry
    else autoAttemptsRef.current.push(entry)
    const lineId = cmsLineIdOf(source.id)
    if (!lineId || attemptFailureReportedRef.current) return
    attemptFailureReportedRef.current = true
    const blocked =
      httpStatus === 401 || httpStatus === 403 || httpStatus === 404 || httpStatus === 410 || httpStatus === 444
    if (blocked) noteLineHardFail(lineId, `源站直接拒绝（${httpStatus}）`)
    else noteLinePlaybackFail(lineId, reason)
    const path = sourceRouteOf(source)
    const startedUp = startupReportedRef.current
    const filmKey = cmsFilmKeyOf(liveStateRef.current.filmId)
    if (filmKey) recordFilmLineAttempt(filmKey, lineId, { ok: false, reason: reason || '播放失败' })
    // 一次尝试只报一次首帧结果；已经 5 秒确认过的失败改记 fatal，未确认前一律算 startup 失败。
    reportPlaybackEvent({
      kind: startedUp ? 'fatal' : 'startup',
      ok: false,
      lineId,
      sourceId: source.id,
      filmKey,
      confirmed: false,
      path,
      ms: startedUp ? undefined : Math.max(0, Date.now() - loadStartedAtRef.current),
      reason,
      httpStatus,
    })
    startupReportedRef.current = true
  }

  /** 播放中卡顿恢复：累计卡顿时长写账本 + 上报；短暂 seek 抖动（<1.2 秒）不算。 */
  const finishStallReport = () => {
    const startedAt = waitStartedAtRef.current
    waitStartedAtRef.current = 0
    if (!startedAt) return
    const ms = Date.now() - startedAt
    if (ms < 1200) return
    const source = currentSourceRef.current
    if (!source) return
    const lineId = cmsLineIdOf(source.id)
    if (!lineId) return
    noteLinePlaybackStall(lineId, ms)
    reportPlaybackEvent({
      kind: 'rebuffer',
      ok: true,
      lineId,
      sourceId: source.id,
      path: sourceRouteOf(source),
      ms,
    })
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

  /**
   * 消耗一次自动换线预算。返回 false 表示预算用完，调用方必须停手报错。
   * 顺手把当前片源记进「试过」，让下一次挑线路时避开它。
   *
   * 两段预算分开算：
   * - 已经播起来了（currentTime > 0.5）：播中卡死，上限 2 次（跑长片时网络变差很常见，给两次机会）；
   * - 还在等首帧（currentTime ≈ 0）：进房阶段，上限 3 次。
   * 不分开的话，进房连换三条会把这台机器后面的播中兜底额度也烧光。
   */
  const takeAutoSwapBudget = (source: FilmSource): boolean => {
    triedSourceIdsRef.current.add(source.id)
    const video = videoRef.current
    const inPlayback = Boolean(video && video.currentTime > 0.5)
    if (inPlayback) {
      if (stallSwapsRef.current >= 2) return false
      stallSwapsRef.current += 1
      return true
    }
    // 起播阶段最多自动尝试 3 条线路（含当前这条）：每次失败前都先记进 autoAttemptsRef。
    if (autoAttemptsRef.current.length >= AUTO_SWAP_LIMIT) return false
    autoSwapUsedRef.current += 1
    return true
  }

  /** 自动换线只按账本/可用顺序；干净度不再阻断自动换线（CMS 水印常态，先保证能播）。 */
  const shouldAskCleanFallback = (_from: FilmSource, _next: FilmSource): boolean => false

  const finalizeAllFailures = (source: FilmSource, fallbackReason: string) => {
    clearPlaybackConfirm()
    clearStall()
    clearRetry()
    const attempts: AutoAttempt[] = autoAttemptsRef.current.length
      ? autoAttemptsRef.current.map(item => ({ ...item }))
      : [{ sourceId: source.id, name: source.name, reason: fallbackReason || '线路加载失败' }]
    const detail = attempts
      .map(item => `${item.name.split(' · ')[0]?.trim() || item.name}（${item.reason}）`)
      .join('；')
    const summary = attempts.length > 1
      ? `已自动尝试 ${attempts.length} 条线路：${detail}`
      : `线路没连上：${detail}`
    setFinalAttempts(attempts)
    setNeedsGesture(false)
    setPlaying(false)
    setBuffering(false)
    setSourcePhase('stalled')
    setLoadError(summary)
    setStage(attempts.length > 1 ? '所有线路都没连上' : '线路加载失败')
    clearFailoverNotice()
    onPresenceRef.current?.({
      ready: false,
      buffering: false,
      filmId: state.filmId,
      sourceId: source.id,
    })
    onAllSourcesFailedRef.current?.(summary, attempts)
  }

  /** 真正切到备用线路：唯一消耗自动换线预算并触发 loadSource / 房间换源的入口。 */
  const applyFailoverNext = (
    source: FilmSource,
    next: FilmSource,
    diagnostic: Diagnostic,
    resumeTime: number,
    shouldPlay: boolean,
  ) => {
    if (!takeAutoSwapBudget(source)) {
      finalizeAllFailures(source, '自动换线次数已用完')
      return
    }
    // 人刚点过切线路：如果新线路只在这台设备不通，别偷偷留在老线路上。
    // 让房间一起切到备用源，两端继续看同一条；否则 TA 在新线路、你在老线路，
    // 表现就是「对方切了、我这边没切」。
    if (state.event === 'sourceChange' && onSourceFallbackRef.current) {
      setSourcePhase('loading')
      setLoadError('')
      setSwapNote({ filmId: state.filmId, text: describeSwap(source, next) })
      showFailoverNotice(`当前线路没加载成功，已切到备用源「${lineName(next)}」；原因：你这台设备加载失败`, 7000)
      onSourceFallbackRef.current(next)
      return
    }
    setSourcePhase('loading')
    setLoadError('')
    setSwapNote({ filmId: state.filmId, text: describeSwap(source, next) })
    const timeoutSwap = diagnostic.stage === '首帧超时' || /8 秒未出首帧/.test(diagnostic.reason || '')
    showFailoverNotice(
      timeoutSwap
        ? `「${lineName(source)}」8 秒没出帧，已自动换到「${lineName(next)}」；原因：${diagnostic.reason || '首帧超时'}`
        : `当前线路没加载成功，已切到备用源「${lineName(next)}」；原因：${diagnostic.reason || '加载失败'}`,
      5000,
    )
    pendingTimeRef.current = Math.max(0, resumeTime)
    pendingSetAtRef.current = Date.now()
    pendingPlayRef.current = shouldPlay
    failureDoneRef.current = false
    void loadSourceRef.current(next, { resumeTime, play: shouldPlay, override: true })
  }

  /**
   * 1.9.24 起播换线预检：目标线失败后，不再盲选下一条再干等 8 秒。
   * 对预算内剩余候选（最多 2 条，保持整轮最多 3 条线路）并发挂 1px 隐藏 video 拉真实首帧，
   * 谁先出帧就取消其余探测并加载谁；全部拿不到首帧时把预检结果并入尝试清单，明确报全失败。
   */
  const startPreflightFailover = (
    source: FilmSource,
    candidates: FilmSource[],
    diagnostic: Diagnostic,
    resumeTime: number,
    shouldPlay: boolean,
  ) => {
    preflightAbortRef.current?.abort()
    const controller = new AbortController()
    preflightAbortRef.current = controller
    const tokenAtStart = loadTokenRef.current
    clearRetry()
    destroyHls()
    warmProbeAbortRef.current?.abort()
    warmProbeAbortRef.current = null
    warmVerifiedRef.current.clear()
    warmFirstFrameRef.current.clear()
    setSourcePhase('loading')
    setLoadError('')
    setSourcingSeconds(0)
    setStage(`并发预检备用线路（${candidates.length} 条）`)
    setSwapNote({ filmId: state.filmId, text: `当前线路失败，正在预检 ${candidates.length} 条备用线路…` })
    setLoadEpoch(value => value + 1)
    const probeFilmKey = cmsFilmKeyOf(liveStateRef.current.filmId) || state.filmId
    void (async () => {
      let winner: FilmSource | undefined
      const probeResults = await Promise.all(
        candidates.map(async candidate => {
          const lineId = cmsLineIdOf(candidate.id) || candidate.id
          const result = await probeCmsFirstFrame(
            probeFilmKey,
            lineId,
            { name: candidate.name, url: candidate.url, direct: true },
            controller.signal,
            4000,
          ).catch(() => ({ ok: false as const, reason: '探测组件异常', ms: 0 }))
          if (result.ok && !winner && !controller.signal.aborted) {
            winner = candidate
            const realFilmKey = cmsFilmKeyOf(liveStateRef.current.filmId)
            if (realFilmKey) {
              try {
                recordFilmLineFirstFrame(realFilmKey, lineId, result.ms)
              } catch {
                // 首帧证据只是优化，本地存储失败不阻断换线
              }
            }
            controller.abort()
          }
          return { candidate, result }
        }),
      )
      if (preflightAbortRef.current === controller) preflightAbortRef.current = null
      if (!winner && controller.signal.aborted) return
      if (loadTokenRef.current !== tokenAtStart) return
      if (winner) {
        applyFailoverNext(source, winner, diagnostic, resumeTime, shouldPlay)
        return
      }
      for (const item of probeResults) {
        if (autoAttemptsRef.current.some(entry => entry.sourceId === item.candidate.id)) continue
        const reason = item.result.ok ? '已取消' : item.result.reason || '未出首帧'
        autoAttemptsRef.current.push({
          sourceId: item.candidate.id,
          name: item.candidate.name,
          reason: `首帧预检未通过：${reason}`,
        })
      }
      finalizeAllFailures(source, diagnostic.reason || '线路加载失败')
    })()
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
    recordAttemptFailure(source, diagnostic.reason, diagnostic.httpStatus)

    // P0-4：双人房非房主端不自行换线，失败先上报房间，由房主统一决定；否则两端各换各的必然分叉。
    if (deferLineFailoverRef.current && onLineFailureRef.current) {
      onLineFailureRef.current(diagnostic.reason || '线路加载失败', source.id)
      setSourcePhase('loading')
      setSwapNote({ filmId: state.filmId, text: '已上报房间，等待两边一起换线…' })
      showFailoverNotice('这条线路在你这台设备没加载成功，正在等房间统一换线', 7000)
      return
    }

    const video = videoRef.current
    const list = sourcesRef.current
    // 试过的线路排后面；预算用完就彻底停手，绝不无限轮询。起播探活成功的线优先。
    if (!prefsRef.current.autoFailover) {
      finalizeAllFailures(source, diagnostic.reason || '线路加载失败（自动换线已关闭）')
      return
    }
    const filmKey = cmsFilmKeyOf(liveStateRef.current.filmId)
    const next = pickFallbackSource(source, list, triedSourceIdsRef.current, warmVerifiedRef.current, filmKey)
    if (next && shouldAskCleanFallback(source, next)) {
      setSourcePhase('ready')
      setSwapNote({ filmId: state.filmId, text: '没有已验证干净的备用线路：首帧可能含水印，换线还是继续' })
      showFailoverNotice('没有已验证干净的备用线路，首帧可能含水印：已停下等你选择换线或继续', 9000)
      onCleanFallbackChoiceRef.current?.(source, next)
      return
    }
    const resumeTime = pendingTimeRef.current ?? (video?.currentTime ?? state.time)
    const shouldPlay = pendingPlayRef.current || Boolean(video && !video.paused)
    const startupFailure = !startupReportedRef.current && !(video && video.currentTime > 0.5)
    const remainingSlots = Math.max(0, AUTO_SWAP_LIMIT - autoAttemptsRef.current.length)
    const preflightCandidates =
      next && startupFailure && remainingSlots > 0
        ? pickPreflightCandidates(source, list, triedSourceIdsRef.current, filmKey, remainingSlots)
        : []
    if (preflightCandidates.length > 0) {
      // 2 秒预热阶段已经拿到真实首帧的候选：8 秒到点直接切，不额外消耗 4 秒预检窗口。
      const warmWinner = preflightCandidates.find(candidate => warmFirstFrameRef.current.has(candidate.id))
      if (warmWinner) {
        applyFailoverNext(source, warmWinner, diagnostic, resumeTime, shouldPlay)
        return
      }
      startPreflightFailover(source, preflightCandidates, diagnostic, resumeTime, shouldPlay)
      return
    }

    if (next) {
      applyFailoverNext(source, next, diagnostic, resumeTime, shouldPlay)
      return
    }

    // 只剩一条线，或者自动换线尝试 3 条都失败：错误卡逐条列明每条原因。
    finalizeAllFailures(source, diagnostic.reason || '线路加载失败')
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
  const directTriedRef = useRef<Set<string>>(new Set())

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
    // 记下原始直连地址：站内代理是固定出口 IP，被源站风控时还要回头看它。
    void loadSourceRef.current(
      { ...source, url: proxyUrl, directUrl: source.url, route: 'proxy' },
      { resumeTime, play: shouldPlay, isRetry: true },
    )
    return true
  }

  // retryViaProxy 的反向：代理被拒时回试一次原始直连。
  // 实测同一部片：源站对 CF 出口 IP 返回 444，对家庭宽带直连 200。代理不是万能通道。
  const retryViaDirect = (source: FilmSource): boolean => {
    const direct = source.directUrl
    if (!direct || direct === source.url) return false
    // 这条直连刚失败过（proxyTriedRef 记着它），回试只是白打一次注定失败的请求。
    if (proxyTriedRef.current.has(`${source.id}:${direct}`)) return false
    // https 页面加载 http 流会被浏览器当混合内容拦掉，这种回退没有意义。
    if (window.location.protocol === 'https:' && !/^https:\/\//i.test(direct)) return false
    const key = `${source.id}:${source.url}:direct`
    if (directTriedRef.current.has(key)) return false
    directTriedRef.current.add(key)
    const video = videoRef.current
    const resumeTime = pendingTimeRef.current ?? (video?.currentTime ?? state.time)
    const shouldPlay = pendingPlayRef.current || Boolean(video && !video.paused)
    setStage('代理被源站拒绝 · 改回直连')
    pendingTimeRef.current = Math.max(0, resumeTime)
    pendingSetAtRef.current = Date.now()
    pendingPlayRef.current = shouldPlay
    void loadSourceRef.current(
      { ...source, url: direct, directUrl: undefined, route: 'direct', proxyUrl: source.proxyUrl ?? source.url },
      { resumeTime, play: shouldPlay, isRetry: true },
    )
    return true
  }

  const handleHlsError = (source: FilmSource, data: HlsErrorData) => {
    if (!data.fatal) return
    const diagnostic = describeHlsError(data)
    pushDiagnostic(source, diagnostic)

    // 解码/编码错误直接收口到统一换源状态机，不在坏线上原地循环 recover。
    if (diagnostic.mediaError) {
      failover(source, diagnostic)
      return
    }

    const status = diagnostic.httpStatus
    const blocked =
      status === 401 || status === 403 || status === 404 || status === 410 || status === 444

    // 分片级错误一律不走代理。能播到中途就说明分片域名的 CORS 是通的，换出口只会把同一份
    // 请求交给更容易被源站风控的 IP（实测：源站对 CF 出口 444、对家宽直连 200）。
    // 这里只做「同一通道重试 or 换线」，绝不整条重载成代理地址。
    if (data.frag) {
      // 单片挂不判死（源站偶发删片）；真正换线时由 failover 统一记一次失败，
      // 避免这里先记一次、failover 再记一次导致一次错误直接锁线。
      // 播放中（已经出过画）的分片失败，绝不重建播放器：
      // scheduleRetry 会 destroyHls + 重新 loadSource，等于把仅剩的缓冲清零、画面跳回 0:00，
      // 还要再等一次 manifest 超时（实测端到端拖到 59 秒才换线，用户看到的是黑屏一分钟）。
      // 这里只让 hls.js 自己续上；真下不来时 video 会进 waiting，交给三级兜底（6/9/15 秒）接管。
      const live = videoRef.current
      const alreadyPlaying = (live?.currentTime ?? 0) > 1
      if (alreadyPlaying && !blocked) {
        const hls = hlsRef.current
        if (hls) {
          try {
            hls.startLoad()
          } catch {
            // startLoad 失败就交给 waiting 兜底，不在这里硬换线
          }
        }
        setStage(`分片重试 · ${diagnostic.stage}`)
        // hls.js 收到 fatal 后会自己 stopLoad，video 不一定再触发 waiting。
        // 只等事件的话这条路径会一直没人救（实测预览环境 100 秒不动），所以这里主动装填兜底。
        armStallRef.current?.()
        return
      }
      // 起播阶段分片 fatal 直接统一换源：已失败线路排除，最多 3 条。
      failover(source, diagnostic)
      return
    }

    // manifest / level 级硬拒绝：可能是防盗链或 CORS，代理是另一条出口，值得试一次；
    // 代理也拒才判死刑——重试三轮只会让人干等十几秒。
    if (blocked) {
      if (retryViaProxy(source)) return
      if (retryViaDirect(source)) return
      // 两条路径都被拒：交给 failover 统一记账（403/444 会锁 30 分钟）与换线。
      failover(source, diagnostic)
      return
    }

    // HTTP 错误已由上面的 blocked / 代理回退处理；这里只剩无状态码的纯网络错误，才允许同线短重试。
    if (diagnostic.retryable && !status) {
      scheduleRetry(source, diagnostic)
      return
    }
    // 非分片、非 4xx、又不可重试：典型是 manifest 被 CORS 拦住（状态码 0），换代理再试一次。
    if (retryViaProxy(source)) return
    if (retryViaDirect(source)) return
    failover(source, diagnostic)
  }

  const loadSource = async (source: FilmSource, options: LoadOptions = {}) => {
    const video = videoRef.current
    if (!video) return
    clearRetry()
    destroyHls()
    preflightAbortRef.current?.abort()
    preflightAbortRef.current = null
    warmProbeAbortRef.current?.abort()
    warmProbeAbortRef.current = null
    warmVerifiedRef.current.clear()
    warmFirstFrameRef.current.clear()
    failureDoneRef.current = false
    reportedHealthRef.current = ''
    loadStartedAtRef.current = Date.now()
    startupReportedRef.current = false
    firstFrameAtRef.current = 0
    clearPlaybackConfirm()
    attemptFailureReportedRef.current = false
    waitStartedAtRef.current = 0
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
    setSourcePhase('loading')
    setLoadEpoch(value => value + 1)
    setStage('检测片源')
    setDiagnostics([])
    setQualityLevels([])
    setQualityLevel(-1)
    setBuffering(false)
    // 换源必须把上一轮的卡死兜底计时器一起清掉，否则 15 秒那一枪会打到新源头上。
    clearStall()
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
        // 采集站码率普遍 2–6 Mbps：一次要 60 秒缓冲就是 20–45 MB，弱网下先把带宽吃满，
        // 反而更容易卡。40 秒足够抗一次抖动，也不会把上行挤死。
        maxBufferLength: 40,
        maxMaxBufferLength: 90,
        // 卡顿 2 秒就降档，不等默认的 4 秒——双人看片时 4 秒已经算「卡住了」。
        maxStarvationDelay: 2,
        // 起播带宽按 800kbps 估：默认 500k 会把首档压得太低，出画后频繁升档反而更抖。
        abrEwmaDefaultEstimate: 800_000,
        capLevelToPlayerSize: true,
        // 最低码率先出画：高码率档的首帧要多等好几秒，先给画面再谈清晰度。
        startLevel: 0,
        // 分片重试收紧：聚合源单片 600–700KB，默认「6 次 × 1s 起步」会把「这片下不来」
        // 拖成十几秒黑屏。4 次、500ms 起步，失败就交给换线。
        fragLoadingMaxRetry: 4,
        fragLoadingRetryDelay: 500,
        // manifest 只给 2 次：拿不到清单就是这条线路不通，多试无益。
        manifestLoadingMaxRetry: 2,
      })
      hlsRef.current = hls
      hls.on(HlsClass.Events.MANIFEST_LOADING, () => setStage('Manifest 加载中'))
      hls.on(HlsClass.Events.MANIFEST_LOADED, () => setStage('Manifest 已加载'))
      hls.on(HlsClass.Events.LEVEL_LOADING, () => setStage('Playlist 加载中'))
      hls.on(HlsClass.Events.LEVEL_LOADED, () => setStage('Playlist 已加载'))
      // FRAG 事件每个分片都会触发，播放中持续 setState 只会白烧渲染；加载态看 Manifest / Playlist 足够。
      hls.on(HlsClass.Events.MANIFEST_PARSED, () => {
        const levels = hls.levels ?? []
        setQualityLevels(
          levels.map((level, index) => ({
            index,
            label: level.height ? `${level.height}p` : `${Math.round((level.bitrate || 0) / 1000)}k`,
          })),
        )
        // 画质偏好：开启时优先最高档；用户还没手动选清晰度才接管。
        if (prefsRef.current.preferHighQuality && levels.length > 1 && !manualQualityRef.current) {
          const highest = levels.length - 1
          hls.startLevel = highest
          hls.currentLevel = highest
          setQualityLevel(highest)
        } else {
          setQualityLevel(hls.currentLevel ?? -1)
        }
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

  // 换片/换集才重置「卡死自动换线」额度；同一条片内部换线继续累加，封顶 2 次。
  // 绝对不能依赖 state.url：换线本身就会改 url，那样每换一次额度就归零，
  // 上限形同虚设，全线路不通的机器会永远在「正在切换」里循环（1.3.49 修的就是这个）。
  useEffect(() => {
    stallSwapsRef.current = 0
    autoSwapUsedRef.current = 0
    triedSourceIdsRef.current.clear()
    autoSwappedLinesRef.current.clear()
    autoAttemptsRef.current = []
    warmFirstFrameRef.current.clear()
    warmVerifiedRef.current.clear()
    setFinalAttempts([])
  }, [state.filmId, episodeLabel])

  useEffect(
    () => () => {
      preflightAbortRef.current?.abort()
      preflightAbortRef.current = null
    },
    [],
  )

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

  /**
   * 本机开始播放后是否该广播 play。
   * 房间已经是播放态时，本机只是在跟随（后加入、换线重试、自动起播）：
   * 此时广播本地 currentTime 会把另一端正在看的进度做成新的 play 覆盖掉。
   * 只有房间状态本身是暂停，才允许把本机起播写成新一轮共享播放起点。
   */
  const announceLocalPlay = (video: HTMLVideoElement) => {
    if (!liveStateRef.current.paused) return
    emit('play', video.currentTime, false, true)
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
        announceLocalPlay(video)
      })
      .catch(() => setNeedsGesture(true))
  }

  const revealControls = () => {
    setControlsVisible(true)
    if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current)
    if (playing && !buffering && !reactionOpen && !menu && !controlsHoveredRef.current) {
      controlsTimerRef.current = window.setTimeout(() => setControlsVisible(false), CONTROLS_HIDE_MS)
    }
  }

  const setControlsHover = (hovered: boolean, pointerType: string) => {
    if (pointerType !== 'mouse' && pointerType !== 'pen') return
    controlsHoveredRef.current = hovered
    setControlsHovered(hovered)
    if (hovered && controlsTimerRef.current !== null) {
      window.clearTimeout(controlsTimerRef.current)
      controlsTimerRef.current = null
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

  const clearCastTimer = () => {
    if (castTimeoutRef.current !== null) {
      window.clearTimeout(castTimeoutRef.current)
      castTimeoutRef.current = null
    }
  }

  const setCastPhase = (next: 'idle' | 'connecting' | 'connected') => {
    castStateRef.current = next
    setCastState(next)
  }

  const stopCastAttempt = () => {
    castAttemptRef.current += 1
    clearCastTimer()
    castUnsubRef.current?.()
    castUnsubRef.current = null
  }

  // 失败、超时或取消都回到空闲态：清掉状态条与按钮高亮，恢复本机声音。
  const resetCastIdle = (notice: string) => {
    stopCastAttempt()
    castWasConnectedRef.current = false
    restoreCastAudio()
    setCastPhase('idle')
    if (notice) showCastNotice(notice)
  }

  const cancelCast = () => {
    resetCastIdle('已取消投屏。')
  }

  const armCastTimeout = (attempt: number) => {
    clearCastTimer()
    castTimeoutRef.current = window.setTimeout(() => {
      castTimeoutRef.current = null
      if (castAttemptRef.current !== attempt) return
      resetCastIdle(CAST_TIMEOUT_NOTICE)
    }, CAST_CONNECT_TIMEOUT_MS)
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
      const onConnect = () => {
        clearCastTimer()
        castWasConnectedRef.current = true
        setCastPhase('connected')
        showCastNotice('已投到电视')
      }
      const onDisconnect = () => {
        const wasConnected = castWasConnectedRef.current || castStateRef.current === 'connected'
        clearCastTimer()
        castWasConnectedRef.current = false
        restoreCastAudio()
        setCastPhase('idle')
        if (wasConnected) showCastNotice('投屏已断开')
      }
      remote.addEventListener('connect', onConnect)
      remote.addEventListener('disconnect', onDisconnect)
      if (remote.state === 'connected') {
        castWasConnectedRef.current = true
        setCastPhase('connected')
      }
      return () => {
        remote.removeEventListener('connect', onConnect)
        remote.removeEventListener('disconnect', onDisconnect)
      }
    }

    if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
      setCastSupported(true)
      const onState = () => {
        const connected = Boolean(video.webkitCurrentPlaybackTargetIsWireless)
        clearCastTimer()
        if (connected) {
          castWasConnectedRef.current = true
          setCastPhase('connected')
          showCastNotice('已投到电视')
          return
        }
        const wasConnected = castWasConnectedRef.current || castStateRef.current === 'connected'
        castWasConnectedRef.current = false
        setCastPhase('idle')
        if (wasConnected) showCastNotice('投屏已断开')
      }
      video.addEventListener('webkitplaybacktargetstatechanged', onState)
      if (video.webkitCurrentPlaybackTargetIsWireless) {
        castWasConnectedRef.current = true
        setCastPhase('connected')
      }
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
        .then(() => announceLocalPlay(video))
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
    if (solo) return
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
    if (solo || !partnerReaction || partnerReaction.id === lastPartnerReactionRef.current) return
    lastPartnerReactionRef.current = partnerReaction.id
    pushFloatingReaction({
      ...partnerReaction,
      label: reactionLabel(partnerReaction.kind),
      side: 'partner',
    })
    // 对端表情只在本机渲染，不写 D1、不计数、不补发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partnerReaction, solo])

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
    if (playing && !buffering && !reactionOpen && !menu && !controlsHovered) {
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
  }, [playing, buffering, state.url, reactionOpen, menu, controlsHovered])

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
          video.readyState >= 2 &&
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
    if (solo || !video || !state.url) return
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
  }, [partnerBuffering, state.url, solo])
  useEffect(() => {
    const video = videoRef.current
    if (!video || !state.url) {
      loadedKeyRef.current = ''
      currentSourceRef.current = null
      overrideSourceRef.current = null
      lastRoomSourceKeyRef.current = ''
      setEpisodeEnded(false)
      return
    }

    const roomKey = `${state.filmId}|${state.sourceId}|${state.url}`
    const explicitSourceEvent = state.event === 'load' || state.event === 'sourceChange'
    const roomSourceChanged = roomKey !== lastRoomSourceKeyRef.current

    // 对方或本机只发 play/pause/seek/tick/playbackRate 时，不重新加载片源。
    if (!explicitSourceEvent && !roomSourceChanged) return

    lastRoomSourceKeyRef.current = roomKey
    overrideSourceRef.current = null
    setEpisodeEnded(false)

    const resolved = resolveSource(sourcesRef.current, state)
    if (!resolved) return
    // 房间给的那条在本机不通/没测过，就起本机账本里能放的那条（不回写房间共享状态）。
    // 但「切线路」是人明确点的：本机账本里没有这条（没测过）时必须照办，
    // 否则本机会偷偷留在老线路上——表现就是对方换了源、自己这边一动不动。
    // 进房首播严格使用选中/房间共享的线路；只有真失败才走 failover，不再开局按本机账本偷换。
    const source = resolved
    const key = `${source.id}:${source.url}`

    // 显式重新加载同一片源：只应用共享时间/播放意图，不销毁 HLS。
    if (loadedKeyRef.current === key) {
      lastSeqRef.current = state.seq
      lastRemoteActorRef.current = state.by
      applyingUntilRef.current = Date.now() + 1600
      const resumeTime = state.event === 'load' ? 0 : Math.max(0, roomLiveTime(state))
      pendingTimeRef.current = resumeTime
      pendingSetAtRef.current = Date.now()
      pendingPlayRef.current = !state.paused
      setNeedsGesture(false)
      setCurrentTime(resumeTime)
      if (Number.isFinite(video.duration)) {
        video.currentTime = Math.min(resumeTime, video.duration)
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
    const resumeTime = state.event === 'load' ? 0 : Math.max(0, roomLiveTime(state))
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

  // 每 10 分钟给「锁着 / 没记录」的线路补一次实测：通了立刻解锁并接上，不通继续锁。
  // 只在暂停或报错时跑——正在看的时候不抢带宽，稳定性优先于「随时最新」。
  useEffect(() => {
    if (!state.url) return
    let cancelled = false
    const refresh = async () => {
      if (document.visibilityState !== 'visible') return
      const video = videoRef.current
      if (!video) return
      const playingFine = !video.paused && video.readyState >= 3 && !loadErrorRef.current
      if (playingFine) return
      const targets = sourcesRef.current
        .filter(item => {
          const lineId = cmsLineIdOf(item.id)
          if (!lineId) return false
          return isLineLocked(lineId) || !lineHealthOf(lineId)
        })
        .slice(0, 3)
      for (const item of targets) {
        if (cancelled) return
        const lineId = cmsLineIdOf(item.id)
        if (!lineId) continue
        const target = sourceProbeTarget(item)
        if (!target) continue
        const key = `${lineId}|${item.url}|${item.route ?? ''}`
        // 这一轮补测就是为了拿到此刻的新结果，不能直接读旧缓存。
        clearLineSpeed(key)
        const speed = await probeLine(key, target, 4000)
        if (cancelled) return
        noteLineResult(lineId, speed)
      }
      // 报错态：账本里出现了能放的线，就直接接上，别让用户盯着错误面板自己点。
      if (!cancelled && loadErrorRef.current && healRetryRef.current < 3) {
        const healed = pickLocalBest(sourcesRef.current, currentSourceRef.current?.id)
        if (!healed) return
        healRetryRef.current += 1
        showFailoverNotice(`原因：当前线路失败，探活确认「${lineName(healed)}」可播；已切到该线`, 5000)
        const at = Math.max(0, video.currentTime || pendingTimeRef.current || 0)
        pendingTimeRef.current = at
        pendingSetAtRef.current = Date.now()
        pendingPlayRef.current = true
        void loadSourceRef.current(healed, { resumeTime: at, play: true, override: true })
      }
    }
    const timer = window.setInterval(() => void refresh(), 10 * 60 * 1000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.url])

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
      const reloadTime = state.event === 'load' ? 0 : Math.max(0, roomLiveTime(state))
      pendingTimeRef.current = reloadTime
      pendingSetAtRef.current = Date.now()
      pendingPlayRef.current = !state.paused
      video.pause()
      if (Number.isFinite(video.duration)) video.currentTime = Math.min(reloadTime, video.duration)
      setCurrentTime(reloadTime)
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

    const liveTarget = Math.min(video.duration, state.paused ? target : roomLiveTime(state))

    if (video.readyState < 1) {
      pendingTimeRef.current = liveTarget
      pendingSetAtRef.current = Date.now()
      pendingPlayRef.current = !state.paused
      return
    }

    if (state.event === 'tick') {
      // 本机刚主动操作过，别被对端在途的旧心跳拽回去；缓冲期结束后以对端时钟为准。
      if (Date.now() < localIntentUntilRef.current) return
      if (!video.paused) {
        // 心跳只负责把落后的一端向前补，不把正在本机播放的画面往回拽：
        // 两端都发心跳时，领先端的心跳会让落后端追上，落后端的心跳被领先端忽略。
        if (liveTarget - video.currentTime > 0.75) {
          video.currentTime = liveTarget
          setCurrentTime(liveTarget)
        }
        return
      }
      // 本机被动暂停（切后台 / 来电 / 系统中断），对端还在放：直接追上去接着放。
      // 三条护栏：用户自己按的暂停不抢；页面还在后台不抢（否则会在微信里自己响）；对端也停了不抢。
      if (
        !state.paused &&
        !userPausedRef.current &&
        document.visibilityState === 'visible' &&
        liveTarget - video.currentTime > 1.5
      ) {
        video.currentTime = liveTarget
        setCurrentTime(liveTarget)
        localIntentUntilRef.current = Date.now() + 800
        void video.play().catch(() => setNeedsGesture(true))
      }
      return
    }

    if (state.event === 'seek') {
      setRemoteSeekNotice(`TA 拖到了 ${formatTime(target)}`)
      if (remoteSeekTimerRef.current !== null) window.clearTimeout(remoteSeekTimerRef.current)
      remoteSeekTimerRef.current = window.setTimeout(() => setRemoteSeekNotice(''), 3200)
    }

    if (state.event === 'pause') {
      video.pause()
      if (Math.abs(video.currentTime - state.time) > 0.4) video.currentTime = state.time
      setCurrentTime(state.time)
      return
    }

    if (Math.abs(video.currentTime - liveTarget) > 0.4) {
      video.currentTime = liveTarget
      setCurrentTime(liveTarget)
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
      for (const ref of [stallTimerRef, stallSoftRef, stallSwapTimerRef]) {
        if (ref.current !== null) {
          window.clearTimeout(ref.current)
          ref.current = null
        }
      }
      if (failoverNoticeTimerRef.current !== null) window.clearTimeout(failoverNoticeTimerRef.current)
      clearPlaybackConfirm()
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
    // 原生解码/网络/格式错误统一进入换源状态机，不再只在同一条坏线上重试。
    failover(source, diagnostic)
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
    if (!solo && soloWaiting && !soloDismissed) setSoloDismissedFor(state.url)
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
    // 首帧后连续播放满 5 秒才算真实成功；确认前不写观看进度，失败片不能污染「继续看」。
    if (startupReportedRef.current) onLocalTimeRef.current?.(committed, video.duration)
    emit('seek', committed, video.paused, true)
    reportPosition(true)
  }

  const handleTimeUpdate = () => {
    const video = videoRef.current
    if (!video) return
    if (scrubbing !== null) return
    if (Math.abs(video.currentTime - lastTimeUiRef.current) < 0.25) return
    lastTimeUiRef.current = video.currentTime
    if (startupReportedRef.current) onLocalTimeRef.current?.(video.currentTime, video.duration)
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
    if (video.readyState >= 2) {
      setSourcePhase('ready')
      setSourcingSeconds(0)
      return
    }
    setSourcePhase('loading')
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
    let warmTimer: number | undefined
    let warmController: AbortController | undefined
    const markReady = () => {
      window.clearTimeout(shortTimer)
      window.clearTimeout(longTimer)
      window.clearTimeout(autoTimer)
      window.clearTimeout(warmTimer)
      warmController?.abort()
      setSourcePhase('ready')
      setFinalAttempts([])
      setSourcingSeconds(0)
      setSwapNote(null)
    }
    shortTimer = window.setTimeout(() => {
      if (video.readyState < 2) setSourcePhase('loading')
    }, 1500)
    longTimer = window.setTimeout(() => {
      if (video.readyState < 2) setSourcePhase('stalled')
    }, 8000)
    // 首线 2 秒还没出首帧就先探活下一条候选（只拉清单+48KB，不抢首帧）。
    // 8 秒换线时直接落到已确认能出帧的线，把「盲换一条再等 8 秒」的 16 秒压到 10 秒内。
    warmTimer = window.setTimeout(() => {
      if (video.readyState >= 2) return
      const cur = currentSourceRef.current
      if (!cur) return
      const list = sourcesRef.current
      if (list.length < 2) return
      const tried = new Set(triedSourceIdsRef.current)
      tried.add(cur.id)
      const candidates: FilmSource[] = []
      const filmKey = cmsFilmKeyOf(liveStateRef.current.filmId)
      const first = pickFallbackSource(cur, list, tried, undefined, filmKey)
      if (first) candidates.push(first)
      if (first) {
        const second = pickFallbackSource(first, list, new Set([...tried, first.id]), undefined, filmKey)
        if (second && second.id !== first.id && second.id !== cur.id) candidates.push(second)
      }
      if (!candidates.length) return
      warmProbeAbortRef.current?.abort()
      warmController = new AbortController()
      warmProbeAbortRef.current = warmController
      for (const candidate of candidates) {
        const lineId = cmsLineIdOf(candidate.id)
        if (!lineId) continue
        void probeCmsFirstFrame(
          filmKey || liveStateRef.current.filmId,
          lineId,
          { name: candidate.name, url: candidate.url, direct: true },
          warmController.signal,
          3500,
        )
          .then(result => {
            if (warmController?.signal.aborted || !result.ok) return
            warmVerifiedRef.current.add(candidate.id)
            warmFirstFrameRef.current.add(candidate.id)
          })
          .catch(() => undefined)
      }
    }, 2000)
    // 8 秒没首帧 / 解码失败 / HTTP 错误全部收口到 failover 状态机：排除已失败线、最多 3 条、全失败明确报错。
    const current = currentSourceRef.current
    const lineId = current ? cmsLineIdOf(current.id) : null
    const swapKey = lineId || state.url
    if (autoSwappedLinesRef.current.size < MAX_STARTUP_LINES && !autoSwappedLinesRef.current.has(swapKey)) {
      autoTimer = window.setTimeout(() => {
        if (video.readyState >= 2 || autoSwappedLinesRef.current.size >= MAX_STARTUP_LINES) return
        if (autoSwappedLinesRef.current.has(swapKey)) return
        const cur = currentSourceRef.current
        if (!cur) return
        autoSwappedLinesRef.current.add(swapKey)
        setSourcingSeconds(0)
        window.clearTimeout(longTimer)
        // 统一走 failover：预算、已试线路、房间联动、全失败提示都只有这一处。
        failover(cur, { stage: '首帧超时', reason: '8 秒未出首帧', at: Date.now() })
      }, 8000)
    }
    video.addEventListener('loadedmetadata', markReady)
    video.addEventListener('loadeddata', markReady)
    video.addEventListener('canplay', markReady)
    return () => {
      window.clearTimeout(shortTimer)
      window.clearTimeout(longTimer)
      window.clearTimeout(autoTimer)
      window.clearTimeout(warmTimer)
      warmController?.abort()
      window.clearInterval(ticker)
      video.removeEventListener('loadedmetadata', markReady)
      video.removeEventListener('loadeddata', markReady)
      video.removeEventListener('canplay', markReady)
    }
    // failover 走当前渲染闭包；依赖只跟片源 URL/代际走，避免每次渲染重挂播放器。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.url, loadEpoch])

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
    // 连接中再点一次 = 取消当前投屏尝试，别让用户被“正在连接”锁住。
    if (castStateRef.current === 'connecting') {
      cancelCast()
      return
    }
    if (state.url.startsWith('blob:') || state.url.startsWith('data:')) {
      showCastNotice('本地文件只在当前设备上，电视打不开；换成在线片源再投。')
      return
    }

    const currentSrc = video.currentSrc || video.src
    if (currentSrc.startsWith('blob:') || hlsRef.current) {
      const attempt = castAttemptRef.current + 1
      castAttemptRef.current = attempt
      clearCastTimer()
      setCastPhase('connecting')
      armCastTimeout(attempt)
      try {
        await ensureGoogleCast()
        if (castAttemptRef.current !== attempt) return
        castUnsubRef.current?.()
        castUnsubRef.current = watchCastState(next => {
          if (castAttemptRef.current !== attempt) return
          if (next === 'connected') {
            clearCastTimer()
            castWasConnectedRef.current = true
            setCastPhase('connected')
            return
          }
          if (next === 'connecting') {
            armCastTimeout(attempt)
            setCastPhase('connecting')
            return
          }
          if (castWasConnectedRef.current) resetCastIdle('投屏已断开')
        })
        const castUrl = new URL(state.url, window.location.href).href
        await castHls(castUrl, {
          title: currentSourceRef.current?.name ?? state.title,
          currentTime: video.currentTime,
          autoplay: !video.paused,
        })
        if (castAttemptRef.current !== attempt) return
        clearCastTimer()
        castWasConnectedRef.current = true
        setCastPhase('connected')
        muteForCast()
        showCastNotice('已投到电视 · 本机静音，电视负责出声')
      } catch (error) {
        if (castAttemptRef.current !== attempt) return
        resetCastIdle(castErrorMessage(error))
      }
      return
    }

    const remote = video.remote
    if (remote && typeof remote.prompt === 'function') {
      const attempt = castAttemptRef.current + 1
      castAttemptRef.current = attempt
      clearCastTimer()
      setCastPhase('connecting')
      armCastTimeout(attempt)
      void remote
        .prompt()
        .then(() => {
          if (castAttemptRef.current !== attempt) return
          if (remote.state === 'connected') {
            clearCastTimer()
            castWasConnectedRef.current = true
            setCastPhase('connected')
            showCastNotice('已投到电视')
          } else if (remote.state !== 'connecting') {
            resetCastIdle('')
          }
        })
        .catch(error => {
          if (castAttemptRef.current !== attempt) return
          const name = error instanceof DOMException ? error.name : ''
          resetCastIdle(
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
    manualQualityRef.current = true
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
    if (startupReportedRef.current) onLocalTimeRef.current?.(next, video.duration)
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
    // 控制条原本隐藏：这次点按只负责唤醒，挡住同一次合成到中央播放键的 click。
    centerClickGuardRef.current = controlsVisible ? 0 : performance.now() + 450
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
    actionsRef.current = { toggle, seekBy, nudgeVolume, toggleMute, toggleFullscreen, react: sendReaction, reveal: revealControls }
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

  /**
   * 装填三级兜底：6 秒提示 → 9 秒软重连（保缓冲）→ 15 秒换线。
   * 幂等：已经有一轮在跑就不重复起。
   */
  const armStallFallback = () => {
    const video = videoRef.current
    if (!video || video.paused || stallTimerRef.current !== null) return
    stallTimerRef.current = window.setTimeout(() => {
      stallTimerRef.current = null
      setStallTip(true)
    }, 6000)
    // 9 秒还在转圈：先软重连（hls.startLoad 保留已缓冲内容），比重载整条便宜得多。
    stallSoftRef.current = window.setTimeout(() => {
      stallSoftRef.current = null
      const v = videoRef.current
      if (!v || v.paused || v.readyState >= 3) return
      setStage('还在缓冲 · 重连分片')
      setStallTip(true)
      try {
        hlsRef.current?.startLoad()
      } catch {
        // startLoad 在某些状态下会抛：交给 15 秒那级换线兜底。
      }
    }, 9000)
    // 15 秒还没动静：换线。每部片最多 2 次，且必须存在另一条候选线。
    stallSwapTimerRef.current = window.setTimeout(() => {
      stallSwapTimerRef.current = null
      const v = videoRef.current
      if (!v || v.paused || v.readyState >= 3) return
      const current = currentSourceRef.current
      if (!current || stallSwapsRef.current >= 2) return
      const filmKey = cmsFilmKeyOf(liveStateRef.current.filmId)
      const next = pickFallbackSource(current, sourcesRef.current, triedSourceIdsRef.current, undefined, filmKey)
      if (!next) return
      // 次数由 failover 里的 takeAutoSwapBudget 统一扣，避免两条路径各记一套把人算糊涂。
      failover(current, {
        stage: '播放中断',
        reason: `卡住 15 秒没恢复，换到「${next.name}」`,
        at: Date.now(),
      })
    }, 15000)
  }
  armStallRef.current = armStallFallback

  const progress = duration > 0 ? (scrubbing ?? currentTime) : 0
  // 暂停后拖动或方向键跳转时，浮层时间必须跟随真实 currentTime，不能停在暂停瞬间的旧值。
  const pauseShownAt = pauseNotice
    ? (!playing && Math.abs(currentTime - pauseNotice.time) > 0.05 ? currentTime : pauseNotice.time)
    : 0
  const isEmpty = !state.url
  const isLive = !Number.isFinite(duration)
  const sourceCount = Math.max(sources.length, 1)
  // 单人等待卡只在片源就绪后出现；它出现时不再叠「已暂停」小卡，同一时刻只留一个主状态。
  const showSoloWait =
    !solo &&
    !isEmpty &&
    !loadError &&
    soloWaiting &&
    !soloDismissed &&
    !playing &&
    sourcePhase === 'ready' &&
    duration > 0 &&
    (atHead || soloResumeTime >= 3)

  // TA 的位置：只用收到的绝对值 + CSS 过渡补间（不猜、不外推）。
  // 失效只对“TA 在播却没消息”生效——暂停时位置本来就不变，点不该消失。
  const partnerMark = (() => {
    if (solo || isLive || !partnerView) return null
    const raw = partnerView.time
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null
    if (partnerView.filmId && state.filmId && partnerView.filmId !== state.filmId) return null
    const total = duration > 0 ? duration : Number(partnerView.duration) || 0
    if (!(total > 0)) return null
    if (partnerView.playing !== false && nowTs > 0 && nowTs - partnerView.receivedAt > 12000) return null
    const clamped = Math.min(Math.max(raw, 0), total)
    const paused = partnerView.playing === false
    return {
      ratio: clamped / total,
      label: formatTime(clamped),
      paused,
      // 位置心跳 1.1s 一次、位置点过渡 0.9s，留出 2.5s 容差覆盖两者滞后；
      // 视觉同帧时降到 22% 透明度，别和本机播放头抢视线。
      together: !paused && Math.abs(clamped - progress) <= 2.5,
    }
  })()

  return (
    <div
      className={`player-shell${isEmpty ? ' is-empty' : ''}${!controlsVisible && !isEmpty ? ' is-controls-hidden' : ''}${sourcePhase !== 'ready' && !isEmpty ? ' is-sourcing' : ''}`}
      ref={shellRef}
      tabIndex={-1}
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
        onLoadedData={() => {
          if (!firstFrameAtRef.current) firstFrameAtRef.current = Date.now()
          setStage('首帧已解码')
        }}
        onPlay={() => {
          setPlaying(true)
          setEpisodeEnded(false)
          reportPosition(true)
        }}
        onPause={() => {
          setPlaying(false)
          clearPlaybackConfirm()
          waitStartedAtRef.current = 0
          clearStall()
          reportPosition(true)
        }}
        onSeeking={() => {
          if (!startupReportedRef.current) clearPlaybackConfirm()
        }}
        onWaiting={() => {
          setBuffering(true)
          if (!startupReportedRef.current) clearPlaybackConfirm()
          // 已经出过画、播放中再次卡住才开始计卡顿时长；起播/seek/暂停里的 waiting 不算。
          const liveVideo = videoRef.current
          if (
            liveVideo &&
            !liveVideo.paused &&
            liveVideo.currentTime > 0.5 &&
            startupReportedRef.current &&
            !waitStartedAtRef.current
          ) {
            waitStartedAtRef.current = Date.now()
          }
          // 已经在放的时候又卡住：连续 6 秒才提示换线；起播/seek 的短暂 waiting 不算。
          // 用 video.paused 判断而不是 React 的 playing：seek/补帧时 playing 状态可能滞后。
          armStallFallback()
          onPresenceRef.current?.({
            buffering: true,
            ready: false,
            filmId: state.filmId,
            sourceId: currentSourceRef.current?.id,
          })
        }}
        onCanPlay={() => {
          setBuffering(false)
          finishStallReport()
          clearStall()
          setCenterPending(false)
          // metadata 早就过了才点的（readyState 0/1 卡在 canplay 前）：到这里补一次，不然意图永远挂空。
          if (pendingPlayRef.current) {
            pendingPlayRef.current = false
            resumeNow()
          }
        }}
        onPlaying={() => {
          // 真正播起来 = 换源成功：旧失败横幅与报错浮层清掉；自动换线提示保留到 5 秒自然到期。
          if (!swapNoticeActiveRef.current) clearFailoverNotice()
          setLoadError('')
          setDiagnostics([])
          setFinalAttempts([])
          if (!firstFrameAtRef.current) firstFrameAtRef.current = Date.now()
          armPlaybackConfirm(currentSourceRef.current)
          setBuffering(false)
          finishStallReport()
          clearStall()
          setCenterPending(false)
          setPlaying(true)
          setNeedsGesture(false)
          onPresenceRef.current?.({
            ready: true,
            buffering: false,
            waitingUser: false,
            filmId: state.filmId,
            sourceId: currentSourceRef.current?.id,
          })
        }}
        onError={handleNativeError}
        onTimeUpdate={event => {
          // 只在 0:00 附近挂等待层；已经开始放了就别再挡在画面上。
          const head = event.currentTarget.currentTime < 2
          setAtHead(previous => (previous === head ? previous : head))
          // 拖回正片后把「本集播完」卡片收起，别挡着人重看。
          if (episodeEnded && event.currentTarget.currentTime < (event.currentTarget.duration || 0) - 2) {
            setEpisodeEnded(false)
          }
          const livePlayer = videoRef.current
          if (livePlayer && !livePlayer.paused && livePlayer.readyState >= 2 && !startupReportedRef.current) {
            armPlaybackConfirm(currentSourceRef.current)
          }
          handleTimeUpdate()
        }}
        onProgress={handleBufferedProgress}
        onEnded={() => {
          setPlaying(false)
          setEpisodeEnded(true)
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

      {!isEmpty && castState !== 'idle' && (
        <div
          className={`player-cast-chip${controlsVisible ? ' is-visible' : ''}${castState === 'connecting' ? ' is-connecting' : ''}`}
          role="status"
          aria-live="polite"
        >
          <i aria-hidden="true" />
          <span>{castState === 'connected' ? '已投到电视 · 同步继续' : '正在连接电视…'}</span>
        </div>
      )}

      {!isEmpty && episodeEnded && nextEpisodeLabel && onNextEpisode && (
        <div className="player-next" role="dialog" aria-label="本集播完，播放下一集">
          <p>本集播完</p>
          <strong>{nextEpisodeLabel}</strong>
          <div className="player-next-actions">
            <button
              className="player-next-play"
              type="button"
              onClick={() => {
                setEpisodeEnded(false)
                onNextEpisodeRef.current?.()
              }}
            >
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                <path d="M8 5.5 18.5 12 8 18.5z" fill="currentColor" />
              </svg>
              立即播放
            </button>
            <button className="player-next-stay" type="button" onClick={() => setEpisodeEnded(false)}>
              留在本集
            </button>
          </div>
          {nextEpisodeAuto && autoNextLeft > 0 ? (
            <span className="player-next-count">{autoNextLeft} 秒后自动播放</span>
          ) : (
            <span className="player-next-count">{solo ? '下一集准备好了' : '两边会同步切到下一集'}</span>
          )}
        </div>
      )}

      {!isEmpty && !loadError && (
        <button
          className={`player-center-play${playing ? ' is-playing' : ''}${centerPending && !playing ? ' is-loading' : ''}${controlsVisible ? ' is-visible' : ''}`}
          type="button"
          onClick={event => {
            // 控制条隐藏时的那次点按只唤醒控制条，不能顺带把片子暂停。
            if (centerClickGuardRef.current && performance.now() < centerClickGuardRef.current) {
              centerClickGuardRef.current = 0
              return
            }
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
          <strong>{title ? '这条线路没有可播地址' : solo ? '选一部片，开始看' : '选一部片，开始一起看'}</strong>
          <p>
            {title
              ? '在右侧线路里换一条线路；没有别的线路，就回首页换一部片。'
              : solo
                ? '片库里的片子会直接在这里播放。'
                : '房码已经建好。下面片库里的片子会同时出现在两个人的屏幕上。'}
          </p>
        </div>
      )}

      {!isEmpty && !loadError && !solo && partnerWait && (
        <div className="player-wait-veil" role="status" aria-live="polite">
          <strong>等 TA 一下</strong>
          <em>TA 在缓冲，马上继续</em>
        </div>
      )}

      {!isEmpty && !loadError && countdown !== null && (
        <div className="countdown-veil" role="status" aria-live="polite">
          <strong>{countdown}</strong>
          <em>{solo ? '继续播放' : '一起继续'}</em>
        </div>
      )}

      {showSoloWait && (
        <div className="solo-wait">
          <div className="solo-wait-card" role="status" aria-live="polite">
            {soloResumeTime >= 3 ? (
              <>
                <strong>等 TA 进来，一起接着看</strong>
                <span className="resume-cue solo-wait-resume">
                  <i aria-hidden="true" />
                  进度停在 <b>{formatTime(soloResumeTime)}</b> · 等待同步
                </span>
                <p>TA 打开你发的链接进来，两边会从这一秒对齐开始。</p>
              </>
            ) : (
              <>
                <strong>等 TA 进来就同步开始</strong>
                <p>房码已经建好。TA 打开你发的链接，就会坐进同一块银幕。</p>
              </>
            )}
            <div className="solo-wait-actions">
              {onCopyInvite && (
                <button type="button" className="solo-wait-copy" onClick={onCopyInvite}>
                  复制邀请链接
                </button>
              )}
              <button
                type="button"
                className="solo-wait-dismiss"
                onClick={() => {
                  setSoloDismissedFor(state.url)
                  resumeNow()
                }}
              >
                我先试一下
              </button>
            </div>
          </div>
        </div>
      )}

      {!isEmpty && !loadError && pauseNotice && countdown === null && !partnerWait && !showSoloWait && (
        <div className="pause-veil" role="status" aria-live="polite">
          <strong>{pauseNotice.remote && !solo ? 'TA 暂停了' : '已暂停'} · {formatTime(pauseShownAt)}</strong>
          <em>按空格或点播放继续</em>
        </div>
      )}

      {!solo && !isEmpty && floatingReactions.length > 0 && (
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
            .then(() => announceLocalPlay(video))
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

      {remoteSeekNotice && !solo && !isEmpty && !loadError && (
        <div className="player-toast player-seek-toast" role="status">{remoteSeekNotice}</div>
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
          {swapNote?.filmId === state.filmId && <span className="sourcing-swap-note">{swapNote.text}</span>}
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
            已经等了 {Math.max(sourcingSeconds, 8)} 秒，画面还没出来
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

      {loadError && !isEmpty && !episodeEnded && !(finalAttempts.length > 0 && onAllSourcesFailed) && (
        <div className="player-error">
          <strong>这个片源没加载成功</strong>
          <p>{loadError}</p>
          {finalAttempts.length > 0 && (
            <ul className="player-error-lines">
              {finalAttempts.map(item => (
                <li key={item.sourceId}>
                  <b>{item.name.split(' · ')[0]?.trim() || item.name}</b>
                  <span>{item.reason}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="player-error-actions">
            <button type="button" onClick={retryCurrent}>重试当前源</button>
            <a href={state.url} target="_blank" rel="noreferrer">在新标签打开直链</a>
          </div>
          {(diagnostics.length > 0 || stage) && (
            <details className="player-tech-details">
              <summary>技术详情</summary>
              {diagnostics.length > 0 && (
                <div className="diagnostic-list">
                  {diagnostics.slice(-3).map((item, index) => (
                    <span key={`${item.at}-${index}`}>
                      {item.stage}{item.httpStatus ? ` HTTP ${item.httpStatus}` : ''} · {item.reason}
                    </span>
                  ))}
                </div>
              )}
              <span className="player-error-meta">
                已尝试 {Math.min(sourceIndexRef.current + 1, sourceCount)} / {sourceCount} 个片源
                {stage ? ` · ${stage}` : ''}
              </span>
            </details>
          )}
        </div>
      )}

      {!isEmpty && (
        <div
          className={`player-controls${controlsVisible ? ' is-visible' : ''}`}
          onPointerEnter={event => setControlsHover(true, event.pointerType)}
          onPointerLeave={event => setControlsHover(false, event.pointerType)}
        >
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
                    className={`peer-dot${partnerMark.paused ? ' is-paused' : ''}${partnerMark.together ? ' is-together' : ''}`}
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

            <div className="player-tools" ref={menuAnchorRef} onClickCapture={handleToolsPointerFocus}>

              {qualityLevels.length > 1 && (
                <div className="menu-wrap">
                  <button
                    className={`tool-btn tool-text${menu === 'quality' ? ' is-open' : ''}`}
                    type="button"
                    onClick={() => setMenu(menu === 'quality' ? null : 'quality')}
                    aria-label="清晰度"
                    aria-haspopup="menu"
                    aria-expanded={menu === 'quality'}
                    aria-controls="player-quality-menu"
                  >
                    {qualityLevel >= 0 ? (qualityLevels.find(level => level.index === qualityLevel)?.label ?? '自动') : '自动'}
                  </button>
                  {menu === 'quality' && (
                    <div className="player-menu" id="player-quality-menu" role="menu" aria-label="清晰度">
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
                  aria-haspopup="menu"
                  aria-expanded={menu === 'rate'}
                  aria-controls="player-rate-menu"
                >
                  {Number(state.playbackRate || 1)}x
                </button>
                {menu === 'rate' && (
                  <div className="player-menu" id="player-rate-menu" role="menu" aria-label="播放倍速">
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

              {!solo && (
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
              )}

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
