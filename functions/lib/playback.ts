import type { RoomEnv } from './room'

/**
 * 播放遥测（轻量、无身份）：
 * - 只收线路 id、播放路径、首帧/卡顿时长、错误分类、HTTP 状态、版本号；
 * - 不收片名、URL、IP、房间号；每条最多 2KB，30 天滚动清理；
 * - 写入失败 fail-open，绝不影响播放；管理端按线路聚合出起播成功率 / P50 / P90 / 卡顿 / 失败。
 */

const KINDS = new Set(['startup', 'rebuffer', 'fatal'])
const PATHS = new Set(['direct', 'proxy'])
// 采集站的 vod_play_from（线路 id 末段）可能是中文或其它 Unicode 字母/数字，不能按纯 ASCII 拒绝。
const LINE_RE = /^[\p{L}\p{N}_.:\- ]{1,100}$/u
const SOURCE_RE = /^[\p{L}\p{N}_.:\- ]{1,140}$/u
const VERSION_RE = /^[0-9A-Za-z._-]{1,20}$/
const RETENTION_MS = 30 * 24 * 3600 * 1000
const MAX_BODY = 2048

export class PlaybackError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

function cleanReason(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 120)
}

function intInRange(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  const rounded = Math.round(value)
  if (rounded < min || rounded > max) return 0
  return rounded
}

