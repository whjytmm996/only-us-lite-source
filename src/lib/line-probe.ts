/**
 * 线路测速 + 健康/锁定账本。
 *
 * 口径（1.8.2 起）：测速必须尽量复刻真实播放，而不是另造一条更乐观的路径。
 * 1) 直接按播放器实际会走的地址测：https 先直连、被拒再回退站内代理；http/代理专用线直接走代理；
 * 2) 请求头与 hls.js 对齐（不带自定义 Range，避免 CORS 预检把能直连的源误判成失败）；
 * 3) 一条线只在「主路径 + 回退路径」都失败时才记失败，并记下失败原因（超时 / 源站拒绝 / 直连被拦 / 连不上）；
 * 4) 播放器首帧、卡顿、失败会回写同一本账本，不再只依赖进详情页那一次探测。
 *
 * 为什么不在服务端测：线路是用户本机直连源站，服务端测出来的是 Cloudflare 边缘到源站，
 * 和用户真实路由不是一回事。站内签名代理只是透传，直连不通时才会用到。
 */
import { isLineDirty, isLineVerifiedClean, markLocalDirtySource, sourceKeyOfLineId, unmarkLocalDirtySource } from './line-cleanliness'

const VERSION_MISMATCH_KEY = 'only-us-line-version-mismatch-v1'

export type LinePath = 'direct' | 'proxy'
export type LineFailReason = 'timeout' | 'blocked' | 'cors' | 'network' | 'empty'

export type LineSpeed = {
  ok: boolean
  ms: number
  kb: number
  /** 测通时实际走的路径；失败时是最后尝试的路径。 */
  path?: LinePath
  /** 失败分类，UI 用它说人话。 */
  reason?: LineFailReason
  httpStatus?: number
  /** 是否从 30 分钟缓存里读出来的（重复打开详情页不重复记 slow）。 */
  fromCache?: boolean
}

export type LineProbeTarget = {
  path: LinePath
  url: string
  fallback?: { path: LinePath; url: string }
}

const SPEED_KEY = 'only-us-line-speed'
const SPEED_TTL = 30 * 60 * 1000
const SPEED_LIMIT = 200
const WANT_BYTES = 48 * 1024
const MIN_OK_BYTES = 8 * 1024
const BLOCKED_STATUS = new Set([401, 403, 404, 410, 444, 451])

type SpeedEntry = { at: number; value: LineSpeed }

let speedCache: Record<string, SpeedEntry> | null = null

function readSpeed(): Record<string, SpeedEntry> {
  if (speedCache) return speedCache
  try {
    const raw = window.localStorage.getItem(SPEED_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, SpeedEntry>) : {}
    speedCache = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    speedCache = {}
  }
  return speedCache
}

function writeSpeed(map: Record<string, SpeedEntry>): void {
  speedCache = map
  try {
    const entries = Object.entries(map)
    if (entries.length > SPEED_LIMIT) {
      // 超量就按时间淘汰最旧的，别把 localStorage 撑爆。
      const kept = entries.sort((a, b) => b[1].at - a[1].at).slice(0, SPEED_LIMIT)
      speedCache = Object.fromEntries(kept)
    }
    window.localStorage.setItem(SPEED_KEY, JSON.stringify(speedCache))
  } catch {
    // 隐私模式/配额满：只保留内存态，不影响本次判断
  }
}

export function peekLineSpeed(key: string): LineSpeed | undefined {
  const hit = readSpeed()[key]
  if (!hit) return undefined
  if (Date.now() - hit.at > SPEED_TTL) return undefined
  return hit.value
}

export function clearLineSpeed(key: string): void {
  const map = readSpeed()
  delete map[key]
  writeSpeed(map)
}

/** cms-<线路 id>-e<集数> → 线路 id，用来和「线路健康度」的键对齐。非采集站片源返回 null。 */
export function cmsLineIdOf(sourceId: string): string | null {
  const hit = /^cms-(.+)-e\d+$/.exec(sourceId)
  return hit ? hit[1] : null
}

export function sourceRouteOf(source: { url: string; proxyUrl?: string; route?: LinePath }): LinePath {
  if (source.route) return source.route
  if (source.proxyUrl && source.url === source.proxyUrl) return 'proxy'
  return /\/api\/hls(?:\?|$)/.test(source.url) ? 'proxy' : 'direct'
}

/**
 * 一条采集线路的探测目标：和 buildCmsPlayable 的选路规则保持一致。
 * https 直连优先、失败回退代理；http（proxyOnly）直接测代理。
 */
