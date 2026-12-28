/**
 * 房间同步中转：用 Cloudflare D1 保存极小的播放状态。
 *
 * 优先走 WebRTC 直连；这里负责 WebRTC 不可用时的兜底持久化与跨网络同步。
 * 视频仍由各自浏览器直接拉流，只有播放/暂停/进度这类 < 8KB 的状态在这里中转。
 */

export type RoomStatement = {
  bind: (...values: unknown[]) => RoomStatement
  first: <T = unknown>() => Promise<T | null>
  run: () => Promise<{ success?: boolean }>
  all: <T = unknown>() => Promise<{ results?: T[] }>
}

export type RoomDatabase = {
  prepare: (query: string) => RoomStatement
  batch: (statements: RoomStatement[]) => Promise<unknown>
}

export type RoomEnv = {
  ROOM_DB?: RoomDatabase
  /** 仅用于测试/调参：覆盖房间空闲存活时长（毫秒）。 */
  ROOM_IDLE_TTL_MS?: string
  /** 房间实时通道（Durable Object）：占满时用来核对谁真的还连着。 */
  ROOM_WS?: {
    idFromName(name: string): unknown
    get(id: unknown): { fetch(input: Request): Promise<Response> }
  }
}

type RoomRow = {
  version: number
  state: string | null
  owner?: string
  clock?: number
  actor?: string
  seq?: number
  updated_at: number
  expires_at: number
}

type TakeoverMeta = {
  peerId: string
  at: number
  baseVersion: number
  reason: string
}

type PresenceRow = {
  client_id: string
  payload: string
  updated_at: number
}

type RoomBody = {
  clientId?: unknown
  state?: unknown
  presence?: unknown
  leave?: unknown
  /** 只有本地新开房才允许把空房间建出来；加入者不带这个标记，房码不存在就直说。 */
  create?: unknown
  /** 建房者解散房间：房号立刻失效，另一个人下次心跳就知道房间没了。 */
  dissolve?: unknown
  /** 可选 CAS：只有 rooms.version 等于该值且 Lamport 序胜出时才写入状态；用于接管换线防双头决策。 */
  expectedVersion?: unknown
}

type Presence = {
  ready: boolean
  buffering: boolean
  filmId?: string
  sourceId?: string
  time?: number
  duration?: number
  playing?: boolean
  waitingUser?: boolean
  updatedAt: number
}

const CODE_RE = /^[A-Z0-9]{6}$/
const CLIENT_RE = /^[A-Za-z0-9_-]{16,64}$/
const MAX_BODY_BYTES = 24 * 1024
const MAX_STATE_CHARS = 12 * 1024
const PRESENCE_TTL_MS = 30_000
// 心跳 5 秒一次；15 秒没心跳的座位一定是已经断掉的死会话（页面被杀、断网丢了）。
const PRESENCE_FRESH_MS = 15_000
const PRESENCE_KEEP_MS = 60_000
// 房间只服务两个人：进房硬上限是 2 个活跃客户端，读取时也按同样的上限取。
const MAX_PEERS = 2
// 房间租约：最后一次心跳之后还能活多久。所有人都不在了就自然到期回收。
// 不立刻删是为了抗住手机切后台、弱网重连、误刷新——那些都会造成几十秒的断链。
const ROOM_IDLE_TTL_MS = 10 * 60_000

function idleTtlMs(env: RoomEnv): number {
  const raw = Number(env.ROOM_IDLE_TTL_MS)
  if (!Number.isFinite(raw) || raw < 1000) return ROOM_IDLE_TTL_MS
  return Math.min(raw, 24 * 60 * 60_000)
}

/** 问实时通道「这间房现在谁还连着」。拿不到就返回 null，调用方保持原判。 */
export async function roomLivePeers(env: RoomEnv, code: string): Promise<Set<string> | null> {
  const binding = env.ROOM_WS
  if (!binding) return null
  // DO 不在线/卡住时必须能放弃：否则后台房间列表会被单个房间拖死。
  const work = (async (): Promise<Set<string> | null> => {
    const stub = binding.get(binding.idFromName(code))
    const response = await stub.fetch(new Request('https://room-ws.internal/peers', { signal: AbortSignal.timeout(1200) }))
    if (!response.ok) return null
    const body = (await response.json()) as { peers?: unknown }
    if (!Array.isArray(body.peers)) return null
    return new Set(body.peers.filter((id): id is string => typeof id === 'string'))
  })().catch(() => null)
  const giveUp = new Promise<null>(resolve => setTimeout(() => resolve(null), 1500))
  return Promise.race([work, giveUp])
}

