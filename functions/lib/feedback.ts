import type { RoomDatabase, RoomEnv } from './room'

export type FeedbackType = 'watermark' | 'unplayable' | 'wrong_episode' | 'poster_wrong' | 'other'
const TYPES: FeedbackType[] = ['watermark', 'unplayable', 'wrong_episode', 'poster_wrong', 'other']

export class FeedbackError extends Error {
  status: number
  code: string
  constructor(message: string, status = 400, code = 'invalid_request') {
    super(message)
    this.status = status
    this.code = code
  }
}

async function hashText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function createFeedbackTicket(request: Request, env: RoomEnv): Promise<{ id: number; ok: true }> {
  const db = env.ROOM_DB as RoomDatabase | undefined
  if (!db) throw new FeedbackError('数据库未配置', 503, 'db_unavailable')
  const text = await request.text()
  if (text.length > 16 * 1024) throw new FeedbackError('反馈内容过大', 413, 'body_too_large')
  let body: Record<string, unknown> = {}
  try {
    const parsed = text ? JSON.parse(text) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
  } catch {
    throw new FeedbackError('请求体不是合法 JSON', 400, 'invalid_json')
  }
  const type = String(body.type ?? '').trim() as FeedbackType
  if (!TYPES.includes(type)) throw new FeedbackError('反馈类型不合法', 400, 'invalid_type')
  const clip = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
  const titleId = clip(body.titleId, 80) || null
  const titleName = clip(body.titleName, 120) || null
  const lineId = clip(body.lineId, 240) || null
  const sourceId = clip(body.sourceId, 80) || (lineId ? lineId.split(':')[0] : null)
  const note = clip(body.note, 500) || null
  const role = clip(body.reporterRole, 20) || 'guest'
  const roomCode = clip(body.roomCode, 12).toUpperCase()
  const roomHash = roomCode ? await hashText(roomCode) : null
  const checkpointRaw = clip(body.checkpoint, 10)
  const checkpoint = ['start', 'mid', 'end'].includes(checkpointRaw) ? checkpointRaw : null
  const timeRaw = Number(body.timeSec)
  const timeSec = Number.isFinite(timeRaw) && timeRaw >= 0 && timeRaw <= 86400 ? Math.round(timeRaw) : null
  const duplicate = await db
    .prepare("SELECT id FROM feedback_tickets WHERE status = 'open' AND type = ? AND COALESCE(line_id, '') = COALESCE(?, '') AND at > ? ORDER BY id DESC LIMIT 1")
    .bind(type, lineId, Date.now() - 10 * 60_000)
    .first<{ id: number }>()
  if (duplicate?.id) return { id: duplicate.id, ok: true }
  const result = await db
    .prepare('INSERT INTO feedback_tickets (at, type, title_id, title_name, line_id, source_id, room_code_hash, reporter_role, note, checkpoint, time_sec, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'open\')')
    .bind(Date.now(), type, titleId, titleName, lineId, sourceId, roomHash, role, note, checkpoint, timeSec)
    .run()
  const id = Number((result.meta as { last_row_id?: number } | undefined)?.last_row_id ?? 0)
  return { id, ok: true }
}