export async function recordPlaybackEvent(
  request: Request,
  env: RoomEnv,
): Promise<{ ok: true; recorded: boolean }> {
  if (request.method !== 'POST') throw new PlaybackError(405, 'method_not_allowed', '只支持 POST')
  const text = await request.text()
  if (text.length > MAX_BODY) throw new PlaybackError(413, 'body_too_large', '上报内容过大')
  let raw: unknown
  try {
    raw = JSON.parse(text || '{}')
  } catch {
    throw new PlaybackError(400, 'invalid_json', '上报内容不是合法 JSON')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PlaybackError(400, 'invalid_body', '上报内容必须是对象')
  }
  const body = raw as Record<string, unknown>
  const kind = typeof body.kind === 'string' ? body.kind : ''
  if (!KINDS.has(kind)) throw new PlaybackError(400, 'invalid_kind', 'kind 无效')
  const lineId = typeof body.lineId === 'string' ? body.lineId.trim() : ''
  if (!LINE_RE.test(lineId)) throw new PlaybackError(400, 'invalid_line', 'lineId 无效')
  const sourceIdRaw = typeof body.sourceId === 'string' ? body.sourceId.trim() : ''
  const sourceId = SOURCE_RE.test(sourceIdRaw) ? sourceIdRaw : ''
  const pathRaw = typeof body.path === 'string' ? body.path : ''
  const path = PATHS.has(pathRaw) ? pathRaw : ''
  const ok = body.ok === true ? 1 : 0
  const ms = intInRange(body.ms, 0, 600_000)
  const httpStatus = intInRange(body.httpStatus, 0, 599)
  const reason = cleanReason(body.reason)
  const versionRaw = typeof body.version === 'string' ? body.version.trim() : ''
  const version = VERSION_RE.test(versionRaw) ? versionRaw : ''

  if (!env.ROOM_DB) return { ok: true, recorded: false }
  try {
    await env.ROOM_DB.prepare(
      `INSERT INTO playback_events (at, line_id, source_id, kind, ok, path, ms, reason, http_status, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(Date.now(), lineId, sourceId, kind, ok, path, ms, reason, httpStatus, version)
      .run()
    return { ok: true, recorded: true }
  } catch {
    // 表还没建 / D1 抖动：静默丢弃，播放端不感知。
    return { ok: true, recorded: false }
  }
}

export async function cleanupPlaybackEvents(env: RoomEnv): Promise<void> {
  if (!env.ROOM_DB) return
  try {
    await env.ROOM_DB.prepare('DELETE FROM playback_events WHERE at < ?')
      .bind(Date.now() - RETENTION_MS)
      .run()
  } catch {
    // ignore
  }
}

export type PlaybackLineStat = {
  lineId: string
  sourceId: string
  runs: number
  okRuns: number
  startupFailures: number
  startupRate: number | null
  p50Ms: number | null
  p90Ms: number | null
  proxyRuns: number
  directRuns: number
  rebuffers: number
  rebufferMs: number
  fatalCount: number
  lastAt: number
  lastFailAt: number | null
  lastFailReason: string | null
}

export type PlaybackStats = {
  days: number
  since: number
  total: number
  lines: PlaybackLineStat[]
  unavailable?: string
}

type EventRow = {
  line_id: string
  source_id: string
  kind: string
  ok: number
  path: string | null
  ms: number
  reason: string | null
  http_status: number | null
  at: number
}

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  return sorted[index]
}

export async function getPlaybackStats(env: RoomEnv, daysInput = 7): Promise<PlaybackStats> {
  const days = Number.isFinite(daysInput) ? Math.min(30, Math.max(1, Math.round(daysInput))) : 7
  const since = Date.now() - days * 24 * 3600 * 1000
  const base: PlaybackStats = { days, since, total: 0, lines: [] }
  if (!env.ROOM_DB) return { ...base, unavailable: '数据库未配置' }
  try {
    const { results } = await env.ROOM_DB.prepare(
      `SELECT line_id, source_id, kind, ok, path, ms, reason, http_status, at
       FROM playback_events WHERE at >= ? ORDER BY at DESC LIMIT 5000`,
    )
      .bind(since)
      .all<EventRow>()
    const rows = results ?? []
    type Bucket = {
      sourceId: string
      runs: number
      okRuns: number
      frames: number[]
      proxyRuns: number
      directRuns: number
      rebuffers: number
      rebufferMs: number
      fatalCount: number
      lastAt: number
      lastFailAt: number | null
      lastFailReason: string | null
    }
    const buckets = new Map<string, Bucket>()
    for (const row of rows) {
      let bucket = buckets.get(row.line_id)
      if (!bucket) {
        bucket = {
          sourceId: row.source_id || row.line_id.split(':')[0] || '',
          runs: 0,
          okRuns: 0,
          frames: [],
          proxyRuns: 0,
          directRuns: 0,
          rebuffers: 0,
          rebufferMs: 0,
          fatalCount: 0,
          lastAt: 0,
          lastFailAt: null,
          lastFailReason: null,
        }
        buckets.set(row.line_id, bucket)
      }
      if (!bucket.sourceId && row.source_id) bucket.sourceId = row.source_id
      bucket.lastAt = Math.max(bucket.lastAt, row.at)
      if (row.kind === 'startup') {
        bucket.runs += 1
        if (row.path === 'proxy') bucket.proxyRuns += 1
        else if (row.path === 'direct') bucket.directRuns += 1
        if (row.ok === 1) {
          bucket.okRuns += 1
          if (row.ms > 0) bucket.frames.push(row.ms)
        } else if (bucket.lastFailAt === null || row.at > bucket.lastFailAt) {
          bucket.lastFailAt = row.at
          bucket.lastFailReason = row.reason || `HTTP ${row.http_status ?? '未知'}`
        }
      } else if (row.kind === 'rebuffer') {
        bucket.rebuffers += 1
        bucket.rebufferMs += Math.max(0, row.ms)
      } else if (row.kind === 'fatal') {
        bucket.fatalCount += 1
        if (bucket.lastFailAt === null || row.at > bucket.lastFailAt) {
          bucket.lastFailAt = row.at
          bucket.lastFailReason = row.reason || `HTTP ${row.http_status ?? '未知'}`
        }
      }
    }
    const lines: PlaybackLineStat[] = [...buckets.entries()]
      .map(([lineId, bucket]) => {
        const frames = [...bucket.frames].sort((a, b) => a - b)
        return {
          lineId,
          sourceId: bucket.sourceId,
          runs: bucket.runs,
          okRuns: bucket.okRuns,
          startupFailures: bucket.runs - bucket.okRuns,
          startupRate: bucket.runs ? Math.round((bucket.okRuns / bucket.runs) * 1000) / 10 : null,
          p50Ms: quantile(frames, 0.5),
          p90Ms: quantile(frames, 0.9),
          proxyRuns: bucket.proxyRuns,
          directRuns: bucket.directRuns,
          rebuffers: bucket.rebuffers,
          rebufferMs: bucket.rebufferMs,
          fatalCount: bucket.fatalCount,
          lastAt: bucket.lastAt,
          lastFailAt: bucket.lastFailAt,
          lastFailReason: bucket.lastFailReason,
        }
      })
      .sort((a, b) => b.runs - a.runs || b.rebuffers - a.rebuffers || a.lineId.localeCompare(b.lineId))
    return { days, since, total: rows.length, lines }
  } catch (error) {
    return {
      ...base,
      unavailable: error instanceof Error ? error.message : '遥测表读取失败',
    }
  }
}