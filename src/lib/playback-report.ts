import { APP_VERSION } from '../version'
import type { LinePath } from './line-probe'

/**
 * 轻量播放遥测：只报线路 id、路径、耗时与错误分类，不报片名、URL、IP、token。
 * 目的是回答「卡顿在播放器还是在源站」，不是做用户行为分析。
 * 失败静默：遥测永远不能影响播放。
 */
export type PlaybackReportEvent = {
  kind: 'startup' | 'rebuffer' | 'fatal'
  ok: boolean
  lineId: string
  sourceId: string
  filmKey?: string
  /** 硬定义确认：仅 startup 成功且首帧 + 连续播放 >= 5 秒后传 true。 */
  confirmed?: boolean
  path?: LinePath
  ms?: number
  reason?: string
  httpStatus?: number
}

const API_BASE = (import.meta.env.VITE_CATALOG_API_BASE as string | undefined)?.replace(/\/$/, '') ?? '/api'
const WINDOW_MS = 60_000
const MAX_PER_MINUTE = 40

let windowStartedAt = 0
let sentInWindow = 0

function allowSend(): boolean {
  const now = Date.now()
  if (now - windowStartedAt > WINDOW_MS) {
    windowStartedAt = now
    sentInWindow = 0
  }
  if (sentInWindow >= MAX_PER_MINUTE) return false
  sentInWindow += 1
  return true
}

export function reportPlaybackEvent(event: PlaybackReportEvent): void {
  if (!event.lineId || !allowSend()) return
  const payload = {
    kind: event.kind,
    ok: event.ok,
    lineId: event.lineId.slice(0, 100),
    sourceId: event.sourceId.slice(0, 140),
    filmKey: event.filmKey ? event.filmKey.toLowerCase().slice(0, 40) : undefined,
    confirmed: event.confirmed === true,
    path: event.path,
    ms: typeof event.ms === 'number' && Number.isFinite(event.ms) ? Math.max(0, Math.round(event.ms)) : undefined,
    reason: event.reason ? event.reason.slice(0, 120) : undefined,
    httpStatus: typeof event.httpStatus === 'number' && Number.isFinite(event.httpStatus) ? Math.round(event.httpStatus) : undefined,
    version: APP_VERSION,
  }
  try {
    void fetch(`${API_BASE}/playback/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'omit',
      keepalive: true,
    }).catch(() => undefined)
  } catch {
    // 遥测失败直接吞掉，不影响播放。
  }
}