export class RoomError extends Error {
  status: number
  code: string

  constructor(message: string, status = 400, code = 'invalid_request') {
    super(message)
    this.status = status
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, max)
}

function normalizePresence(value: unknown, now: number): Presence {
  if (!isRecord(value)) throw new RoomError('presence 必须是对象')
  const rawTime = Number(value.time)
  const rawDuration = Number(value.duration)
  return {
    ready: Boolean(value.ready),
    buffering: Boolean(value.buffering),
    filmId: cleanText(value.filmId, 120),
    sourceId: cleanText(value.sourceId, 120),
    // 只在轮询兜底路径里落库；实时通道的位置心跳不会走到这里。
    time: Number.isFinite(rawTime) && rawTime >= 0 ? Math.min(rawTime, 86_400) : undefined,
    duration: Number.isFinite(rawDuration) && rawDuration > 0 ? Math.min(rawDuration, 86_400) : undefined,
    playing: typeof value.playing === 'boolean' ? value.playing : undefined,
    waitingUser: typeof value.waitingUser === 'boolean' ? value.waitingUser : undefined,
    updatedAt: now,
  }
}

type StateMeta = {
  json: string
  clock: number
  actor: string
  seq: number
  takeover?: TakeoverMeta
}

function normalizeState(value: unknown): StateMeta | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new RoomError('state 必须是对象')
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    throw new RoomError('state 无法序列化')
  }
  if (serialized.length > MAX_STATE_CHARS) throw new RoomError('state 过大', 413, 'state_too_large')
  const rawTakeover = isRecord(value.takeover) ? value.takeover : null
  const takeover: TakeoverMeta | undefined = rawTakeover
    ? {
        peerId: cleanText(rawTakeover.peerId, 64) ?? '',
        at: Number(rawTakeover.at) || 0,
        baseVersion: Number(rawTakeover.baseVersion) || 0,
        reason: cleanText(rawTakeover.reason, 200) ?? '',
      }
    : undefined
  return {
    json: serialized,
    clock: Number(value.clock) || 0,
    actor: cleanText(value.by, 64) ?? '',
    seq: Number(value.seq) || 0,
    takeover,
  }
}

function normalizeExpectedVersion(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  const version = Number(value)
  if (!Number.isInteger(version) || version < 0) {
    throw new RoomError('expectedVersion 无效', 400, 'invalid_expected_version')
  }
  return version
}

async function auditTakeover(
  db: RoomDatabase,
  code: string,
  state: StateMeta,
  actor: string,
  expectedVersion: number | undefined,
  accepted: boolean,
  conflictVersion: number | null,
): Promise<void> {
  if (!state.takeover) return
  try {
    await db
      .prepare(
        'INSERT INTO security_events (at, kind, ip, country, region, city, path, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        Date.now(),
        'room_takeover',
        '',
        '',
        '',
        '',
        `/api/room/${code}`,
        JSON.stringify({
          code,
          actor,
          peerId: state.takeover.peerId,
          reason: state.takeover.reason,
          baseVersion: state.takeover.baseVersion,
          expectedVersion: expectedVersion ?? null,
          accepted,
          conflictVersion,
          clock: state.clock,
          seq: state.seq,
        }),
      )
      .run()
  } catch {
    // 审计表在极老环境缺失时不阻断房间换线；生产已存在 security_events。
  }
}

async function readBody(request: Request): Promise<RoomBody> {
  const text = await request.text()
  if (!text) return {}
  if (text.length > MAX_BODY_BYTES) throw new RoomError('请求体过大', 413, 'body_too_large')
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) throw new RoomError('请求体必须是 JSON 对象')
    return parsed as RoomBody
  } catch (error) {
    if (error instanceof RoomError) throw error
    throw new RoomError('请求体不是合法 JSON')
  }
}

