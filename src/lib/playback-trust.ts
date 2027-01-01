import {
  FIRST_FRAME_TAG_TTL_MS,
  LINE_CIRCUIT_COOLDOWN_MS,
  LINE_CIRCUIT_FAIL_THRESHOLD,
  LINE_CIRCUIT_PROBE_WINDOW_MS,
  PLAYABLE_TAG_TTL_MS,
  PLAYBACK_HEALTH_WINDOW_MS,
} from '../../shared/playback-rules'
import { LINE_HEALTH_LABELS } from '../../shared/line-vocabulary'

/**
 * 线路 × 影片的动态可播账本（本机 24h 样本 + 服务端 24h 聚合的本地镜像）。
 *
 * - verifiedAt：唯一一次满足「首帧已解码 + 连续播放 >= 5s 无致命错误」的时间；
 * - firstFrameAt：冷启动主动拨测拿到首帧的时间，只用于放行默认线，不等于「可播」；
 * - consecutiveFailures / circuitOpenUntil：连续 2 次真实失败熔断 30 分钟，冷却后只放行一个探测；
 * - 可播标签 72h 过期后自动降级「待验证」。
 */
export type TrustAttempt = { at: number; ok: boolean; ms?: number; reason?: string }

export type FilmLineTrust = {
  attempts: TrustAttempt[]
  verifiedAt?: number
  firstFrameAt?: number
  firstFrameMs?: number
  lastFailureAt?: number
  lastFailureReason?: string
  consecutiveFailures: number
  circuitOpenUntil?: number
  probeStartedAt?: number
}

export type FilmLineState = 'playable' | 'pending' | 'expired' | 'failing' | 'circuit_open' | 'half_open'

export type FilmLineTrustView = {
  filmKey: string
  lineId: string
  state: FilmLineState
  tag: string
  tone: 'ok' | 'checking' | 'bad' | 'locked'
  verified: boolean
  ms: number
  lastSuccessAt: number
  expiresAt: number
  firstFrameAt: number
  lastFailureAt: number
  consecutiveFailures: number
  circuitOpenUntil: number
  attempts24h: number
  successes24h: number
  successRate24h: number | null
  reason: string
}

const TRUST_KEY = 'only-us-playback-trust-v1'
const MAX_ATTEMPTS_PER_LINE = 30
type TrustMap = Record<string, FilmLineTrust>

let trustCache: TrustMap | null = null
let trustVersion = 0
const listeners = new Set<() => void>()

function safeStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function trustKeyOf(filmKey: string, lineId: string): string {
  return `${String(filmKey || '').trim().toLowerCase()}::${String(lineId || '').trim()}`
}

function readTrust(): TrustMap {
  if (trustCache) return trustCache
  try {
    const raw = safeStorage()?.getItem(TRUST_KEY)
    const parsed = raw ? (JSON.parse(raw) as TrustMap) : {}
    trustCache = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    trustCache = {}
  }
  return trustCache
}

function writeTrust(map: TrustMap): void {
  trustCache = map
  trustVersion += 1
  try {
    safeStorage()?.setItem(TRUST_KEY, JSON.stringify(map))
  } catch {
    // 隐私模式/配额满：只保留内存态，不影响本次播放
  }
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // 单个订阅者异常不影响其它订阅者
    }
  }
}