export function episodeProbeTarget(episode: {
  url: string
  proxy?: string
  direct?: boolean
  proxyOnly?: boolean
}): LineProbeTarget | null {
  const proxyUrl = episode.proxy ? new URL(episode.proxy, window.location.origin).toString() : ''
  const proxy = proxyUrl ? { path: 'proxy' as const, url: proxyUrl } : undefined
  if (!episode.url) return proxy ?? null
  if (episode.proxyOnly) return proxy ?? null
  const directFirst = Boolean(episode.direct) || /^https:\/\//i.test(episode.url)
  if (directFirst) {
    return { path: 'direct', url: episode.url, ...(proxy ? { fallback: proxy } : {}) }
  }
  return proxy
    ? { path: 'proxy', url: proxy.url, fallback: { path: 'direct', url: episode.url } }
    : { path: 'direct', url: episode.url }
}

/** 播放器里一个 FilmSource 的探测目标：按当前实际播放地址测，失败再测可回退地址。 */
export function sourceProbeTarget(source: {
  url: string
  proxyUrl?: string
  directUrl?: string
  route?: LinePath
}): LineProbeTarget | null {
  if (!source.url) return null
  const primary = sourceRouteOf(source)
  const fallbackUrl = primary === 'proxy' ? source.directUrl : source.proxyUrl && source.proxyUrl !== source.url ? source.proxyUrl : undefined
  if (!fallbackUrl || fallbackUrl === source.url) return { path: primary, url: source.url }
  const fallbackPath: LinePath = primary === 'proxy' ? 'direct' : 'proxy'
  // https 页面不可能直连 http 流（混合内容被浏览器直接拦掉），别白测。
  if (fallbackPath === 'direct' && window.location.protocol === 'https:' && !/^https:\/\//i.test(fallbackUrl)) {
    return { path: primary, url: source.url }
  }
  return { path: primary, url: source.url, fallback: { path: fallbackPath, url: fallbackUrl } }
}

function firstUri(text: string): string | null {
  const lines = text.split(/\r?\n/).map(line => line.trim())
  for (const line of lines) {
    if (line && !line.startsWith('#')) return line
  }
  return null
}

function firstVariant(text: string): string | null {
  if (!/#EXT-X-STREAM-INF/i.test(text)) return null
  return firstUri(text)
}

class RouteError extends Error {
  reason: LineFailReason
  httpStatus?: number
  constructor(reason: LineFailReason, httpStatus?: number) {
    super(reason)
    this.reason = reason
    this.httpStatus = httpStatus
  }
}

function httpError(status: number): RouteError {
  return new RouteError(BLOCKED_STATUS.has(status) ? 'blocked' : 'network', status)
}

/**
 * 播放列表不带 Range：Range 不是简单请求头，直连源站没放行时会触发 CORS 预检，
 * 明明能播的线会被测成超时/连不上（旧版用代理测，所以没暴露这个问题）。
 */
async function fetchPlaylist(url: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, { signal, cache: 'no-store', credentials: 'omit' })
  if (!response.ok) throw httpError(response.status)
  return response.text()
}

type RouteResult =
  | { ok: true; ms: number; kb: number }
  | { ok: false; reason: LineFailReason; httpStatus?: number }