function requireClientId(value: unknown): string {
  if (typeof value !== 'string' || !CLIENT_RE.test(value)) {
    throw new RoomError('clientId 无效', 400, 'invalid_client')
  }
  return value
}

function parseState(row: RoomRow | null): unknown {
  if (!row?.state) return null
  try {
    return JSON.parse(row.state) as unknown
  } catch {
    return null
  }
}

function parsePresence(row: PresenceRow): Presence | null {
  try {
    const parsed: unknown = JSON.parse(row.payload)
    if (!isRecord(parsed)) return null
    return {
      ready: Boolean(parsed.ready),
      buffering: Boolean(parsed.buffering),
      filmId: cleanText(parsed.filmId, 120),
      sourceId: cleanText(parsed.sourceId, 120),
      waitingUser: typeof parsed.waitingUser === 'boolean' ? parsed.waitingUser : undefined,
      updatedAt: Number(parsed.updatedAt) || row.updated_at,
    }
  } catch {
    return null
  }
}

export async function handleRoomRequest(
  request: Request,
  env: RoomEnv,
  code: string,
  url: URL,
): Promise<{ status: number; body: unknown }> {
  if (!CODE_RE.test(code)) {
    return { status: 400, body: { error: '房码格式无效', code: 'invalid_room_code' } }
  }
  const db = env.ROOM_DB
  if (!db) {
    return { status: 503, body: { error: '房间中转未配置', code: 'room_relay_unavailable' } }
  }

  const now = Date.now()

  if (request.method === 'GET' || request.method === 'HEAD') {
    const since = Number(url.searchParams.get('since') ?? '0') || 0
    const room = await db
      .prepare('SELECT version, state, owner, updated_at, expires_at FROM rooms WHERE code = ?')
      .bind(code)
      .first<RoomRow>()

    // 过期的房间等价于不存在：不许旧房号复活成 10 分钟前的旧进度，顺手物理清掉。
    if (room && Number(room.expires_at) < now) {
      await db
        .batch([
          db.prepare('DELETE FROM presence WHERE code = ?').bind(code),
          db.prepare('DELETE FROM rooms WHERE code = ?').bind(code),
        ])
        .catch(() => undefined)
      return {
        status: 200,
        body: { version: 0, state: null, updatedAt: 0, presence: {}, expired: true },
      }
    }

    const presenceRows = await db
      .prepare(
        'SELECT client_id, payload, updated_at FROM presence WHERE code = ? AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?',
      )
      .bind(code, now - PRESENCE_TTL_MS, MAX_PEERS)
      .all<PresenceRow>()

    const presence: Record<string, Presence> = {}
    for (const row of presenceRows.results ?? []) {
      const payload = parsePresence(row)
      if (payload) presence[row.client_id] = payload
    }

    const version = Number(room?.version) || 0
    return {
      status: 200,
      body: {
        version,
        // 房主（建房者）clientId：guest 用它判断房主是否在场/离线，无需暴露其它身份。
        owner: room?.owner ?? '',
        // 房间被建房者解散后，轮询拿到的是空快照。显式给 gone，轮询端才能立刻退出，
        // 不至于对着一个不存在的房号一直 500ms 空转。
        gone: !room,
        // 没有新版本就不重复下发完整状态，减少移动网络的轮询体积。
        state: room && version > since ? parseState(room) : null,
        updatedAt: Number(room?.updated_at) || 0,
        presence,
      },
    }
  }

  if (request.method !== 'POST') {
    return { status: 405, body: { error: '只支持 GET / POST', code: 'method_not_allowed' } }
  }

  const body = await readBody(request)
  const clientId = requireClientId(body.clientId)
  const state = normalizeState(body.state)
  const expectedVersion = normalizeExpectedVersion(body.expectedVersion)
  const presence = body.presence === undefined ? undefined : normalizePresence(body.presence, now)
  const leave = Boolean(body.leave)
  // final 只在「真的退出房间」时由前端带上；刷新/挑片/切后台一律不带。
  const final = leave && Boolean(body.final)
  const expiresAt = now + idleTtlMs(env)

  // 过期房间先整行清掉，避免本次只带 presence 时把旧的 state 继承下来。
  const existing = await db
    .prepare('SELECT expires_at FROM rooms WHERE code = ?')
    .bind(code)
    .first<{ expires_at: number }>()
  const stale = Boolean(existing) && Number(existing?.expires_at) < now
  const create = Boolean(body.create)
  const exists = Boolean(existing) && !stale

  // 输错一位房码，原来会在这里凭空建一个空房间，两边都以为进对了。
  // 只有本地新开房的请求可以 create；加入/心跳一律要求房间已存在。
  if (!create && !exists) {
    if (leave) {
      return { status: 200, body: { ok: true, version: 0, state: null, updatedAt: now, released: true } }
    }
    return {
      status: 404,
      body: { error: '这个房码没有对应的房间，可能输错了，或者房间已经过期', code: 'room_not_found' },
    }
  }

  // 建房间的人可以解散房间。先验证 owner，再删；不解散别人的房。
  if (Boolean(body.dissolve)) {
    if (!exists) {
      return { status: 200, body: { ok: true, dissolved: true } }
    }
    const roomOwner = await db
      .prepare('SELECT owner FROM rooms WHERE code = ?')
      .bind(code)
      .first<{ owner?: string }>()
    if (!roomOwner?.owner || roomOwner.owner !== clientId) {
      return { status: 403, body: { error: '只有建房间的人可以解散这个房间', code: 'not_room_owner' } }
    }
    await db
      .batch([
        db.prepare('DELETE FROM presence WHERE code = ?').bind(code),
        db.prepare('DELETE FROM rooms WHERE code = ?').bind(code),
      ])
      .catch(() => undefined)
    return { status: 200, body: { ok: true, dissolved: true, version: 0, state: null, presence: {} } }
  }

  // 双人房间的硬上限：第三个客户端不能把双方的状态通道挤掉。
  // 只统计 TTL 内的心跳；同一 clientId 重连/刷新始终放行。
  const activePeers = await db
    .prepare('SELECT client_id FROM presence WHERE code = ? AND updated_at >= ? LIMIT 3')
    .bind(code, now - PRESENCE_TTL_MS)
    .all<{ client_id: string }>()
  const activeIds = (activePeers.results ?? []).map(row => row.client_id)
  if (!leave && !activeIds.includes(clientId) && activeIds.length >= 2) {
    // 房间只有两个座位，但被杀掉的页面会留下一条不再心跳的 presence，
    // 它能把真正的第二个人挡在门外（前端只拿到 room_full 就直接放弃了）。
    // 占满时向实时通道要一份在线名单：不在名单里、且已经错过至少一拍心跳的座位，
    // 判为幽灵直接释放。DO 不可用时保持原行为，宁严不松。
    const live = await livePeers(env, code)
    if (live) {
      for (const id of activeIds) {
        if (live.has(id)) continue
        const row = await db
          .prepare('SELECT updated_at FROM presence WHERE code = ? AND client_id = ?')
          .bind(code, id)
          .first<{ updated_at: number }>()
        if (!row || Number(row.updated_at) >= now - PRESENCE_FRESH_MS) continue
        await db.prepare('DELETE FROM presence WHERE code = ? AND client_id = ?').bind(code, id).run()
      }
    }
    const afterPeers = await db
      .prepare('SELECT client_id FROM presence WHERE code = ? AND updated_at >= ? LIMIT 3')
      .bind(code, now - PRESENCE_TTL_MS)
      .all<{ client_id: string }>()
    const afterIds = (afterPeers.results ?? []).map(row => row.client_id)
    if (!afterIds.includes(clientId) && afterIds.length >= 2) {
      return { status: 409, body: { error: '房间已满，最多 2 人', code: 'room_full' } }
    }
  }

  const statements: RoomStatement[] = []

  if (stale) {
    statements.push(db.prepare('DELETE FROM rooms WHERE code = ?').bind(code))
    statements.push(db.prepare('DELETE FROM presence WHERE code = ?').bind(code))
  }

  // 清理同一房间内已过期的心跳，避免 D1 表无限增长。
  statements.push(
    db
      .prepare('DELETE FROM presence WHERE code = ? AND updated_at < ?')
      .bind(code, now - PRESENCE_KEEP_MS),
  )

  if (state !== undefined) {
    statements.push(
      db
        .prepare(
          `INSERT INTO rooms (code, owner, version, state, clock, actor, seq, updated_at, expires_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(code) DO UPDATE SET
             version = rooms.version + 1,
             state = excluded.state,
             clock = excluded.clock,
             actor = excluded.actor,
             seq = excluded.seq,
             owner = CASE WHEN rooms.owner = '' THEN excluded.owner ELSE rooms.owner END,
             updated_at = excluded.updated_at,
             expires_at = excluded.expires_at
           WHERE (excluded.clock > rooms.clock
              OR (excluded.clock = rooms.clock AND excluded.actor > rooms.actor)
              OR (excluded.clock = rooms.clock AND excluded.actor = rooms.actor AND excluded.seq > rooms.seq))
             AND (? IS NULL OR rooms.version = ?)`,
        )
        .bind(code, clientId, state.json, state.clock, state.actor, state.seq, now, expiresAt, expectedVersion ?? null, expectedVersion ?? null),
    )
    // 裁决失败（并发乱序）时租约仍要续上，否则活跃房间会被自己的旧 clock 冻死。
    statements.push(
      db.prepare('UPDATE rooms SET expires_at = ? WHERE code = ? AND expires_at < ?').bind(expiresAt, code, expiresAt),
    )
  } else {
    // 仅心跳/进房时创建房间，不推进版本。
    statements.push(
      db
        .prepare(
          `INSERT INTO rooms (code, owner, version, state, updated_at, expires_at)
           VALUES (?, ?, 0, NULL, ?, ?)
           ON CONFLICT(code) DO UPDATE SET
             owner = CASE WHEN rooms.owner = '' THEN excluded.owner ELSE rooms.owner END,
             updated_at = excluded.updated_at,
             expires_at = excluded.expires_at`,
        )
        .bind(code, clientId, now, expiresAt),
    )
  }

  if (leave) {
    statements.push(db.prepare('DELETE FROM presence WHERE code = ? AND client_id = ?').bind(code, clientId))
    // 只有「真退出」才允许回收：挑片、刷新、切后台都是 soft leave，房间必须留给对方。
    if (final) {
      statements.push(
        db
          .prepare(
            `DELETE FROM rooms WHERE code = ?
             AND NOT EXISTS (SELECT 1 FROM presence WHERE code = ? AND updated_at >= ?)`,
          )
          .bind(code, code, now - PRESENCE_TTL_MS),
      )
    }
  } else if (presence) {
    statements.push(
      db
        .prepare(
          `INSERT INTO presence (code, client_id, payload, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(code, client_id) DO UPDATE SET
             payload = excluded.payload,
             updated_at = excluded.updated_at`,
        )
        .bind(code, clientId, JSON.stringify(presence), now),
    )
  }

  await db.batch(statements)

  const room = await db
    .prepare('SELECT version, state, owner, clock, actor, seq, updated_at, expires_at FROM rooms WHERE code = ?')
    .bind(code)
    .first<RoomRow>()

  if (state !== undefined) {
    const applied =
      Boolean(room) &&
      (expectedVersion === undefined || Number(room?.version) === expectedVersion + 1) &&
      room?.actor === state.actor &&
      Number(room?.seq) === state.seq
    if (expectedVersion !== undefined && !applied) {
      const conflictVersion = Number(room?.version) || 0
      await auditTakeover(db, code, state, clientId, expectedVersion, false, conflictVersion)
      return {
        status: 409,
        body: {
          error: '房间状态已被另一端更新，请基于最新状态重试',
          code: 'version_conflict',
          version: conflictVersion,
          owner: room?.owner ?? '',
          state: parseState(room),
          updatedAt: Number(room?.updated_at) || now,
        },
      }
    }
    await auditTakeover(db, code, state, clientId, expectedVersion, true, null)
  }

  return {
    status: 200,
    body: {
      ok: true,
      version: Number(room?.version) || 0,
      owner: room?.owner ?? '',
      state: parseState(room),
      updatedAt: Number(room?.updated_at) || now,
      released: !room,
    },
  }
}