export function subscribeFilmTrust(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function filmTrustVersion(): number {
  return trustVersion
}

function normalizedEntry(entry: FilmLineTrust | undefined): FilmLineTrust {
  if (!entry) return { attempts: [], consecutiveFailures: 0 }
  return {
    ...entry,
    attempts: Array.isArray(entry.attempts) ? entry.attempts : [],
    consecutiveFailures: Number(entry.consecutiveFailures) || 0,
  }
}

export function evaluateFilmLineTrust(
  filmKey: string,
  lineId: string,
  entry: FilmLineTrust | undefined,
  now = Date.now(),
): FilmLineTrustView {
  const e = normalizedEntry(entry)
  const attempts24h = e.attempts.filter(item => now - item.at <= PLAYBACK_HEALTH_WINDOW_MS && now >= item.at)
  const successes24h = attempts24h.filter(item => item.ok).length
  const attemptsCount = attempts24h.length
  const lastSuccessAt = successes24h > 0 || e.verifiedAt
    ? Math.max(
        0,
        ...e.attempts.filter(item => item.ok && item.at <= now).map(item => item.at),
        e.verifiedAt && e.verifiedAt <= now ? e.verifiedAt : 0,
      )
    : 0
  const lastFailureAt = e.lastFailureAt ?? 0
  const firstFrameAt = e.firstFrameAt ?? 0
  const circuitOpenUntil = e.circuitOpenUntil ?? 0
  // 最新一次首帧探测晚于旧失败：说明线路已重新出帧，只降级为待验证，不误报失败，也不恢复可播。
  const failingAfterSuccess = lastFailureAt > lastSuccessAt && lastFailureAt > 0 && lastFailureAt >= firstFrameAt
  const freshSuccess = lastSuccessAt > lastFailureAt
  const ageOfSuccess = lastSuccessAt > 0 ? now - lastSuccessAt : Number.POSITIVE_INFINITY
  const expired = lastSuccessAt > 0 && ageOfSuccess > PLAYABLE_TAG_TTL_MS
  const base = {
    filmKey,
    lineId,
    ms: Number(e.attempts.findLast?.(item => item.ok)?.ms) || Number(e.firstFrameMs) || 0,
    lastSuccessAt,
    expiresAt: lastSuccessAt > 0 ? lastSuccessAt + PLAYABLE_TAG_TTL_MS : 0,
    firstFrameAt,
    lastFailureAt,
    consecutiveFailures: e.consecutiveFailures,
    circuitOpenUntil,
    attempts24h: attemptsCount,
    successes24h,
    successRate24h: attemptsCount > 0 ? Math.round((successes24h / attemptsCount) * 1000) / 10 : null,
    reason: e.lastFailureReason ?? '',
  }
  if (e.consecutiveFailures >= LINE_CIRCUIT_FAIL_THRESHOLD) {
    if (now < circuitOpenUntil) {
      return {
        ...base,
        state: 'circuit_open',
        tag: LINE_HEALTH_LABELS.locked,
        tone: 'locked',
        verified: false,
      }
    }
    // 冷却结束后只允许少量探测：首帧探测成功（晚于失败与冷却截止）降级为待验证，
    // 但保留失败计数，直到真实播放 5 秒成功才清零恢复可播。
    if (firstFrameAt > lastFailureAt && firstFrameAt >= circuitOpenUntil) {
      return {
        ...base,
        state: 'pending',
        tag: '待验证',
        tone: 'checking',
        verified: false,
      }
    }
    return {
      ...base,
      state: 'half_open',
      tag: '待验证',
      tone: 'checking',
      verified: false,
    }
  }
  if (failingAfterSuccess) {
    return {
      ...base,
      state: 'failing',
      tag: base.reason || LINE_HEALTH_LABELS.network,
      tone: 'bad',
      verified: false,
    }
  }
  if (lastSuccessAt > 0 && freshSuccess && !expired) {
    return {
      ...base,
      state: 'playable',
      tag: base.ms > 0 && base.ms <= 1200 ? LINE_HEALTH_LABELS.fast : LINE_HEALTH_LABELS.ok,
      tone: 'ok',
      verified: true,
    }
  }
  if (freshSuccess && expired) {
    return {
      ...base,
      state: 'expired',
      tag: '待验证',
      tone: 'checking',
      verified: false,
    }
  }
  return {
    ...base,
    state: 'pending',
    tag: '待验证',
    tone: 'checking',
    verified: false,
  }
}

function pruneAttempts(attempts: TrustAttempt[], now: number): TrustAttempt[] {
  return attempts
    .filter(item => item && Number.isFinite(item.at) && now - item.at <= PLAYABLE_TAG_TTL_MS + 60_000)
    .slice(-MAX_ATTEMPTS_PER_LINE)
}

export function filmLineTrustOf(filmKey: string, lineId: string, now = Date.now()): FilmLineTrustView {
  const key = trustKeyOf(filmKey, lineId)
  return evaluateFilmLineTrust(filmKey, lineId, readTrust()[key], now)
}

export type FilmLineAttemptResult = {
  view: FilmLineTrustView
  entry: FilmLineTrust
}

/** 记录一次真实的播放结果：只有 5 秒确认后的成功才允许传 ok=true。 */
export function recordFilmLineAttempt(
  filmKey: string,
  lineId: string,
  result: { ok: boolean; ms?: number; reason?: string; at?: number },
  persist = true,
): FilmLineAttemptResult {
  const map = readTrust()
  const key = trustKeyOf(filmKey, lineId)
  const now = result.at ?? Date.now()
  const prev = normalizedEntry(map[key])
  const attempt: TrustAttempt = {
    at: now,
    ok: Boolean(result.ok),
    ...(typeof result.ms === 'number' ? { ms: Math.max(0, Math.round(result.ms)) } : {}),
    ...(result.reason ? { reason: result.reason.slice(0, 80) } : {}),
  }
  if (attempt.ok) {
    const next: FilmLineTrust = {
      ...prev,
      attempts: pruneAttempts([...prev.attempts, attempt], now),
      verifiedAt: now,
      firstFrameAt: prev.firstFrameAt ?? now,
      lastFailureAt: undefined,
      lastFailureReason: undefined,
      consecutiveFailures: 0,
      circuitOpenUntil: undefined,
      probeStartedAt: undefined,
    }
    map[key] = next
    if (persist) writeTrust(map)
    return { view: evaluateFilmLineTrust(filmKey, lineId, next, now), entry: next }
  }
  const failures = prev.consecutiveFailures + 1
  const next: FilmLineTrust = {
    ...prev,
    attempts: pruneAttempts([...prev.attempts, attempt], now),
    lastFailureAt: now,
    lastFailureReason: attempt.reason || '播放失败',
    consecutiveFailures: failures,
    ...(failures >= LINE_CIRCUIT_FAIL_THRESHOLD ? { circuitOpenUntil: now + LINE_CIRCUIT_COOLDOWN_MS } : {}),
    probeStartedAt: undefined,
  }
  map[key] = next
  if (persist) writeTrust(map)
  return { view: evaluateFilmLineTrust(filmKey, lineId, next, now), entry: next }
}

export function recordFilmLineFirstFrame(
  filmKey: string,
  lineId: string,
  ms: number,
  at = Date.now(),
): FilmLineTrustView {
  const map = readTrust()
  const key = trustKeyOf(filmKey, lineId)
  const prev = normalizedEntry(map[key])
  const next: FilmLineTrust = {
    ...prev,
    firstFrameAt: at,
    firstFrameMs: Math.max(0, Math.round(ms)),
    probeStartedAt: undefined,
    // 拿到首帧只证明当前可出画，不抹掉连续失败/熔断历史，也不冒充可播；
    // 熔断线要等冷却结束后的探测才由 evaluateFilmLineTrust 降级为待验证，5 秒真实成功才清零。
    attempts: pruneAttempts(prev.attempts, at),
  }
  map[key] = next
  writeTrust(map)
  return evaluateFilmLineTrust(filmKey, lineId, next, at)
}

/** 冷启动主动拨测占坑：熔断中不允许；半开状态只允许一个在途探测。 */
export function claimFilmLineProbe(filmKey: string, lineId: string, now = Date.now()): boolean {
  const map = readTrust()
  const key = trustKeyOf(filmKey, lineId)
  const prev = normalizedEntry(map[key])
  const view = evaluateFilmLineTrust(filmKey, lineId, prev, now)
  if (view.state === 'circuit_open') return false
  if (view.state === 'half_open' && prev.probeStartedAt && now - prev.probeStartedAt < LINE_CIRCUIT_PROBE_WINDOW_MS) {
    return false
  }
  map[key] = { ...prev, probeStartedAt: now }
  writeTrust(map)
  return true
}

export function releaseFilmLineProbe(filmKey: string, lineId: string): void {
  const map = readTrust()
  const key = trustKeyOf(filmKey, lineId)
  const prev = map[key]
  if (!prev?.probeStartedAt) return
  map[key] = { ...prev, probeStartedAt: undefined }
  writeTrust(map)
}

export function hasVerifiedFilmLine(filmKey: string, lineId: string, now = Date.now()): boolean {
  if (!filmKey || !lineId) return false
  return filmLineTrustOf(filmKey, lineId, now).state === 'playable'
}

export function hasFreshFirstFrameProbe(filmKey: string, lineId: string, now = Date.now()): boolean {
  if (!filmKey || !lineId) return false
  const entry = readTrust()[trustKeyOf(filmKey, lineId)]
  if (!entry?.firstFrameAt) return false
  if (entry.lastFailureAt && entry.lastFailureAt >= entry.firstFrameAt) return false
  return now - entry.firstFrameAt <= FIRST_FRAME_TAG_TTL_MS
}

export function isFilmLineCircuitBlocked(filmKey: string, lineId: string, now = Date.now()): boolean {
  if (!filmKey || !lineId) return false
  const state = filmLineTrustOf(filmKey, lineId, now).state
  return state === 'circuit_open'
}

export function filmLineCanAttempt(filmKey: string, lineId: string, now = Date.now()): boolean {
  if (!filmKey || !lineId) return true
  const view = filmLineTrustOf(filmKey, lineId, now)
  if (view.state === 'circuit_open') return false
  if (view.state === 'half_open') {
    const entry = readTrust()[trustKeyOf(filmKey, lineId)]
    if (entry?.probeStartedAt && now - entry.probeStartedAt < LINE_CIRCUIT_PROBE_WINDOW_MS) return false
  }
  return true
}

/** 服务端 24h 聚合同步到本机账本：仅当服务端证据更新时覆盖，不冲掉本机更新的尝试。 */
export type ServerFilmLineHealth = {
  lineId: string
  lastSuccessAt?: number
  lastFailureAt?: number
  lastFailureReason?: string
  consecutiveFailures?: number
  circuitOpenUntil?: number
  circuit?: 'closed' | 'open' | 'half_open'
}

export function applyServerFilmHealth(filmKey: string, lines: ServerFilmLineHealth[]): void {
  if (!filmKey || !Array.isArray(lines) || lines.length === 0) return
  const map = readTrust()
  let changed = false
  for (const item of lines) {
    if (!item?.lineId) continue
    const key = trustKeyOf(filmKey, item.lineId)
    const prev = normalizedEntry(map[key])
    const serverSuccess = Number(item.lastSuccessAt) || 0
    const serverFailure = Number(item.lastFailureAt) || 0
    const localSuccess = prev.verifiedAt ?? 0
    const localFailure = prev.lastFailureAt ?? 0
    const serverFailures = Math.max(0, Number(item.consecutiveFailures) || 0)
    const serverOpenUntil = Number(item.circuitOpenUntil) || 0
    const newerTimestamp = serverSuccess > localSuccess || serverFailure > localFailure
    const moreFailures = serverFailure >= localFailure && serverFailures > prev.consecutiveFailures
    const newerCircuit = item.circuit === 'open' && serverOpenUntil > (prev.circuitOpenUntil ?? 0)
    if (!newerTimestamp && !moreFailures && !newerCircuit) continue
    const next: FilmLineTrust = { ...prev }
    if (serverSuccess > localSuccess) {
      next.verifiedAt = serverSuccess
      next.firstFrameAt = Math.max(prev.firstFrameAt ?? 0, serverSuccess)
      next.lastFailureAt = serverFailure > serverSuccess ? serverFailure : undefined
      next.lastFailureReason = serverFailure > serverSuccess ? item.lastFailureReason || prev.lastFailureReason : undefined
    } else if (serverFailure > localFailure) {
      next.lastFailureAt = serverFailure
      next.lastFailureReason = item.lastFailureReason || '播放失败'
    }
    // 服务端连续失败更多时必须覆盖，否则会漏掉另一台设备累计的熔断。
    if (newerTimestamp || moreFailures) next.consecutiveFailures = Math.max(prev.consecutiveFailures, serverFailures)
    if (item.circuit === 'open' && serverOpenUntil) next.circuitOpenUntil = Math.max(prev.circuitOpenUntil ?? 0, serverOpenUntil)
    else if (item.circuit === 'closed' && newerTimestamp) next.circuitOpenUntil = undefined
    else if (serverOpenUntil) next.circuitOpenUntil = Math.max(prev.circuitOpenUntil ?? 0, serverOpenUntil)
    map[key] = next
    changed = true
  }
  if (changed) writeTrust(map)
}

export async function syncFilmPlaybackHealth(filmKey: string, signal?: AbortSignal): Promise<void> {
  if (!filmKey || typeof fetch !== 'function') return
  try {
    const base = (import.meta.env.VITE_CATALOG_API_BASE as string | undefined)?.replace(/\/$/, '') ?? '/api'
    const url = `${base}/playback/health?film=${encodeURIComponent(filmKey)}`
    const response = await fetch(url, { signal, headers: { accept: 'application/json' }, credentials: 'omit', cache: 'no-store' })
    if (!response.ok) return
    const body = (await response.json()) as { lines?: ServerFilmLineHealth[] }
    if (Array.isArray(body.lines)) applyServerFilmHealth(filmKey, body.lines)
  } catch {
    // 健康统计是增强，失败不阻塞详情页
  }
}