async function probeRoute(url: string, signal: AbortSignal, started: number): Promise<RouteResult> {
  try {
    let base = url
    let text = await fetchPlaylist(base, signal)
    const variant = firstVariant(text)
    if (variant) {
      base = new URL(variant, base).toString()
      text = await fetchPlaylist(base, signal)
    }
    const first = firstUri(text)
    if (!first) return { ok: false, reason: 'empty' }
    const segmentUrl = new URL(first, base).toString()

    // 分片同样不带 Range，按 hls.js 的真实请求方式读前 48KB 就主动收手。
    const response = await fetch(segmentUrl, { signal, cache: 'no-store', credentials: 'omit' })
    if (!response.ok) throw httpError(response.status)

    let bytes = 0
    let ms = 0
    const reader = response.body?.getReader()
    if (reader) {
      try {
        while (bytes < WANT_BYTES) {
          const { done, value } = await reader.read()
          if (done) {
            ms = performance.now() - started
            break
          }
          bytes += value.byteLength
          if (bytes >= WANT_BYTES) {
            ms = performance.now() - started
            break
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined)
      }
    } else {
      const buffer = await response.arrayBuffer()
      bytes = buffer.byteLength
      ms = performance.now() - started
    }
    if (bytes < MIN_OK_BYTES) return { ok: false, reason: 'empty' }
    return { ok: true, ms: Math.round(ms || performance.now() - started), kb: Math.round(bytes / 1024) }
  } catch (error) {
    if (error instanceof RouteError) return { ok: false, reason: error.reason, httpStatus: error.httpStatus }
    // fetch 抛 TypeError 在直连时通常是 CORS/混合内容；走代理时是网络/代理错误。
    return { ok: false, reason: signal.aborted ? 'timeout' : url.includes('/api/hls') ? 'network' : 'cors' }
  }
}

function normalizeTarget(input: string | LineProbeTarget): LineProbeTarget {
  if (typeof input !== 'string') return input
  return { path: /\/api\/hls(?:\?|$)/.test(input) ? 'proxy' : 'direct', url: input }
}

function abortedError(): Error {
  const err = new Error('probe aborted')
  err.name = 'AbortError'
  return err
}

/**
 * signal：调用方主动中断（用户点「和 TA 一起看」就停掉后台测速，别让探测跟播放抢连接）。
 * 被外部中断时抛 AbortError、不写账本——半截探测不算失败。
 *
 * 超时预算是一条线共用的：主路径超时后整体预算已耗尽，不会再花第二个 5 秒测回退路径；
 * 主路径是被 403/CORS 快速拒绝时才在剩余预算内回退代理。
 */
export async function probeLine(
  key: string,
  input: string | LineProbeTarget,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<LineSpeed> {
  const hit = peekLineSpeed(key)
  if (hit) return { ...hit, fromCache: true }
  if (signal?.aborted) throw abortedError()

  const target = normalizeTarget(input)
  const started = performance.now()
  const controller = new AbortController()
  let timedOut = false
  const timer = window.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const relayAbort = () => controller.abort()
  signal?.addEventListener('abort', relayAbort, { once: true })
  const remember = (value: LineSpeed): LineSpeed => {
    const map = readSpeed()
    map[key] = { at: Date.now(), value }
    writeSpeed(map)
    return value
  }

  try {
    let firstFail: { reason: LineFailReason; httpStatus?: number; path: LinePath } | null = null
    const primary = await probeRoute(target.url, controller.signal, started)
    if (signal?.aborted) throw abortedError()
    if (primary.ok) {
      return remember({ ok: true, ms: primary.ms, kb: primary.kb, path: target.path })
    }
    firstFail = { ...primary, path: target.path }

    const fallback = target.fallback
    const canFallback =
      Boolean(fallback) &&
      !timedOut &&
      !signal?.aborted &&
      primary.reason !== 'timeout' &&
      primary.reason !== 'empty'
    if (fallback && canFallback) {
      const second = await probeRoute(fallback.url, controller.signal, started)
      if (signal?.aborted) throw abortedError()
      if (second.ok) {
        return remember({
          ok: true,
          ms: second.ms,
          kb: second.kb,
          path: fallback.path,
        })
      }
      // 两条路都失败：优先保留更有解释力的原因（源站拒绝 > 直连被拦 > 网络 > 超时）。
      const finalReason = timedOut
        ? 'timeout'
        : firstFail.reason === 'blocked' || second.reason === 'blocked'
          ? 'blocked'
          : firstFail.reason === 'cors'
            ? 'cors'
            : second.reason === 'timeout'
              ? 'timeout'
              : firstFail.reason
      const status = second.httpStatus ?? firstFail.httpStatus
      return remember({
        ok: false,
        ms: Math.round(performance.now() - started),
        kb: 0,
        path: fallback.path,
        reason: finalReason,
        ...(status ? { httpStatus: status } : {}),
      })
    }

    return remember({
      ok: false,
      ms: Math.round(performance.now() - started),
      kb: 0,
      path: firstFail.path,
      reason: timedOut ? 'timeout' : firstFail.reason,
      ...(firstFail.httpStatus ? { httpStatus: firstFail.httpStatus } : {}),
    })
  } catch {
    // 被外部中断：不记失败、不落缓存，原样抛给调用方收手。
    if (signal?.aborted) throw abortedError()
    return remember({
      ok: false,
      ms: Math.round(performance.now() - started),
      kb: 0,
      path: target.path,
      reason: timedOut ? 'timeout' : 'network',
    })
  } finally {
    window.clearTimeout(timer)
    signal?.removeEventListener('abort', relayAbort)
  }
}

import { LINE_HEALTH_LABELS } from '../../shared/line-vocabulary'
import { filmLineTrustOf } from './playback-trust'

export function speedFailText(speed: LineSpeed | undefined): string {
  if (!speed) return '检测中'
  if (speed.ok) return speed.ms < 350 ? `${speed.ms}ms · ${LINE_HEALTH_LABELS.fast}` : `${speed.ms}ms`
  switch (speed.reason) {
    case 'blocked':
      return LINE_HEALTH_LABELS.blocked
    case 'cors':
      return LINE_HEALTH_LABELS.cors
    case 'network':
      return LINE_HEALTH_LABELS.network
    case 'empty':
      return LINE_HEALTH_LABELS.empty
    default:
      return LINE_HEALTH_LABELS.timeout
  }
}

export type LineSpeedTone = 'fast' | 'ok' | 'slow' | 'bad' | 'locked' | 'checking'
export type LineSpeedLabel = { text: string; tone: LineSpeedTone }

/** 失败原因的唯一词表：详情、房内、本机片源都用这一套，禁止另起“不稳/可以播”。 */
export function lineFailReasonText(reason?: string): string {
  const value = reason || ''
  if (value.includes('源站拒') || value.includes('403') || value.includes('404') || value.includes('444')) return LINE_HEALTH_LABELS.blocked
  if (value.includes('直连被拦')) return LINE_HEALTH_LABELS.cors
  if (value.includes('连不上')) return LINE_HEALTH_LABELS.network
  if (value.includes('分片')) return LINE_HEALTH_LABELS.empty
  if (value.includes('超时') || value.includes('首帧')) return LINE_HEALTH_LABELS.timeout
  return LINE_HEALTH_LABELS.unstable
}

function speedLabelFromMs(ms: number, slow = 0): LineSpeedLabel {
  if (ms > 0 && ms <= 1200 && slow === 0) return { text: LINE_HEALTH_LABELS.fast, tone: 'fast' }
  if (ms > 3000 || slow > 0) return { text: LINE_HEALTH_LABELS.slow, tone: 'slow' }
  return { text: LINE_HEALTH_LABELS.ok, tone: 'ok' }
}


/**
 * 全站唯一速度/可用性标签：抽检状态由 line-cleanliness 的 lineTrustLabel 负责，这里只负责第二字段。
 * 详情测速、房内播放、本机片源全部读同一本机健康账本，不再接受组件私有的 live 分支。
 *
 * 优先级：锁定 > 最近真实失败 > 坏线阈值 > 最近成功速度 > 仅慢线。
 */
export function lineSpeedLabel(lineId: string, filmKey?: string): LineSpeedLabel | null {
  if (!lineId) return null
  // 有影片上下文时，「可播」只认该片 × 该线最近 72h 内真实 5 秒确认成功；过期/无记录一律「待验证」。
  // 线路级的跨片失败/锁定不覆盖本片账本，避免 A 片把 B 片能播的线一起锁死。
  if (filmKey) {
    const trust = filmLineTrustOf(filmKey, lineId)
    if (trust.state === 'playable') {
      return { text: trust.tag, tone: trust.tag === LINE_HEALTH_LABELS.fast ? 'fast' : 'ok' }
    }
    if (trust.state === 'circuit_open') return { text: LINE_HEALTH_LABELS.locked, tone: 'locked' }
    if (trust.state === 'failing') return { text: lineFailReasonText(trust.reason), tone: 'bad' }
    return { text: LINE_HEALTH_LABELS.pending, tone: 'checking' }
  }
  if (isLineLocked(lineId)) return { text: LINE_HEALTH_LABELS.locked, tone: 'locked' }
  const health = lineHealthOf(lineId)
  if (!health) return null
  const latestProbeAt = health.lastProbeAt ?? health.at ?? 0
  const latestPlaybackFailAt = health.lastPlaybackFailAt ?? 0
  const latestPlaybackOkAt = health.lastPlaybackOkAt ?? 0
  const failCount = health.fail ?? 0
  const slowCount = health.slow ?? 0
  const failText = () => lineFailReasonText(health.lastPlaybackReason ?? health.lastReason ?? health.lastProbeReason)
  // 真实播放失败是最高优先级证据：一次失败就立刻降级标签，后续测速成功也不能把它洗白，
  // 只有再次真实播放出首帧（noteLinePlaybackOk 清空 lastPlaybackFailAt）才恢复。
  if (latestPlaybackFailAt > 0 && latestPlaybackFailAt >= latestPlaybackOkAt) {
    return { text: failText(), tone: 'bad' }
  }
  if (failCount >= BAD_AFTER) return { text: failText(), tone: 'bad' }
  if (slowCount >= BAD_AFTER) return { text: LINE_HEALTH_LABELS.slow, tone: 'slow' }
  const latestProbeOk = health.lastProbeOk
  const latestProbeFailed = latestProbeOk === false && latestProbeAt >= latestPlaybackOkAt
  if (latestProbeFailed) {
    return { text: lineFailReasonText(health.lastProbeReason ?? health.lastReason), tone: 'bad' }
  }
  if (latestProbeOk === true || latestPlaybackOkAt > 0 || (health.ok ?? 0) > 0) {
    // 有测速结果就固定用测速耗时：真实播放成功只负责清失败/记近期成功，
    // 不能把「快」改写成起播首帧耗时对应的「可播」，否则详情→房内标签会漂移。
    const ms = latestProbeOk === true && (health.lastProbeMs ?? 0) > 0
      ? health.lastProbeMs!
      : (health.ms ?? health.lastProbeMs ?? 0)
    return speedLabelFromMs(ms, slowCount)
  }
  if (failCount > 0 || health.lastReason) return { text: failText(), tone: 'bad' }
  if (slowCount > 0) return { text: LINE_HEALTH_LABELS.slow, tone: 'slow' }
  return null
}

/**
 * 线路健康度：跨会话记住「哪条线老超时 / 老慢 / 播放失败」，连续两次就判坏。
 * 只存线路 id（采集站级），一次成功立刻清零，7 天不用自动衰减。
 */
export type LineHealth = {
  fail: number
  slow: number
  at: number
  /** 累计成功次数（本机视角），用于「这条线我这儿确实能放」的判据 */
  ok?: number
  /** 最近一次成功的首片/首帧毫秒数 */
  ms?: number
  /** 最近一次测通走的路径 */
  path?: LinePath
  /** 最近一次失败原因，供后台本机账本排查 */
  lastReason?: string
  /** 播放中卡顿次数（诊断用，不直接判坏） */
  stalls?: number
  lastStallMs?: number
  /** 最近一次测速快照（含 30 分钟缓存命中）：只更新事实，不累加 slow/fail。 */
  lastProbeAt?: number
  lastProbeOk?: boolean
  lastProbeMs?: number
  lastProbePath?: LinePath
  lastProbeReason?: string
  /** 最近一次真实播放成功 / 失败；用于默认线只选近期真放过的线、失败立即降级标签。 */
  lastPlaybackOkAt?: number
  lastPlaybackFailAt?: number
  lastPlaybackReason?: string
}

const HEALTH_KEY = 'only-us-line-health'
const HEALTH_TTL = 7 * 24 * 60 * 60 * 1000
/** 测速超过 3 秒算慢：探测超时 5 秒，旧值 6 秒永远不可达。 */
const SLOW_MS = 3000
/** 真实首帧超过 6 秒才记一次慢：起播含 manifest + 首片 + 解码，门槛比纯测速宽松。 */
const PLAYBACK_SLOW_MS = 6000
const BAD_AFTER = 2
/** 锁定自愈期：到点自动重开，避免把一条暂时抽风的线永久判死 */
const LOCK_TTL = 30 * 60 * 1000

let healthCache: Record<string, LineHealth> | null = null

function readHealth(): Record<string, LineHealth> {
  if (healthCache) return healthCache
  try {
    const raw = window.localStorage.getItem(HEALTH_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, LineHealth>) : {}
    healthCache = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    healthCache = {}
  }
  return healthCache
}

function writeHealth(map: Record<string, LineHealth>): void {
  healthCache = map
  try {
    window.localStorage.setItem(HEALTH_KEY, JSON.stringify(map))
  } catch {
    // 隐私模式/配额满：只保留内存态，不影响本次排序
  }
}

function freshHealth(lineId: string): LineHealth {
  const prev = readHealth()[lineId]
  return prev && Date.now() - prev.at < HEALTH_TTL ? prev : { fail: 0, slow: 0, at: 0 }
}

export type LineLock = { at: number; reason: string }

const LOCK_KEY = 'only-us-line-lock'
let lockCache: Record<string, LineLock> | null = null

function readLock(): Record<string, LineLock> {
  if (lockCache) return lockCache
  try {
    const raw = window.localStorage.getItem(LOCK_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, LineLock>) : {}
    lockCache = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    lockCache = {}
  }
  return lockCache
}

function writeLock(map: Record<string, LineLock>): void {
  lockCache = map
  try {
    window.localStorage.setItem(LOCK_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}

function clearLock(lineId: string): void {
  const lock = readLock()
  if (lock[lineId]) {
    delete lock[lineId]
    writeLock(lock)
  }
}

/** 锁住一条线：默认 30 分钟后自动重开。硬拒绝与连续失败都走这里。 */
export function lockLine(lineId: string, reason: string): void {
  if (!lineId) return
  const map = readLock()
  map[lineId] = { at: Date.now(), reason: reason.slice(0, 40) }
  writeLock(map)
}

export function unlockLine(lineId: string): void {
  // 1.9.18：解锁只清锁定 TTL，不动 fail / 成功历史。
  // 旧实现把 fail 清零，导致手动点播一次就永远到不了连续失败锁线阈值，带病默认线一直存在。
  clearLock(lineId)
}

export function lineLockOf(lineId: string): (LineLock & { until: number; leftMs: number }) | null {
  const hit = readLock()[lineId]
  if (!hit) return null
  const leftMs = hit.at + LOCK_TTL - Date.now()
  if (leftMs <= 0) {
    const map = readLock()
    delete map[lineId]
    writeLock(map)
    return null
  }
  return { ...hit, until: hit.at + LOCK_TTL, leftMs }
}

export function isLineLocked(lineId: string): boolean {
  return lineLockOf(lineId) !== null
}

/** 测速结果只作排序参考：失败累计 fail，但绝不在预检阶段锁线或禁用播放，真正播不了交给播放器兜底。 */
export function noteLineResult(lineId: string, speed: LineSpeed): void {
  if (!lineId) return
  const map = readHealth()
  const fresh = freshHealth(lineId)
  const now = Date.now()
  // 缓存命中只更新「最近测速快照」，不重复累加 slow/fail，也不解锁；
  // 否则反复打开详情页会把缓存结果算成多次慢线/失败，三处标签再次漂移。
  if (speed.fromCache) {
    map[lineId] = {
      ...fresh,
      at: fresh.at || now,
      lastProbeAt: now,
      lastProbeOk: speed.ok,
      lastProbeMs: speed.ms,
      lastProbePath: speed.path ?? fresh.lastProbePath,
      ...(speed.ok ? {} : { lastProbeReason: failureLabel(speed) }),
    }
    writeHealth(map)
    return
  }
  if (speed.ok) {
    map[lineId] = {
      ...fresh,
      fail: 0,
      slow: speed.ms > SLOW_MS ? fresh.slow + 1 : 0,
      at: now,
      ok: (fresh.ok ?? 0) + 1,
      ms: speed.ms,
      path: speed.path ?? fresh.path,
      lastReason: undefined,
      lastProbeAt: now,
      lastProbeOk: true,
      lastProbeMs: speed.ms,
      lastProbePath: speed.path ?? fresh.lastProbePath,
      lastProbeReason: undefined,
    }
    // 这条线刚被测通，之前的锁立刻失效——锁的意义是「别在死线上耗时间」，不是永久封禁。
    clearLock(lineId)
  } else {
    const fail = fresh.fail + 1
    const reason = failureLabel(speed)
    map[lineId] = {
      ...fresh,
      fail,
      at: now,
      lastReason: reason,
      lastProbeAt: now,
      lastProbeOk: false,
      lastProbeMs: speed.ms,
      lastProbePath: speed.path ?? fresh.lastProbePath,
      lastProbeReason: reason,
    }
  }
  writeHealth(map)
}

function failureLabel(speed: LineSpeed): string {
  const detail = speed.httpStatus ? ` HTTP ${speed.httpStatus}` : ''
  switch (speed.reason) {
    case 'blocked':
      return `源站拒绝${detail}`
    case 'cors':
      return `直连被拦${detail}`
    case 'network':
      return `连不上${detail}`
    case 'empty':
      return '无有效分片'
    default:
      return '测速超时'
  }
}

/** 真实播放出首帧：这是最强证据，直接重置失败计数并解锁。 */
export function noteLinePlaybackOk(lineId: string, firstFrameMs: number, path?: LinePath): void {
  if (!lineId) return
  const map = readHealth()
  const fresh = freshHealth(lineId)
  const ms = Math.max(0, Math.round(firstFrameMs))
  const now = Date.now()
  map[lineId] = {
    ...fresh,
    fail: 0,
    slow: ms > PLAYBACK_SLOW_MS ? fresh.slow + 1 : 0,
    at: now,
    ok: (fresh.ok ?? 0) + 1,
    ms,
    path: path ?? fresh.path,
    lastReason: undefined,
    lastPlaybackOkAt: now,
    lastPlaybackFailAt: undefined,
    lastPlaybackReason: undefined,
  }
  writeHealth(map)
  clearLock(lineId)
}

/** 真实播放失败一次（未出首帧 / 换线 / 预算耗尽）。连续两次锁线。 */
export function noteLinePlaybackFail(lineId: string, reason: string): void {
  if (!lineId) return
  const map = readHealth()
  const fresh = freshHealth(lineId)
  const fail = fresh.fail + 1
  const now = Date.now()
  const text = reason.slice(0, 60)
  map[lineId] = {
    ...fresh,
    fail,
    at: now,
    lastReason: text,
    lastPlaybackFailAt: now,
    lastPlaybackReason: text,
  }
  if (fail >= BAD_AFTER) lockLine(lineId, `连续 ${fail} 次播放失败`)
  writeHealth(map)
}

/** 近期（7 天内）真实播放成功、且之后没有失败：默认线唯一可信证据。 */
export function hasRecentPlaybackSuccess(lineId: string): boolean {
  if (!lineId) return false
  const health = lineHealthOf(lineId)
  if (!health?.lastPlaybackOkAt) return false
  if (health.lastPlaybackFailAt && health.lastPlaybackFailAt >= health.lastPlaybackOkAt) return false
  // 成功之后又出现测速失败/累计失败，也取消「近期成功」资格：默认线不能带新病上岗。
  if ((health.fail ?? 0) > 0) return false
  if (health.lastProbeOk === false && (health.lastProbeAt ?? 0) >= health.lastPlaybackOkAt) return false
  if (isLineBad(lineId) || isLineLocked(lineId)) return false
  return true
}

export function hasRecentPlaybackFailure(lineId: string): boolean {
  if (!lineId) return false
  const health = lineHealthOf(lineId)
  if (!health?.lastPlaybackFailAt) return false
  return health.lastPlaybackFailAt >= (health.lastPlaybackOkAt ?? 0)
}

export function recentPlaybackSuccessMs(lineId: string): number {
  const health = lineHealthOf(lineId)
  return health?.ms ?? health?.lastProbeMs ?? Number.POSITIVE_INFINITY
}

/** 播放中卡顿：只记诊断数据，不单独判坏（弱网抖动不该永久拉黑一条源站）。 */
export function noteLinePlaybackStall(lineId: string, stallMs: number): void {
  if (!lineId) return
  const map = readHealth()
  const fresh = freshHealth(lineId)
  map[lineId] = {
    ...fresh,
    at: Date.now(),
    stalls: (fresh.stalls ?? 0) + 1,
    lastStallMs: Math.max(0, Math.round(stallMs)),
  }
  writeHealth(map)
}

export function isLineBad(lineId: string): boolean {
  const hit = readHealth()[lineId]
  if (!hit) return false
  if (Date.now() - hit.at > HEALTH_TTL) return false
  return hit.fail >= BAD_AFTER || hit.slow >= BAD_AFTER
}

export function lineHealthOf(lineId: string): LineHealth | undefined {
  const hit = readHealth()[lineId]
  if (!hit || Date.now() - hit.at > HEALTH_TTL) return undefined
  return hit
}

/**
 * 水印标记：用户看到画面带博彩/推广水印时手动标记，按线路 id 存在本机。
 * 默认过滤掉已标记线路，可勾选放开；自动选线与自动换线永远把它们排在最后。
 */
const WATERMARK_KEY = 'only-us-line-watermark'
const WATERMARK_LIMIT = 500
let watermarkCache: Record<string, number> | null = null

function readWatermark(): Record<string, number> {
  if (watermarkCache) return watermarkCache
  try {
    const raw = window.localStorage.getItem(WATERMARK_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, number>) : {}
    watermarkCache = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    watermarkCache = {}
  }
  return watermarkCache
}

function writeWatermark(map: Record<string, number>): void {
  watermarkCache = map
  try {
    const entries = Object.entries(map)
    if (entries.length > WATERMARK_LIMIT) {
      watermarkCache = Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, WATERMARK_LIMIT))
    }
    window.localStorage.setItem(WATERMARK_KEY, JSON.stringify(watermarkCache))
  } catch {
    // 隐私模式/配额满：只保留内存态，不影响本次过滤
  }
}

export function isLineWatermarked(lineId: string): boolean {
  if (!lineId) return false
  if (readWatermark()[lineId]) return true
  // 源站级低干净度名单：用户点过一次或后台配置的脏站，同站其他线路也算有水印风险。
  return isLineDirty(lineId)
}

export function setLineWatermarked(lineId: string, marked: boolean, sourceName?: string): void {
  if (!lineId) return
  const map = readWatermark()
  if (marked) {
    map[lineId] = Date.now()
    markLocalDirtySource(lineId, sourceName)
  } else {
    delete map[lineId]
    const sourceId = sourceKeyOfLineId(lineId)
    const stillMarked = Object.keys(map).some(key => sourceKeyOfLineId(key) === sourceId)
    if (!stillMarked) unmarkLocalDirtySource(lineId)
  }
  writeWatermark(map)
}

/**
 * 自动换线排序分：锁定直接出局；坏线重罚但保留兜底顺序；有成功记录且快、稳的线排前面。
 * 没有账本记录的线给 0 分（未知），排在已证明能放的线之后、明显坏线之前。
 */
export function linePreferenceScore(lineId: string): number {
  // 排序权重：干净度 > 可播 > 速度。已验证干净站整体压在未抽检站之上；
  // 未抽检站即使很快也不冒充干净，只按本机真实账本排在同级里。
  if (isLineWatermarked(lineId)) return -5000
  if (isLineLocked(lineId)) return -10000
  const cleanlinessBase = (isLineVerifiedClean(lineId) ? 2000 : 0) - (isLineVersionMismatch(lineId) ? 150 : 0)
  const health = lineHealthOf(lineId)
  if (!health) return cleanlinessBase
  if (isLineBad(lineId)) return cleanlinessBase - 1000 - health.fail * 100 - health.slow * 50
  const latestFailureWins = (health.lastPlaybackFailAt ?? 0) > (health.lastPlaybackOkAt ?? 0)
  if (latestFailureWins) {
    // 单次真实播放失败也必须把排序压到「未证明能放」的线后面，不能靠旧成功记录继续当默认/优先换线候选。
    return cleanlinessBase - 700 - health.fail * 100 - health.slow * 50
  }
  let score = cleanlinessBase + 100
  if ((health.ok ?? 0) > 0) {
    score += 400 + Math.min(health.ok ?? 0, 6) * 15 - Math.min(Math.max(health.ms ?? 3000, 0), 10000) / 20
  }
  if (hasRecentPlaybackSuccess(lineId)) score += 260
  score -= health.fail * 80
  score -= health.slow * 60
  score -= Math.min(health.stalls ?? 0, 5) * 10
  return score
}

/**
 * 硬失败：源站 444/403/404、防盗链或签名被拒。
 * 这类不是网络抖动，重试三次只会让人干等，所以一次就锁 30 分钟。
 */
export function noteLineHardFail(lineId: string, reason = '源站直接拒绝（403/444）'): void {
  if (!lineId) return
  const map = readHealth()
  const fresh = freshHealth(lineId)
  map[lineId] = {
    ...fresh,
    fail: Math.max(BAD_AFTER, fresh.fail),
    at: Date.now(),
    lastReason: reason.slice(0, 60),
    lastPlaybackFailAt: Date.now(),
    lastPlaybackReason: reason.slice(0, 60),
  }
  writeHealth(map)
  lockLine(lineId, reason)
}

/** 后台/诊断用：导出本机这台设备记下的全部线路账本。 */
export function lineLedger(): Array<{
  id: string
  health: LineHealth | null
  lock: (LineLock & { until: number; leftMs: number }) | null
}> {
  const health = readHealth()
  const ids = new Set([...Object.keys(health), ...Object.keys(readLock())])
  return [...ids]
    .sort()
    .map(id => ({
      id,
      health: health[id] ?? null,
      lock: lineLockOf(id),
    }))
}

function versionMismatchSet(): string[] {
  const storage = (() => { try { return window.localStorage } catch { return null } })()
  if (!storage) return []
  try {
    const parsed = JSON.parse(storage.getItem(VERSION_MISMATCH_KEY) ?? '[]') as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** 记录“版本不同”的线路（时长与主版本差 >5 秒），排序时轻度降权，避免每次默认又踩回不一致版本。 */
export function markLineVersionMismatch(lineId: string): void {
  if (!lineId) return
  const storage = (() => { try { return window.localStorage } catch { return null } })()
  if (!storage) return
  const next = [...new Set([...versionMismatchSet(), lineId])].slice(-40)
  try { storage.setItem(VERSION_MISMATCH_KEY, JSON.stringify(next)) } catch { /* ignore */ }
}

export function isLineVersionMismatch(lineId: string): boolean {
  return versionMismatchSet().includes(lineId)
}
