import type { RoomDatabase, RoomEnv } from './room'
import { roomLivePeers } from './room'
import { probeCmsSource, type CmsSourceConfig } from './cms'
import {
  addBlocked,
  clearVisits,
  clientIp,
  geoFromRequest,
  getTrafficInsights,
  listBlocked,
  listSecurityEvents,
  listVisits,
  removeBlocked,
  securityKindCounts,
} from './access'
import { getPlaybackStats } from './playback'
import homeCurated from './home-curated.json'

/**
 * 后台控制台 V1（owner 控制面）。
 *
 * 门禁：单管理员令牌 ADMIN_TOKEN（Cloudflare secret），常数时间比较，fail-closed。
 * 能力：片源运行时增删改启停 + 连通性测试；白名单键值配置；健康总览。
 * 不做：账号 / 角色 / 报表 / 审计。所有写接口都在 /api/admin/* 下，无令牌碰不到。
 */

export type AdminEnv = RoomEnv & { ADMIN_TOKEN?: string; ADMIN_TOKEN_HASH?: string }

export class AdminError extends Error {
  status: number
  code: string
  constructor(message: string, status = 400, code = 'invalid_request') {
    super(message)
    this.status = status
    this.code = code
  }
}

/** 白名单配置键 + 默认值。只允许这些键写入，杜绝任意键注入。 */
export const CONFIG_DEFAULTS: Record<string, string> = {
  maintenance: '0',
  maintenance_message: '系统维护中，稍后再来',
  hls_proxy_enabled: '1',
  cms_max_query_len: '80',
  rate_limit_enabled: '1',
  rl_content_per_min: '60',
  rl_hls_per_min: '600',
  rl_room_per_min: '120',
  auto_block_enabled: '1',
  auto_block_threshold: '3',
  auto_block_minutes: '10',
}
export const CONFIG_KEYS = Object.keys(CONFIG_DEFAULTS)

const CONFIG_TTL_MS = 3000
let configCache: { at: number; map: Record<string, string> } | null = null

/** 运行时配置（~3s isolate 缓存）：DB 值覆盖默认值，只认白名单键。D1 异常回退默认。 */
export async function loadConfigCached(env: AdminEnv): Promise<Record<string, string>> {
  const now = Date.now()
  if (configCache && now - configCache.at < CONFIG_TTL_MS) return configCache.map
  const map: Record<string, string> = { ...CONFIG_DEFAULTS }
  try {
    if (env.ROOM_DB) {
      const { results } = await env.ROOM_DB.prepare('SELECT key, value FROM app_config').all<{ key: string; value: string }>()
      for (const row of results ?? []) {
        if (row.key in map) map[row.key] = row.value
      }
    }
  } catch {
    // 回退默认
  }
  configCache = { at: now, map }
  return map
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index)
  return diff === 0
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 令牌门禁：优先只认 ADMIN_TOKEN_HASH（sha256 hex），未配置哈希才回退旧明文；绝不裸奔。 */
export async function assertAdmin(request: Request, env: AdminEnv): Promise<void> {
  const got = (request.headers.get('x-admin-token') ?? '').trim()
  const expectedHash = (env.ADMIN_TOKEN_HASH ?? '').trim().toLowerCase()
  if (/^[0-9a-f]{64}$/.test(expectedHash)) {
    if (!got) throw new AdminError('令牌无效', 401, 'unauthorized')
    const actual = await sha256Hex(got)
    if (!safeEqual(actual, expectedHash)) throw new AdminError('令牌无效', 401, 'unauthorized')
    return
  }
  const expected = (env.ADMIN_TOKEN ?? '').trim()
  if (!expected) throw new AdminError('后台未配置令牌', 503, 'admin_not_configured')
  if (!got || !safeEqual(got, expected)) throw new AdminError('令牌无效', 401, 'unauthorized')
}

export function sourceDedupeKey(name: string, api: string): string {
  const normalized = name.toLowerCase().replace(/[\s\-_:：·,，.。!！?？'"“”‘’()（）\[\]【】_/|]+/g, '').replace(/资源站$|资源$|采集站$|站$/,'')
  let host = ''
  try { host = new URL(api).hostname.toLowerCase() } catch { host = api.toLowerCase() }
  return `${normalized}|${host}`
}

async function writeAudit(
  env: AdminEnv,
  actor: string,
  action: string,
  entityType: string,
  entityId: string,
  before: unknown,
  after: unknown,
  reason = '',
): Promise<void> {
  try {
    await db(env)
      .prepare('INSERT INTO audit_logs (at, actor, action, entity_type, entity_id, before_json, after_json, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(Date.now(), actor.slice(0, 80), action, entityType, entityId, JSON.stringify(before ?? null), JSON.stringify(after ?? null), reason.slice(0, 300))
      .run()
  } catch {
    // 审计表未迁移时不阻断主操作（部署顺序由迁移先行保证）
  }
}

export type CleanlinessPayload = {
  sources: string[]
  /** 兼容旧客户端字段：源站级 clean 不再直接产生前台干净标签，恒为空数组。 */
  verifiedClean: string[]
  cleanLines: string[]
  dirtyLines: string[]
  blockedLines: string[]
  updatedAt: number
}

type LineCheckRow = { line_id: string; checkpoint: string; result: string; checked_at: number }

/** 汇总线路三点抽检：最近一次任一点 dirty 即 dirty；三点都 clean 才 clean；其余 unknown。 */
function summarizeChecks(rows: Array<{ line_id: string; checkpoint: string; result: string; checked_at: number }>): Map<string, 'clean' | 'dirty' | 'unknown'> {
  const latest = new Map<string, Map<string, string>>()
  const ordered = [...rows].sort((a, b) => b.checked_at - a.checked_at)
  for (const row of ordered) {
    let map = latest.get(row.line_id)
    if (!map) {
      map = new Map()
      latest.set(row.line_id, map)
    }
    if (!map.has(row.checkpoint)) map.set(row.checkpoint, row.result)
  }
  const out = new Map<string, 'clean' | 'dirty' | 'unknown'>()
  for (const [lineId, map] of latest) {
    const results = [...map.values()]
    if (results.includes('dirty')) out.set(lineId, 'dirty')
    else if (map.get('start') === 'clean' && map.get('mid') === 'clean' && map.get('end') === 'clean') out.set(lineId, 'clean')
    else out.set(lineId, 'unknown')
  }
  return out
}

async function loadLineStateSets(env: AdminEnv): Promise<{ clean: Set<string>; dirty: Set<string>; blocked: Set<string>; sourceDirty: Set<string>; sourceBlocked: Set<string> }> {
  const database = db(env)
  const clean = new Set<string>()
  const dirty = new Set<string>()
  const blocked = new Set<string>()
  const sourceDirty = new Set<string>()
  const sourceBlocked = new Set<string>()
  const sources = await database.prepare('SELECT id, cleanliness FROM cms_sources').all<{ id: string; cleanliness: string }>().catch(() => ({ results: [] as Array<{ id: string; cleanliness: string }> }))
  for (const row of sources.results ?? []) {
    if (row.cleanliness === 'dirty') sourceDirty.add(row.id)
    else if (row.cleanliness === 'blocked') sourceBlocked.add(row.id)
  }
  const lineRows = await database.prepare("SELECT id, source_id, cleanliness_override FROM title_lines WHERE enabled = 1 AND cleanliness_override IS NOT NULL LIMIT 5000").all<{ id: string; source_id: string; cleanliness_override: string }>().catch(() => ({ results: [] as Array<{ id: string; source_id: string; cleanliness_override: string }> }))
  for (const row of lineRows.results ?? []) {
    const sourceId = row.source_id || row.id.split(':')[0] || ''
    if (sourceBlocked.has(sourceId)) blocked.add(row.id)
    else if (sourceDirty.has(sourceId)) dirty.add(row.id)
    else if (row.cleanliness_override === 'blocked') blocked.add(row.id)
    else if (row.cleanliness_override === 'dirty') dirty.add(row.id)
    else if (row.cleanliness_override === 'clean') clean.add(row.id)
  }
  const checkRows = await database.prepare('SELECT line_id, checkpoint, result, checked_at FROM line_cleanliness_checks ORDER BY checked_at DESC, id DESC LIMIT 5000').all<LineCheckRow>().catch(() => ({ results: [] as LineCheckRow[] }))
  for (const [lineId, state] of summarizeChecks(checkRows.results ?? [])) {
    const sourceId = lineId.split(':')[0] || ''
    if (sourceBlocked.has(sourceId) || blocked.has(lineId)) { clean.delete(lineId); blocked.add(lineId); continue }
    if (sourceDirty.has(sourceId) || state === 'dirty') { clean.delete(lineId); dirty.add(lineId); continue }
    if (state === 'clean') clean.add(lineId)
  }
  for (const lineId of dirty) clean.delete(lineId)
  for (const lineId of blocked) { clean.delete(lineId); dirty.delete(lineId) }
  return { clean, dirty, blocked, sourceDirty, sourceBlocked }
}

export async function loadSourceCleanliness(env: AdminEnv): Promise<CleanlinessPayload> {
  try {
    const database = db(env)
    const { results } = await database
      .prepare("SELECT id, name, cleanliness FROM cms_sources WHERE cleanliness IN ('dirty','blocked') AND COALESCE(merged_into_id, '') = ''")
      .all<{ id: string; name: string; cleanliness: string }>()
    const dirtySources = results ?? []
    const states = await loadLineStateSets(env)
    // 兼容旧字段 sources 仍返回已知脏/屏蔽源站；clean 只能来自线路级抽检。
    return {
      sources: dirtySources.flatMap(row => [row.id, row.name]),
      verifiedClean: [],
      cleanLines: [...states.clean],
      dirtyLines: [...states.dirty],
      blockedLines: [...states.blocked],
      updatedAt: Date.now(),
    }
  } catch {
    const cfg = await loadConfigCached(env)
    const parse = (raw: string | undefined) => (raw ?? '').split(/[\n,，、;；]+/).map(item => item.trim()).filter(Boolean)
    return { sources: parse(cfg.cms_dirty_sources), verifiedClean: [], cleanLines: [], dirtyLines: [], blockedLines: [], updatedAt: Date.now() }
  }
}

async function recomputeCleanLineCounts(env: AdminEnv): Promise<void> {
  try {
    await db(env).prepare(
      `UPDATE titles SET clean_line_count = COALESCE((
         SELECT COUNT(*) FROM title_lines tl
          WHERE tl.title_id = titles.id AND tl.enabled = 1 AND tl.cleanliness_override = 'clean'
            AND NOT EXISTS (SELECT 1 FROM cms_sources cs WHERE cs.id = tl.source_id AND cs.cleanliness IN ('dirty','blocked'))
       ), 0), updated_at = ?`,
    ).bind(Date.now()).run()
  } catch {
    // 迁移未执行时不让主流程 500
  }
}

function normalizeTitleLookup(value: string): string {
  return value.trim().toLowerCase().replace(/[。.·\s:：!！?？'"“”‘’()（）\[\]【】_\-]/g, '')
}

async function resolveTitleIdForCheck(env: AdminEnv, titleIdRaw: string, titleName: string): Promise<string> {
  const database = db(env)
  if (titleIdRaw) {
    const hit = await database.prepare('SELECT id FROM titles WHERE id = ?').bind(titleIdRaw).first<{ id: string }>().catch(() => null)
    if (hit?.id) return hit.id
  }
  const target = normalizeTitleLookup(titleName || titleIdRaw)
  if (target) {
    const rows = await database.prepare('SELECT id, canonical_title FROM titles').all<{ id: string; canonical_title: string }>().catch(() => ({ results: [] as Array<{ id: string; canonical_title: string }> }))
    const match = (rows.results ?? []).find(row => normalizeTitleLookup(row.canonical_title) === target)
    if (match?.id) return match.id
  }
  return titleIdRaw || 'unknown'
}

async function checkStateOfLine(env: AdminEnv, lineId: string): Promise<'clean' | 'dirty' | 'unknown'> {
  const rows = await db(env).prepare('SELECT line_id, checkpoint, result, checked_at FROM line_cleanliness_checks WHERE line_id = ? ORDER BY checked_at DESC, id DESC LIMIT 200').bind(lineId).all<LineCheckRow>().catch(() => ({ results: [] as LineCheckRow[] }))
  return summarizeChecks(rows.results ?? []).get(lineId) ?? 'unknown'
}

async function syncTitleLineCleanliness(env: AdminEnv, lineId: string, titleId: string, sourceId: string, state: 'clean' | 'dirty' | 'unknown'): Promise<void> {
  if (state === 'unknown') return
  try {
    await db(env).prepare(
      `INSERT INTO title_lines (id, title_id, source_id, playable_status, cleanliness_override, enabled, updated_at)
       VALUES (?, ?, ?, 'unknown', ?, 1, ?)
       ON CONFLICT(id) DO UPDATE SET
         title_id = CASE WHEN title_lines.title_id = 'unknown' THEN excluded.title_id ELSE title_lines.title_id END,
         source_id = CASE WHEN title_lines.source_id = '' THEN excluded.source_id ELSE title_lines.source_id END,
         cleanliness_override = excluded.cleanliness_override,
         enabled = CASE WHEN excluded.cleanliness_override = 'blocked' THEN 0 ELSE 1 END,
         updated_at = excluded.updated_at`,
    ).bind(lineId, titleId || 'unknown', sourceId || lineId.split(':')[0] || '', state, Date.now()).run()
  } catch {
    // ignore
  }
}

async function recordLineCheck(env: AdminEnv, body: Record<string, unknown>, actor: string): Promise<Record<string, unknown>> {
  const lineId = str(body.lineId, 'lineId', 240)
  if (!/^[\p{L}\p{N}_.:\- ]{1,240}$/u.test(lineId)) throw new AdminError('lineId 格式不合法', 400, 'invalid_line')
  const checkpoint = str(body.checkpoint, '抽检位置', 12)
  if (!['start', 'mid', 'end'].includes(checkpoint)) throw new AdminError('抽检位置只能是 start / mid / end', 400, 'invalid_checkpoint')
  const result = str(body.result, '抽检结果', 12)
  if (!['clean', 'dirty'].includes(result)) throw new AdminError('抽检结果只能是 clean / dirty', 400, 'invalid_result')
  const titleName = str(body.titleName, '片名', 120, false)
  const titleIdRaw = str(body.titleId, 'titleId', 80, false)
  const sourceId = str(body.sourceId, 'sourceId', 80, false) || lineId.split(':')[0] || ''
  const sourceName = str(body.sourceName, '片源名', 80, false)
  const note = str(body.note, '备注', 300, false)
  const timeRaw = Number(body.timeSec)
  const timeSec = Number.isFinite(timeRaw) && timeRaw >= 0 && timeRaw <= 86400 ? Math.round(timeRaw) : null
  const database = db(env)
  const titleId = await resolveTitleIdForCheck(env, titleIdRaw, titleName)
  const beforeState = await checkStateOfLine(env, lineId)
  const insert = await database.prepare(
    'INSERT INTO line_cleanliness_checks (title_id, title_name, line_id, source_id, source_name, checkpoint, result, time_sec, note, checked_by, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(titleId, titleName || null, lineId, sourceId, sourceName || null, checkpoint, result, timeSec, note || null, actor.slice(0, 80) || 'manual', Date.now()).run()
  const afterState = await checkStateOfLine(env, lineId)
  await syncTitleLineCleanliness(env, lineId, titleId, sourceId, afterState)
  await recomputeCleanLineCounts(env)
  await writeAudit(env, actor, 'line_check_record', 'line', lineId, { state: beforeState, title_id: titleId }, { state: afterState, checkpoint, result, time_sec: timeSec, note }, note)
  const id = Number((insert.meta as { last_row_id?: number } | undefined)?.last_row_id ?? 0)
  return { id, lineId, titleId, checkpoint, result, state: afterState, clean_line_count: await getTitleCleanCount(env, titleId) }
}

async function getTitleCleanCount(env: AdminEnv, titleId: string): Promise<number> {
  if (!titleId || titleId === 'unknown') return 0
  const row = await db(env).prepare('SELECT clean_line_count FROM titles WHERE id = ?').bind(titleId).first<{ clean_line_count: number }>().catch(() => null)
  return Number(row?.clean_line_count ?? 0)
}

async function listLineChecks(env: AdminEnv, params: URLSearchParams): Promise<{ checks: Array<Record<string, unknown>>; cleanLineCounts: Record<string, number>; updatedAt: number }> {
  const database = db(env)
  const lineId = (params.get('lineId') ?? '').trim()
  const limit = Math.min(200, Math.max(1, Number(params.get('limit') ?? '80') || 80))
  let rows: Array<Record<string, unknown>> = []
  try {
    const result = lineId
      ? await database.prepare('SELECT * FROM line_cleanliness_checks WHERE line_id = ? ORDER BY id DESC LIMIT ?').bind(lineId, limit).all<Record<string, unknown>>()
      : await database.prepare('SELECT * FROM line_cleanliness_checks ORDER BY id DESC LIMIT ?').bind(limit).all<Record<string, unknown>>()
    rows = result.results ?? []
  } catch { rows = [] }
  const counts = await database.prepare('SELECT id, clean_line_count FROM titles').all<{ id: string; clean_line_count: number }>().catch(() => ({ results: [] as Array<{ id: string; clean_line_count: number }> }))
  return { checks: rows, cleanLineCounts: Object.fromEntries((counts.results ?? []).map(row => [row.id, Number(row.clean_line_count) || 0])), updatedAt: Date.now() }
}


function db(env: AdminEnv): RoomDatabase {
  if (!env.ROOM_DB) throw new AdminError('数据库未配置', 503, 'db_unavailable')
  return env.ROOM_DB
}

type SourceRow = CmsSourceConfig & {
  enabled: number
  sort: number
  updated_at: number
  /** 批量导入带过来的元信息，老库没有这些列时全靠下面 listSources 的兜底 */
  site?: string | null
  total?: number | null
  kind?: string | null
  origin?: string | null
  is_adult?: number | null
  last_ok?: number | null
  last_ms?: number | null
  last_checked?: number | null
  fail_count?: number | null
  last_error?: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text()
  if (text.length > 64 * 1024) throw new AdminError('请求体过大', 413, 'body_too_large')
  if (!text) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new AdminError('请求体不是合法 JSON', 400, 'invalid_json')
  }
  if (!isRecord(parsed)) throw new AdminError('请求体必须是对象', 400, 'invalid_body')
  return parsed
}

function str(value: unknown, field: string, max: number, required = true): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) {
    if (required) throw new AdminError(`${field} 不能为空`, 400, 'invalid_field')
    return ''
  }
  if (text.length > max) throw new AdminError(`${field} 过长`, 400, 'invalid_field')
  return text
}

function validApi(value: unknown): string {
  const api = str(value, 'api', 500)
  let url: URL
  try {
    url = new URL(api)
  } catch {
    throw new AdminError('api 不是合法地址', 400, 'invalid_api')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new AdminError('api 只支持 http / https', 400, 'invalid_api')
  return api
}

function validId(value: unknown): string {
  const id = str(value, 'id', 40)
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new AdminError('id 只允许字母数字下划线连字符', 400, 'invalid_id')
  return id
}

async function listSources(env: AdminEnv): Promise<SourceRow[]> {
  // 用 SELECT * 而不是列清单：批量导入的扩展列是后加的，老库/没跑迁移时也不能整页 500。
  // 最近一次探测错误直接从测速流水里带出来，后台能说清「为什么停用」；流水表不存在时回退基础查询。
  let rows: SourceRow[] = []
  try {
    const { results } = await db(env)
      .prepare(
        `SELECT c.*, (SELECT p.error FROM cms_probe_log p WHERE p.source_id = c.id ORDER BY p.id DESC LIMIT 1) AS last_error
         FROM cms_sources c ORDER BY c.sort, c.id`,
      )
      .all<SourceRow>()
    rows = results ?? []
  } catch {
    const { results } = await db(env).prepare('SELECT * FROM cms_sources ORDER BY sort, id').all<SourceRow>()
    rows = results ?? []
  }
  const cleanlinessRank = (value: string | undefined) => value === 'clean' ? 0 : value === 'dirty' ? 2 : value === 'blocked' ? 3 : 1
  return rows.map(row => ({
    ...row,
    enabled: Number(row.enabled) === 1 ? 1 : 0,
    sort: Number(row.sort) || 0,
    is_adult: Number(row.is_adult) || 0,
    fail_count: Number(row.fail_count) || 0,
  })).sort((a, b) => cleanlinessRank(a.cleanliness) - cleanlinessRank(b.cleanliness) || a.sort - b.sort || a.id.localeCompare(b.id))
}

/** 批量导入：按 api 去重（忽略结尾斜杠差异），已有源只更新元信息，不动它的启用状态。 */
async function importSources(
  env: AdminEnv,
  body: Record<string, unknown>,
): Promise<{ added: number; updated: number; skipped: number; total: number; errors: string[] }> {
  const raw = body.items
  if (!Array.isArray(raw)) throw new AdminError('items 必须是数组', 400, 'invalid_items')
  if (raw.length === 0) throw new AdminError('没有可导入的源站', 400, 'empty_items')
  if (raw.length > 300) throw new AdminError('单次最多导入 300 条，分批来', 400, 'too_many_items')

  const database = db(env)
  const existing = await database.prepare('SELECT id, api FROM cms_sources').all<{ id: string; api: string }>()
  const byApi = new Map<string, string>()
  const norm = (value: string) => value.trim().replace(/\/+$/, '').toLowerCase()
  for (const row of existing.results ?? []) byApi.set(norm(row.api), row.id)

  const head = await database.prepare('SELECT MAX(sort) AS m FROM cms_sources').first<{ m: number | null }>()
  let nextSort = Number(head?.m ?? -1) + 1
  const now = Date.now()
  const errors: string[] = []
  const statements: D1PreparedStatement[] = []
  let added = 0
  let updated = 0
  let skipped = 0

  raw.forEach((entry, index) => {
    if (!isRecord(entry)) {
      skipped += 1
      errors.push(`第 ${index + 1} 条不是对象`)
      return
    }
    let name: string
    let api: string
    try {
      name = str(entry.name, '名称', 40)
      api = validApi(entry.api)
    } catch (error) {
      skipped += 1
      errors.push(`第 ${index + 1} 条：${error instanceof Error ? error.message : '字段不合法'}`)
      return
    }
    const site = typeof entry.site === 'string' ? entry.site.trim().slice(0, 200) : null
    const total = Number.isFinite(Number(entry.total)) ? Math.max(0, Math.round(Number(entry.total))) : null
    const ms = Number.isFinite(Number(entry.ms)) ? Math.max(0, Math.round(Number(entry.ms))) : null
    const kind = typeof entry.kind === 'string' ? entry.kind.trim().slice(0, 20) : null
    const origin = typeof entry.source === 'string' ? entry.source.trim().slice(0, 40) : null
    const isAdult =
      typeof entry.isAdult === 'boolean' ? (entry.isAdult ? 1 : 0) : entry.isAdult === 1 || entry.isAdult === 0 ? entry.isAdult : null
    const hitId = byApi.get(norm(api))
    if (hitId) {
      updated += 1
      statements.push(
        database
          .prepare(
            `UPDATE cms_sources SET name = ?, site = COALESCE(?, site), total = COALESCE(?, total),
               kind = COALESCE(?, kind), origin = COALESCE(?, origin), is_adult = COALESCE(?, is_adult),
               last_ms = COALESCE(?, last_ms), updated_at = ? WHERE id = ?`,
          )
          .bind(name, site, total, kind, origin, isAdult, ms, now, hitId),
      )
      return
    }
    const id = `s${now.toString(36)}${index.toString(36)}${Math.random().toString(36).slice(2, 5)}`
    byApi.set(norm(api), id)
    added += 1
    statements.push(
      database
        .prepare(
          `INSERT INTO cms_sources (id, name, api, enabled, sort, updated_at, site, total, kind, origin, is_adult, last_ms)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, name, api, nextSort++, now, site, total, kind, origin, isAdult ?? 0, ms),
    )
  })

  for (let index = 0; index < statements.length; index += 40) {
    await database.batch(statements.slice(index, index + 40))
  }
  const count = await database.prepare('SELECT COUNT(*) AS n FROM cms_sources').first<{ n: number }>()
  return { added, updated, skipped, total: Number(count?.n ?? 0), errors: errors.slice(0, 8) }
}

export type SourceCheckRow = SourceProbeRow & { enabled: number; cleanliness?: string; lastMs?: number | null; site?: string | null; total?: number | null }

/**
 * 批量体检 + 自动整理：全部源（含已停用）按「最久没测的优先」轮转探测，
 * 连续 3 次失败才自动停用，任何一次测通立即恢复启用并清零失败计数；
 * 通的按实测耗时从小到大重排 sort，慢的/挂的自动沉下去。结果同时写 cms_probe_log。
 */
async function checkAllSources(env: AdminEnv): Promise<{ testedAt: number; rows: SourceCheckRow[]; disabled: number; pending: number }> {
  const sources = await listSources(env)
  const database = db(env)
  const started = Date.now()
  const results: SourceCheckRow[] = []
  // 按上次检测时间从旧到新排队：每次点「全部测速」都接着测上次没轮到的那批，
  // 停用源不会因为 sort 沉底而永远排不上复测。
  const queue = [...sources].sort(
    (a, b) => (Number(a.last_checked) || 0) - (Number(b.last_checked) || 0) || a.sort - b.sort || a.id.localeCompare(b.id),
  )
  const workers = Array.from({ length: Math.min(10, queue.length) }, async () => {
    for (;;) {
      // 单次请求最多占用 ~22s：源太多就只测前面一批，剩下的下次再点，避免请求被平台掐死。
      if (Date.now() - started > 22_000) return
      const source = queue.shift()
      if (!source) return
      // 后台探测给 6s，比搜索链路的 3.5s 宽松：慢站不该被一次测速判死。
      const probe = await probeCmsSource({ id: source.id, name: source.name, api: source.api }, '电影', 6000)
      results.push({
        id: source.id,
        name: source.name,
        ok: probe.ok,
        count: probe.count,
        ms: probe.ms,
        error: probe.error,
        // 连续 3 次失败才真正停用；手动停用的源失败后保持停用，测通才自动恢复，不能一次失败反而给启用。
        enabled: probe.ok ? 1 : source.enabled === 0 ? 0 : (source.fail_count ?? 0) + 1 >= 3 ? 0 : 1,
        cleanliness: source.cleanliness ?? 'unknown',
        site: source.site ?? null,
        total: source.total ?? null,
      })
    }
  })
  await Promise.all(workers)

  // 干净度优先：clean > unknown > dirty/blocked；同级内在线按耗时升序、失败压后，脏源永远不占默认位。
  const cleanlinessRank = (value: string | undefined) => value === 'clean' ? 0 : value === 'unknown' ? 1 : value === 'dirty' ? 2 : 3
  const ordered = [...results].sort((a, b) => {
    const c = cleanlinessRank(a.cleanliness) - cleanlinessRank(b.cleanliness)
    if (c !== 0) return c
    if (a.ok !== b.ok) return a.ok ? -1 : 1
    if (a.ok && b.ok && a.ms !== b.ms) return a.ms - b.ms
    return (b.enabled - a.enabled) || a.name.localeCompare(b.name, 'zh-Hans-CN')
  })

  const statements: D1PreparedStatement[] = ordered.map((row, index) =>
    database
      .prepare(
        `UPDATE cms_sources SET enabled = ?, sort = ?, last_ok = ?, last_ms = ?, last_checked = ?,
           fail_count = CASE WHEN ? = 1 THEN 0 ELSE COALESCE(fail_count, 0) + 1 END, updated_at = ? WHERE id = ?`,
      )
      .bind(row.enabled, index, row.ok ? started : 0, row.ms, started, row.ok ? 1 : 0, started, row.id),
  )
  for (let index = 0; index < statements.length; index += 40) {
    await database.batch(statements.slice(index, index + 40))
  }
  void logProbes(env, ordered)

  return { testedAt: started, rows: ordered, disabled: ordered.filter(row => row.enabled === 0).length, pending: sources.length - ordered.length }
}

async function addSource(env: AdminEnv, body: Record<string, unknown>): Promise<SourceRow> {
  const name = str(body.name, '名称', 40)
  const api = validApi(body.api)
  const id = body.id ? validId(body.id) : `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const database = db(env)
  const existing = await database.prepare('SELECT id FROM cms_sources WHERE id = ?').bind(id).first()
  if (existing) throw new AdminError('id 已存在', 409, 'duplicate_id')
  const head = await database.prepare('SELECT MAX(sort) AS m FROM cms_sources').first<{ m: number | null }>()
  const sort = (head?.m ?? -1) + 1
  const now = Date.now()
  await database.prepare('INSERT INTO cms_sources (id, name, api, enabled, sort, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
    .bind(id, name, api, sort, now).run()
  return { id, name, api, enabled: 1, sort, updated_at: now }
}

async function updateSource(env: AdminEnv, id: string, body: Record<string, unknown>, actor = ''): Promise<SourceRow> {
  const database = db(env)
  const row = await database.prepare('SELECT * FROM cms_sources WHERE id = ?').bind(id).first<SourceRow>()
  if (!row) throw new AdminError('源站不存在', 404, 'source_not_found')
  const name = body.name === undefined ? row.name : str(body.name, '名称', 40)
  const api = body.api === undefined ? row.api : validApi(body.api)
  let enabled = row.enabled
  if (body.enabled !== undefined) {
    enabled = body.enabled === true || body.enabled === 1 || body.enabled === '1' ? 1 : 0
  }
  let sort = row.sort
  if (body.sort !== undefined) {
    const next = Number(body.sort)
    if (!Number.isInteger(next) || next < 0 || next > 9999) throw new AdminError('sort 必须是 0-9999 的整数', 400, 'invalid_sort')
    sort = next
  }
  const currentCleanliness = (row as { cleanliness?: string }).cleanliness ?? 'unknown'
  let cleanliness = currentCleanliness
  let cleanlinessNote = (row as { cleanliness_note?: string | null }).cleanliness_note ?? ''
  if (body.cleanliness !== undefined) {
    const next = str(body.cleanliness, '干净度', 16)
    if (!['clean', 'unknown', 'dirty', 'blocked'].includes(next)) throw new AdminError('干净度只能是 clean / unknown / dirty / blocked', 400, 'invalid_cleanliness')
    if (next !== currentCleanliness) {
      cleanlinessNote = str(body.cleanliness_note ?? body.note, '干净度备注', 200)
      cleanliness = next
    }
  }
  let isAdult = Number((row as { is_adult?: number }).is_adult) || 0
  if (body.is_adult !== undefined) isAdult = body.is_adult === true || body.is_adult === 1 || body.is_adult === '1' ? 1 : 0
  const now = Date.now()
  await database.prepare(`UPDATE cms_sources SET name = ?, api = ?, enabled = ?, sort = ?, is_adult = ?,
      cleanliness = ?, cleanliness_source = CASE WHEN ? = ? THEN cleanliness_source ELSE 'manual' END,
      cleanliness_updated_at = CASE WHEN ? = ? THEN cleanliness_updated_at ELSE ? END,
      cleanliness_note = ?, dedupe_key = ?, updated_at = ? WHERE id = ?`)
    .bind(name, api, enabled, sort, isAdult, cleanliness, cleanliness, currentCleanliness, cleanliness, currentCleanliness, now, cleanlinessNote || null, sourceDedupeKey(name, api), now, id).run()
  if (enabled === 1 && row.enabled === 0) {
    await database.prepare('UPDATE cms_sources SET fail_count = 0 WHERE id = ?').bind(id).run()
  }
  if (cleanliness !== currentCleanliness) await recomputeCleanLineCounts(env)
  const after = { name, api, enabled, sort, is_adult: isAdult, cleanliness, cleanliness_note: cleanlinessNote }
  const before = { name: row.name, api: row.api, enabled: row.enabled, sort: row.sort, is_adult: row.is_adult ?? 0, cleanliness: currentCleanliness, cleanliness_note: (row as { cleanliness_note?: string | null }).cleanliness_note ?? '' }
  await writeAudit(env, actor, 'source_update', 'source', id, before, after, cleanlinessNote)
  return { id, name, api, enabled, sort, updated_at: now }
}

async function deleteSource(env: AdminEnv, id: string, actor = ''): Promise<{ deleted: string; soft: boolean }> {
  const database = db(env)
  const row = await database.prepare('SELECT id, enabled FROM cms_sources WHERE id = ?').bind(id).first<{ id: string; enabled: number }>()
  if (!row) throw new AdminError('源站不存在', 404, 'source_not_found')
  // 规格要求禁止物理删除：软删为禁用 + blocked，保留记录可回滚。
  await database.prepare("UPDATE cms_sources SET enabled = 0, cleanliness = 'blocked', cleanliness_updated_at = ?, cleanliness_note = COALESCE(cleanliness_note, '后台删除改为软删禁用'), updated_at = ? WHERE id = ?").bind(Date.now(), Date.now(), id).run()
  await writeAudit(env, actor, 'source_soft_delete', 'source', id, { enabled: row.enabled }, { enabled: 0, cleanliness: 'blocked' }, '禁止物理删除，改为禁用')
  return { deleted: id, soft: true }
}

export type SourceDedupeGroup = {
  key: string
  reason: 'dedupe_key' | 'domain' | 'name'
  sources: Array<{ id: string; name: string; host: string; enabled: number; sort: number; is_adult: number }>
}

async function listSourceDuplicates(env: AdminEnv): Promise<{ groups: SourceDedupeGroup[] }> {
  const rows = (await listSources(env)).filter(row => !(row as { merged_into_id?: string | null }).merged_into_id)
  const hostOf = (api: string) => { try { return new URL(api).hostname.toLowerCase().replace(/^www\./, '') } catch { return api.toLowerCase() } }
  const bucket = new Map<string, SourceDedupeGroup>()
  const add = (key: string, reason: SourceDedupeGroup['reason'], row: SourceRow) => {
    if (!key) return
    const group = bucket.get(key) ?? { key, reason, sources: [] }
    group.sources.push({ id: row.id, name: row.name, host: hostOf(row.api), enabled: row.enabled, sort: row.sort, is_adult: Number(row.is_adult) || 0 })
    bucket.set(key, group)
  }
  for (const row of rows) {
    add(`key:${sourceDedupeKey(row.name, row.api)}`, 'dedupe_key', row)
    add(`name:${row.name.toLowerCase().replace(/[\s\-_:：·,，.。!！?？'"“”‘’()（）\[\]【】_/|]+/g, '').replace(/资源站$|资源$|采集站$|站$/,'')}`, 'name', row)
  }
  // 域名相同单独列，但只有域名完全一致时才标疑似重复；不同接口路径也可能是不同站，合并前人工确认。
  const byHost = new Map<string, SourceRow[]>()
  for (const row of rows) {
    const host = hostOf(row.api)
    const list = byHost.get(host) ?? []
    list.push(row)
    byHost.set(host, list)
  }
  for (const [host, list] of byHost) if (list.length > 1) add(`domain:${host}`, 'domain', list[0])
  // 修正 domain 组：上面 add 只加了首条，重新构造
  const domainGroups: SourceDedupeGroup[] = [...byHost.entries()].filter(([, list]) => list.length > 1).map(([host, list]) => ({
    key: `domain:${host}`, reason: 'domain' as const,
    sources: list.map(row => ({ id: row.id, name: row.name, host, enabled: row.enabled, sort: row.sort, is_adult: Number(row.is_adult) || 0 })),
  }))
  const nonDomain = [...bucket.values()].filter(group => group.reason !== 'domain' && group.sources.length > 1)
  return { groups: [...nonDomain, ...domainGroups] }
}

async function mergeSources(env: AdminEnv, body: Record<string, unknown>, actor = ''): Promise<{ primary: string; merged: string[] }> {
  const primaryId = validId(body.primaryId)
  const mergedRaw = Array.isArray(body.mergedIds) ? body.mergedIds : []
  const mergedIds = [...new Set(mergedRaw.map(item => validId(item)).filter(id => id !== primaryId))]
  if (mergedIds.length === 0) throw new AdminError('没有要合并的重复源站', 400, 'empty_merge')
  const database = db(env)
  const primary = await database.prepare('SELECT * FROM cms_sources WHERE id = ?').bind(primaryId).first<SourceRow>()
  if (!primary) throw new AdminError('主源站不存在', 404, 'source_not_found')
  const now = Date.now()
  const merged: string[] = []
  for (const id of mergedIds) {
    const row = await database.prepare('SELECT * FROM cms_sources WHERE id = ?').bind(id).first<SourceRow>()
    if (!row) continue
    await database.prepare("UPDATE cms_sources SET enabled = 0, merged_into_id = ?, cleanliness = CASE WHEN cleanliness = 'clean' THEN cleanliness ELSE 'unknown' END, updated_at = ? WHERE id = ?").bind(primaryId, now, id).run()
    await writeAudit(env, actor, 'source_merge', 'source', id, { id, name: row.name, enabled: row.enabled }, { merged_into_id: primaryId, enabled: 0 }, `合并入 ${primaryId}`)
    merged.push(id)
  }
  return { primary: primaryId, merged }
}

async function listAuditLogs(env: AdminEnv, limit: number): Promise<{ logs: Array<Record<string, unknown>> }> {
  try {
    const { results } = await db(env).prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?').bind(Math.min(200, Math.max(1, limit))).all()
    return { logs: results ?? [] }
  } catch { return { logs: [] } }
}

async function testSource(env: AdminEnv, body: Record<string, unknown>): Promise<{ ok: boolean; count: number; ms: number; error?: string }> {
  let api: string
  let name = '测试'
  let id = 'test'
  if (body.id) {
    id = validId(body.id)
    const row = await db(env).prepare('SELECT name, api FROM cms_sources WHERE id = ?').bind(id).first<{ name: string; api: string }>()
    if (!row) throw new AdminError('源站不存在', 404, 'source_not_found')
    api = row.api
    name = row.name
  } else {
    api = validApi(body.api)
    if (body.name) name = str(body.name, '名称', 40, false) || '测试'
  }
  // 后台单测放宽到 6s，与批量测速一致；慢站不该被 3.5s 的搜索超时判死。
  const probe = await probeCmsSource({ id, name, api }, '电影', 6000)
  if (body.id) {
    const now = Date.now()
    if (probe.ok) {
      // 测通就自动重新启用并清零失败计数，不用手动切换开关。
      await db(env)
        .prepare('UPDATE cms_sources SET enabled = 1, fail_count = 0, last_ok = ?, last_ms = ?, last_checked = ?, updated_at = ? WHERE id = ?')
        .bind(now, probe.ms, now, now, id)
        .run()
    } else {
      await db(env)
        .prepare('UPDATE cms_sources SET last_ok = 0, last_ms = ?, last_checked = ?, fail_count = COALESCE(fail_count, 0) + 1, updated_at = ? WHERE id = ?')
        .bind(probe.ms, now, now, id)
        .run()
    }
  }
  return probe
}

export type SourceProbeRow = {
  id: string
  name: string
  ok: boolean
  count: number
  ms: number
  error?: string
}

/**
 * 全部源一次测速：服务端并发探测（每个 3.5s 独立超时），一次请求拿回整张表。
 * 只测启用的源，停用的源不浪费请求；返回顺序跟后台排序一致，方便前端直接对齐。
 */
async function testAllSources(env: AdminEnv): Promise<{ testedAt: number; rows: SourceProbeRow[] }> {
  const sources = (await listSources(env)).filter(row => row.enabled === 1)
  const rows = await Promise.all(
    sources.map(async source => {
      const probe = await probeCmsSource({ id: source.id, name: source.name, api: source.api }, '电影', 6000)
      return { id: source.id, name: source.name, ...probe }
    }),
  )
  return { testedAt: Date.now(), rows }
}

async function getConfig(env: AdminEnv): Promise<Record<string, string>> {
  return loadConfigCached(env)
}

async function setConfig(env: AdminEnv, body: Record<string, unknown>): Promise<Record<string, string>> {
  const key = str(body.key, 'key', 40)
  if (!CONFIG_KEYS.includes(key)) throw new AdminError('不允许的配置键', 400, 'invalid_config_key')
  const value = key === 'cms_dirty_sources' || key === 'cms_verified_clean_sources' ? str(body.value, 'value', 500, false) : str(body.value, 'value', 200, false)
  if (key === 'cms_dirty_sources' || key === 'cms_verified_clean_sources') {
    const items = value.split(/[\n,，、;；]+/).map(item => item.trim()).filter(Boolean)
    if (items.length > 80 || items.some(item => item.length > 80)) throw new AdminError('片源站名单最多 80 项，每项不超过 80 字', 400, 'invalid_config_value')
  }
  if (key === 'maintenance' || key === 'hls_proxy_enabled' || key === 'rate_limit_enabled' || key === 'auto_block_enabled') {
    if (value !== '0' && value !== '1') throw new AdminError('该开关只能是 0 或 1', 400, 'invalid_config_value')
  }
  if (key === 'cms_max_query_len') {
    const next = Number(value)
    if (!Number.isInteger(next) || next < 1 || next > 200) throw new AdminError('搜索长度必须是 1-200 的整数', 400, 'invalid_config_value')
  }
  if (key === 'rl_content_per_min' || key === 'rl_hls_per_min' || key === 'rl_room_per_min') {
    const next = Number(value)
    if (!Number.isInteger(next) || next < 1 || next > 100000) throw new AdminError('限流额度必须是 1-100000 的整数', 400, 'invalid_config_value')
  }
  if (key === 'auto_block_threshold') {
    const next = Number(value)
    if (!Number.isInteger(next) || next < 1 || next > 20) throw new AdminError('自动封禁阈值必须是 1-20 的整数', 400, 'invalid_config_value')
  }
  if (key === 'auto_block_minutes') {
    const next = Number(value)
    if (!Number.isInteger(next) || next < 1 || next > 1440) throw new AdminError('自动封禁时长必须是 1-1440 分钟', 400, 'invalid_config_value')
  }
  const beforeRow = await db(env).prepare('SELECT value FROM app_config WHERE key = ?').bind(key).first<{ value: string }>()
  await db(env).prepare('INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .bind(key, value, Date.now()).run()
  configCache = null
  await writeAudit(env, 'admin', 'config_update', 'config', key, { value: beforeRow?.value ?? null }, { value }, '')
  return loadConfigCached(env)
}

async function overview(env: AdminEnv): Promise<Record<string, unknown>> {
  const sources = await listSources(env)
  const config = await loadConfigCached(env)
  const blocked = await listBlocked(env).catch(() => [])
  let activeRooms = 0
  try {
    const row = await db(env).prepare('SELECT COUNT(*) AS c FROM rooms WHERE updated_at > ?').bind(Date.now() - 600_000).first<{ c: number }>()
    activeRooms = row?.c ?? 0
  } catch {
    activeRooms = 0
  }
  return {
    ok: true,
    roomDbConfigured: Boolean(env.ROOM_DB),
    sources,
    enabledSources: sources.filter(item => item.enabled === 1).length,
    activeRooms,
    blockedCount: blocked.length,
    rateLimitEnabled: config.rate_limit_enabled === '1',
    config,
  }
}

// ============================================================================
// 运营模块（1.3.35）：房间管理 / 片源测速流水 / 体检报告
// 全部只读为主；唯一的写是「强制关房」和「测速流水落库」，都不碰播放链路。
// ============================================================================

const ROOM_CODE_RE = /^[A-Z0-9]{6}$/
const ROOM_ACTIVE_MS = 10 * 60_000
const PROBE_KEEP = 500

export type AdminRoomRow = {
  code: string
  peers: number | null
  title: string | null
  paused: boolean | null
  time: number | null
  by: string | null
  updatedAt: number
  ageSec: number
}

async function listRooms(env: AdminEnv): Promise<AdminRoomRow[]> {
  const { results } = await db(env)
    .prepare('SELECT code, state, updated_at FROM rooms WHERE updated_at > ? ORDER BY updated_at DESC LIMIT 30')
    .bind(Date.now() - ROOM_ACTIVE_MS)
    .all<{ code: string; state: string | null; updated_at: number }>()
  const rows = results ?? []
  const now = Date.now()
  return Promise.all(
    rows.map(async row => {
      let state: Record<string, unknown> = {}
      try {
        const parsed = row.state ? JSON.parse(row.state) : null
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) state = parsed as Record<string, unknown>
      } catch {
        state = {}
      }
      const peers = await roomLivePeers(env, row.code).catch(() => null)
      const time = Number(state.time)
      return {
        code: row.code,
        peers: peers ? peers.size : null,
        title: typeof state.title === 'string' ? state.title.slice(0, 80) : null,
        paused: typeof state.paused === 'boolean' ? state.paused : null,
        time: Number.isFinite(time) ? Math.round(time) : null,
        by: typeof state.by === 'string' ? state.by.slice(0, 12) : null,
        updatedAt: row.updated_at,
        ageSec: Math.max(0, Math.round((now - row.updated_at) / 1000)),
      }
    }),
  )
}

async function closeRoom(env: AdminEnv, code: string): Promise<{ closed: string; existed: boolean }> {
  if (!ROOM_CODE_RE.test(code)) throw new AdminError('房码格式无效', 400, 'invalid_room_code')
  const database = db(env)
  const row = await database.prepare('SELECT code FROM rooms WHERE code = ?').bind(code).first<{ code: string }>()
  await database.prepare('DELETE FROM rooms WHERE code = ?').bind(code).run()
  return { closed: code, existed: Boolean(row) }
}

export type ProbeLogRow = {
  id: number
  source_id: string
  ok: number
  ms: number
  count: number
  error: string | null
  at: number
}

type ProbeStatRow = {
  source_id: string
  runs: number
  ok_runs: number
  avg_ms: number
  last_at: number
  last_ok: number
  last_error: string | null
}

/** 测速流水落库失败不能影响测速本身，所以整段吞异常。 */
async function logProbes(env: AdminEnv, rows: SourceProbeRow[]): Promise<void> {
  if (!rows.length) return
  const database = env.ROOM_DB
  if (!database) return
  const now = Date.now()
  try {
    await database.batch(
      rows.map(row =>
        database
          .prepare('INSERT INTO cms_probe_log (source_id, ok, ms, count, error, at) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(row.id, row.ok ? 1 : 0, Math.round(row.ms), row.count ?? 0, row.error ? String(row.error).slice(0, 160) : null, now),
      ),
    )
    await database.prepare('DELETE FROM cms_probe_log WHERE id <= (SELECT MAX(id) - ? FROM cms_probe_log)').bind(PROBE_KEEP).run()
  } catch {
    // 表还没迁移或者 D1 抖动：忽略，不打断测速结果返回
  }
}

async function listProbes(env: AdminEnv, limit: number): Promise<{ rows: ProbeLogRow[]; stats: ProbeStatRow[] }> {
  const database = db(env)
  const take = Math.min(Math.max(limit, 1), 100)
  const rows = await database
    .prepare('SELECT id, source_id, ok, ms, count, error, at FROM cms_probe_log ORDER BY id DESC LIMIT ?')
    .bind(take)
    .all<ProbeLogRow>()
  const stats = await database
    .prepare(
      `SELECT source_id,
              COUNT(*) AS runs,
              SUM(ok) AS ok_runs,
              ROUND(AVG(ms)) AS avg_ms,
              MAX(at) AS last_at,
              (SELECT ok FROM cms_probe_log b WHERE b.source_id = a.source_id ORDER BY b.id DESC LIMIT 1) AS last_ok,
              (SELECT error FROM cms_probe_log c WHERE c.source_id = a.source_id ORDER BY c.id DESC LIMIT 1) AS last_error
         FROM cms_probe_log a
        GROUP BY source_id
        ORDER BY last_at DESC`,
    )
    .all<ProbeStatRow>()
  return { rows: rows.results ?? [], stats: stats.results ?? [] }
}

const AUDIT_KEY = 'last_audit'
const AUDIT_MAX_CHARS = 96 * 1024

/** 体检报告由外部脚本（云主机 prod-audit）POST 进来，后台只读展示。 */
async function saveAudit(env: AdminEnv, body: Record<string, unknown>): Promise<{ saved: boolean; at: number; total: number }> {
  const report = body.report
  if (!isRecord(report)) throw new AdminError('report 必须是对象', 400, 'invalid_report')
  const serialized = JSON.stringify(report)
  if (serialized.length > AUDIT_MAX_CHARS) throw new AdminError('报告过大', 413, 'report_too_large')
  const now = Date.now()
  await db(env)
    .prepare('INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .bind(AUDIT_KEY, serialized, now)
    .run()
  const total = Array.isArray(report.results) ? report.results.length : 0
  return { saved: true, at: now, total }
}

async function getAudit(env: AdminEnv): Promise<{ report: unknown; at: number | null }> {
  const row = await db(env)
    .prepare('SELECT value, updated_at FROM app_config WHERE key = ?')
    .bind(AUDIT_KEY)
    .first<{ value: string; updated_at: number }>()
  if (!row) return { report: null, at: null }
  try {
    return { report: JSON.parse(row.value) as unknown, at: row.updated_at }
  } catch {
    return { report: null, at: row.updated_at }
  }
}

export type AdminInsightHint = {
  level: 'ok' | 'info' | 'warn' | 'danger'
  title: string
  detail: string
  tab?: 'overview' | 'rooms' | 'sources' | 'lines' | 'security' | 'release' | 'diagnostics'
}

/** 后台态势：把访问趋势、地区分布、防护事件、片源与播放遥测压成一眼能看懂的结论。 */
async function getAdminInsights(env: AdminEnv, daysRaw: unknown): Promise<Record<string, unknown>> {
  const daysNum = Number(daysRaw)
  const days = Number.isFinite(daysNum) ? Math.min(30, Math.max(1, Math.round(daysNum))) : 7
  const config = await loadConfigCached(env)
  const [traffic, sources, blocked, recent, sec24, playback] = await Promise.all([
    getTrafficInsights(env, days),
    listSources(env).catch(() => [] as SourceRow[]),
    listBlocked(env).catch(() => []),
    listSecurityEvents(env, 20),
    securityKindCounts(env, Date.now() - 24 * 3600_000),
    getPlaybackStats(env, days).catch(() => null),
  ])
  const enabled = sources.filter(source => source.enabled === 1).length
  const disabled = sources.length - enabled
  const lines = playback?.lines ?? []
  const failingLines = lines
    .filter(line => line.runs >= 3 && line.startupRate !== null && line.startupRate < 70)
    .sort((a, b) => (a.startupRate ?? 100) - (b.startupRate ?? 100) || b.runs - a.runs)
  const worst = failingLines[0] ?? null
  const hints: AdminInsightHint[] = []

  if (config.maintenance === '1') {
    hints.push({ level: 'warn', title: '维护模式开启中', detail: '搜索、目录与 HLS 代理会返回维护公告；已开房间不受影响。', tab: 'security' })
  }
  if (config.rate_limit_enabled !== '1') {
    hints.push({ level: 'warn', title: '按 IP 限流已关闭', detail: '建议保持开启，避免搜索、HLS 代理和房间接口被刷。', tab: 'security' })
  }
  if (config.auto_block_enabled !== '1') {
    hints.push({ level: 'info', title: '自动临时封禁未开启', detail: '同一 IP 连续多分钟触发限流会自动短期封禁，建议开启。', tab: 'security' })
  }
  const authFails = sec24.byKind.auth_fail ?? 0
  const authLocks = sec24.byKind.auth_locked ?? 0
  if (authLocks > 0 || authFails >= 3) {
    hints.push({
      level: 'warn',
      title: '后台令牌出现异常尝试',
      detail: `近 24 小时 ${authFails} 次令牌错误、${authLocks} 次触发锁定；有效令牌仍可正常进入。`,
      tab: 'security',
    })
  }
  const rateHits = sec24.byKind.rate_limit ?? 0
  const autoBlocks = sec24.byKind.auto_block ?? 0
  if (rateHits > 0 || autoBlocks > 0) {
    hints.push({
      level: autoBlocks > 0 ? 'warn' : 'info',
      title: '防护已拦截异常请求',
      detail: `近 24 小时触发限流 ${rateHits} 次，自动临时封禁 ${autoBlocks} 次。`,
      tab: 'security',
    })
  }
  if (blocked.length > 0) {
    hints.push({
      level: 'info',
      title: `${blocked.length} 个 IP 正在限制访问`,
      detail: '只封具体行为，不做永久地域封禁；到期自动解封，可在安全页管理。',
      tab: 'security',
    })
  }
  if (sources.length > 0 && disabled > 0) {
    hints.push({
      level: enabled === 0 ? 'danger' : 'info',
      title: `片源 ${enabled}/${sources.length} 启用`,
      detail: `${disabled} 个已停用；在片源页点「全部测速并整理」可轮转复测并自动恢复可用源。`,
      tab: 'sources',
    })
  }
  if (worst) {
    hints.push({
      level: 'warn',
      title: `线路首帧成功率偏低：${worst.lineId}`,
      detail: `近 ${days} 天 ${worst.okRuns}/${worst.runs} 成功（${worst.startupRate}%），P90 ${worst.p90Ms != null ? `${worst.p90Ms}ms` : '—'}；可在「线路」页查看完整分布。`,
      tab: 'lines',
    })
  }
  if (traffic.totalHits === 0) {
    hints.push({ level: 'info', title: '暂无访问趋势数据', detail: '1.8.3 起按日与地区聚合；产生新的页面访问后这里会自动更新。', tab: 'overview' })
  }
  if (hints.length === 0) {
    hints.push({
      level: 'ok',
      title: '运行状态正常',
      detail: `近 ${days} 天 ${traffic.totalHits} 次访问、${enabled} 个可用片源，没有发现需要处理的告警。`,
    })
  }
  const weight: Record<AdminInsightHint['level'], number> = { danger: 0, warn: 1, info: 2, ok: 3 }
  hints.sort((a, b) => weight[a.level] - weight[b.level])
  const status: 'ok' | 'warn' | 'danger' = hints.some(hint => hint.level === 'danger')
    ? 'danger'
    : hints.some(hint => hint.level === 'warn')
      ? 'warn'
      : 'ok'
  return {
    generatedAt: Date.now(),
    days,
    status,
    traffic,
    geo: traffic.geo,
    security: {
      events24h: sec24.total,
      byKind: sec24.byKind,
      blockedCount: blocked.length,
      autoBlockEnabled: config.auto_block_enabled === '1',
      rateLimitEnabled: config.rate_limit_enabled === '1',
      recent,
    },
    sources: { total: sources.length, enabled, disabled },
    playback: {
      total: playback?.total ?? 0,
      failingLines: failingLines.length,
      worst: worst
        ? { lineId: worst.lineId, sourceId: worst.sourceId, runs: worst.runs, startupRate: worst.startupRate, p90Ms: worst.p90Ms }
        : null,
      unavailable: playback?.unavailable,
    },
    hints,
  }
}


// ============================================================================
// 第1期数据层：片目库（titles）种子、搜索与治理编辑
// ============================================================================
type TitleRow = {
  id: string
  canonical_title: string
  original_title: string | null
  year: number | null
  media_type: string
  tmdb_id: number | null
  tmdb_media_type: string | null
  tmdb_match_status: string
  tmdb_match_confidence: number | null
  poster_url: string | null
  poster_source: string
  poster_width: number | null
  poster_height: number | null
  backdrop_url: string | null
  rating_value: number | null
  rating_source: string
  rating_votes: number | null
  synopsis: string | null
  duration_min: number | null
  genres_standard: string
  moods: string
  status: string
  hero_eligible: number
  playable_line_count: number
  clean_line_count: number
  created_at: number
  updated_at: number
}

type CuratedSeed = {
  name: string
  year?: string | number
  type?: string
  episodeCount?: number
  lineCount?: number
  siteCount?: number
  poster?: string
  tmdb?: {
    tmdbId?: number
    tmdbMediaType?: string
    title?: string
    poster?: string
    backdrop?: string
    overview?: string
    voteAverage?: number
    genres?: string[]
  }
}

function titleSeedId(seed: CuratedSeed): string {
  if (seed.tmdb?.tmdbId) return `t-${seed.tmdb.tmdbId}`
  let hash = 0
  for (const ch of `${seed.name}-${seed.year ?? ''}`) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return `t-cms-${hash.toString(36)}`
}

function seedMediaType(seed: CuratedSeed): string {
  if (seed.tmdb?.tmdbMediaType === 'movie') return 'movie'
  const type = `${seed.type ?? ''}${seed.name}`
  if (type.includes('动漫') || type.includes('动画')) return 'anime'
  if (type.includes('综艺') || type.includes('真人秀')) return 'variety'
  if (seed.tmdb?.tmdbMediaType === 'tv' || (seed.episodeCount ?? 1) > 1) return 'series'
  return 'movie'
}

function seedMoods(genres: string[]): string[] {
  const moods: string[] = []
  if (genres.some(name => ['家庭', '音乐', '动画', '爱情', '奇幻'].includes(name)) && !genres.includes('恐怖')) moods.push('治愈')
  if (genres.includes('喜剧')) moods.push('好笑')
  if (genres.some(name => ['动作', '惊悚', '犯罪', '悬疑', '战争', '冒险', '恐怖'].includes(name))) moods.push('刺激')
  if (genres.some(name => ['剧情', '爱情', '家庭', '战争', '历史', '纪录片'].includes(name))) moods.push('催泪')
  return moods
}

async function seedTitles(env: AdminEnv, actor: string): Promise<{ total: number; inserted: number; updated: number; unmatched: number }> {
  const seeds = homeCurated as CuratedSeed[]
  const database = db(env)
  const now = Date.now()
  const existing = await database.prepare('SELECT id FROM titles').all<{ id: string }>()
  const existingIds = new Set((existing.results ?? []).map(row => row.id))
  let inserted = 0
  let updated = 0
  const statements: D1PreparedStatement[] = []
  for (const seed of seeds) {
    const id = titleSeedId(seed)
    const tmdb = seed.tmdb
    const genres = Array.isArray(tmdb?.genres) ? tmdb.genres : []
    const posterUrl = tmdb?.poster ?? seed.poster ?? null
    const backdropUrl = tmdb?.backdrop ?? null
    const vote = typeof tmdb?.voteAverage === 'number' && tmdb.voteAverage > 0 ? tmdb.voteAverage : null
    const overview = tmdb?.overview ?? null
    const mediaType = seedMediaType(seed)
    const matchStatus = tmdb?.tmdbId ? 'matched' : 'unmatched'
    const confidence = tmdb?.tmdbId ? 1 : 0
    const lineCount = Math.max(0, Number(seed.lineCount) || 0)
    const heroEligible = Boolean(tmdb?.tmdbId && posterUrl && backdropUrl && overview && vote && lineCount > 0)
    const params = [
      id,
      tmdb?.title ?? seed.name,
      null,
      seed.year ? Number(seed.year) || null : null,
      mediaType,
      tmdb?.tmdbId ?? null,
      tmdb?.tmdbMediaType ?? null,
      matchStatus,
      confidence,
      posterUrl,
      posterUrl ? (tmdb?.poster ? 'tmdb' : 'source_site') : 'none',
      posterUrl ? 500 : null,
      posterUrl ? 750 : null,
      backdropUrl,
      vote,
      vote ? 'tmdb' : 'none',
      null,
      overview,
      null,
      JSON.stringify(genres),
      JSON.stringify(seedMoods(genres)),
      'active',
      heroEligible ? 1 : 0,
      lineCount,
      0,
      now,
      now,
    ]
    if (existingIds.has(id)) {
      updated += 1
      statements.push(
        database.prepare(`UPDATE titles SET canonical_title = ?, original_title = COALESCE(original_title, ?), year = COALESCE(year, ?),
          media_type = ?, tmdb_id = COALESCE(tmdb_id, ?), tmdb_media_type = COALESCE(tmdb_media_type, ?),
          tmdb_match_status = CASE WHEN tmdb_match_status = 'manual' THEN 'manual' ELSE ? END,
          tmdb_match_confidence = COALESCE(tmdb_match_confidence, ?),
          poster_url = COALESCE(poster_url, ?), poster_source = CASE WHEN poster_source = 'none' THEN ? ELSE poster_source END,
          poster_width = COALESCE(poster_width, ?), poster_height = COALESCE(poster_height, ?),
          backdrop_url = COALESCE(backdrop_url, ?), rating_value = COALESCE(rating_value, ?),
          rating_source = CASE WHEN rating_source = 'none' THEN ? ELSE rating_source END,
          synopsis = COALESCE(synopsis, ?),
          genres_standard = CASE WHEN genres_standard = '[]' THEN ? ELSE genres_standard END,
          moods = CASE WHEN moods = '[]' THEN ? ELSE moods END,
          hero_eligible = CASE WHEN status = 'active' THEN ? ELSE 0 END,
          playable_line_count = MAX(playable_line_count, ?), updated_at = ? WHERE id = ?`).bind(
          params[1], params[2], params[3], params[4], params[5], params[5 + 1], params[7], params[8], params[9], params[10], params[11], params[12], params[13], params[14], params[15], params[17], params[19], params[20], params[22], params[23], now, id,
        ),
      )
    } else {
      inserted += 1
      statements.push(
        database.prepare(`INSERT INTO titles (id, canonical_title, original_title, year, media_type, tmdb_id, tmdb_media_type,
          tmdb_match_status, tmdb_match_confidence, poster_url, poster_source, poster_width, poster_height, backdrop_url,
          rating_value, rating_source, rating_votes, synopsis, duration_min, genres_standard, moods, status, hero_eligible,
          playable_line_count, clean_line_count, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...params),
      )
    }
  }
  for (let i = 0; i < statements.length; i += 40) await database.batch(statements.slice(i, i + 40))
  await writeAudit(env, actor, 'titles_seed', 'title', 'seed', null, { total: seeds.length, inserted, updated }, '从离线精选片库回填片目')
  return { total: seeds.length, inserted, updated, unmatched: seeds.filter(seed => !seed.tmdb?.tmdbId).length }
}

function safeJsonArray(raw: unknown): string {
  if (Array.isArray(raw)) return JSON.stringify(raw.map(item => String(item).trim()).filter(Boolean).slice(0, 30))
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return JSON.stringify(parsed.map(item => String(item).trim()).filter(Boolean).slice(0, 30))
    } catch { /* fallthrough */ }
    return JSON.stringify(raw.split(/[,，、]/).map(item => item.trim()).filter(Boolean).slice(0, 30))
  }
  return '[]'
}

async function listTitles(env: AdminEnv, params: URLSearchParams): Promise<{ titles: Array<TitleRow & { genres: string[]; moodsList: string[] }>; total: number }> {
  const database = db(env)
  const where: string[] = []
  const binds: unknown[] = []
  const q = (params.get('q') ?? '').trim()
  if (q) {
    where.push('(canonical_title LIKE ? OR CAST(tmdb_id AS TEXT) LIKE ?)')
    binds.push(`%${q}%`, `%${q}%`)
  }
  const status = (params.get('status') ?? '').trim()
  if (status && ['active', 'hidden', 'adult', 'blocked'].includes(status)) { where.push('status = ?'); binds.push(status) }
  const media = (params.get('mediaType') ?? '').trim()
  if (media && ['movie', 'series', 'variety', 'anime'].includes(media)) { where.push('media_type = ?'); binds.push(media) }
  const match = (params.get('match') ?? '').trim()
  if (match && ['matched', 'unmatched', 'ambiguous', 'manual'].includes(match)) { where.push('tmdb_match_status = ?'); binds.push(match) }
  if (params.get('lowPoster') === '1') where.push("(poster_url IS NULL OR poster_url = '' OR poster_source = 'source_site')")
  if (params.get('noSynopsis') === '1') where.push("(synopsis IS NULL OR synopsis = '')")
  if (params.get('badRating') === '1') where.push("(rating_source = 'none' OR rating_value >= 10 OR rating_value IS NULL)")
  if (params.get('hidden') === '1') where.push("status = 'hidden'")
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const totalRow = await database.prepare(`SELECT COUNT(*) AS n FROM titles ${clause}`).bind(...binds).first<{ n: number }>()
  const limit = Math.min(200, Math.max(1, Number(params.get('limit') ?? '80') || 80))
  const { results } = await database.prepare(`SELECT * FROM titles ${clause} ORDER BY COALESCE(year, 0) DESC, canonical_title LIMIT ?`).bind(...binds, limit).all<TitleRow>()
  const titles = (results ?? []).map(row => ({
    ...row,
    genres: (() => { try { return JSON.parse(row.genres_standard || '[]') as string[] } catch { return [] } })(),
    moodsList: (() => { try { return JSON.parse(row.moods || '[]') as string[] } catch { return [] } })(),
  }))
  return { titles, total: Number(totalRow?.n ?? titles.length) }
}

async function updateTitle(env: AdminEnv, id: string, body: Record<string, unknown>, actor: string): Promise<TitleRow> {
  const database = db(env)
  const row = await database.prepare('SELECT * FROM titles WHERE id = ?').bind(id).first<TitleRow>()
  if (!row) throw new AdminError('片目不存在', 404, 'title_not_found')
  const canonicalTitle = body.canonical_title === undefined ? row.canonical_title : str(body.canonical_title, '片名', 120)
  const originalTitle = body.original_title === undefined ? row.original_title : (typeof body.original_title === 'string' && body.original_title.trim() ? body.original_title.trim().slice(0, 120) : null)
  const year = body.year === undefined ? row.year : (Number.isInteger(Number(body.year)) ? Number(body.year) : null)
  const mediaType = body.media_type === undefined ? row.media_type : str(body.media_type, '媒介类型', 16)
  if (!['movie', 'series', 'variety', 'anime'].includes(mediaType)) throw new AdminError('媒介类型不合法', 400, 'invalid_media_type')
  const status = body.status === undefined ? row.status : str(body.status, '状态', 16)
  if (!['active', 'hidden', 'adult', 'blocked'].includes(status)) throw new AdminError('状态不合法', 400, 'invalid_status')
  const posterUrl = body.poster_url === undefined ? row.poster_url : (typeof body.poster_url === 'string' && body.poster_url.trim() ? body.poster_url.trim().slice(0, 500) : null)
  const posterSource = body.poster_source === undefined ? row.poster_source : str(body.poster_source, '海报来源', 16)
  if (!['tmdb', 'source_site', 'manual', 'none'].includes(posterSource)) throw new AdminError('海报来源不合法', 400, 'invalid_poster_source')
  const ratingSource = body.rating_source === undefined ? row.rating_source : str(body.rating_source, '评分来源', 16)
  if (!['douban', 'tmdb', 'none'].includes(ratingSource)) throw new AdminError('评分来源不合法', 400, 'invalid_rating_source')
  const ratingValue = body.rating_value === undefined ? row.rating_value : (Number.isFinite(Number(body.rating_value)) && Number(body.rating_value) > 0 ? Number(body.rating_value) : null)
  const synopsis = body.synopsis === undefined ? row.synopsis : (typeof body.synopsis === 'string' && body.synopsis.trim() ? body.synopsis.trim().slice(0, 4000) : null)
  const genres = body.genres_standard === undefined ? row.genres_standard : safeJsonArray(body.genres_standard)
  const tmdbStatus = body.tmdb_match_status === undefined ? row.tmdb_match_status : str(body.tmdb_match_status, 'TMDB 匹配状态', 16)
  if (!['matched', 'unmatched', 'ambiguous', 'manual'].includes(tmdbStatus)) throw new AdminError('TMDB 匹配状态不合法', 400, 'invalid_tmdb_status')
  const tmdbId = body.tmdb_id === undefined ? row.tmdb_id : (Number.isInteger(Number(body.tmdb_id)) ? Number(body.tmdb_id) : null)
  const now = Date.now()
  const heroEligible = Boolean(status === 'active' && posterUrl && row.backdrop_url && synopsis && ratingValue && ratingValue > 0 && row.playable_line_count > 0)
  await database.prepare(`UPDATE titles SET canonical_title = ?, original_title = ?, year = ?, media_type = ?, status = ?,
      poster_url = ?, poster_source = ?, rating_value = ?, rating_source = ?, synopsis = ?, genres_standard = ?,
      tmdb_match_status = ?, tmdb_id = ?, hero_eligible = ?, updated_at = ? WHERE id = ?`)
    .bind(canonicalTitle, originalTitle, year, mediaType, status, posterUrl, posterSource, ratingValue, ratingSource, synopsis, genres, tmdbStatus, tmdbId, heroEligible ? 1 : 0, now, id).run()
  const before = { canonical_title: row.canonical_title, year: row.year, media_type: row.media_type, status: row.status, poster_url: row.poster_url, poster_source: row.poster_source, rating_value: row.rating_value, rating_source: row.rating_source, synopsis: row.synopsis, genres_standard: row.genres_standard, tmdb_match_status: row.tmdb_match_status, tmdb_id: row.tmdb_id }
  await writeAudit(env, actor, 'title_update', 'title', id, before, { canonical_title: canonicalTitle, original_title: originalTitle, year, media_type: mediaType, status, poster_url: posterUrl, poster_source: posterSource, rating_value: ratingValue, rating_source: ratingSource, synopsis, genres_standard: genres, tmdb_match_status: tmdbStatus, tmdb_id: tmdbId, hero_eligible: heroEligible ? 1 : 0 }, str(body.reason ?? '', '原因', 200, false))
  return (await database.prepare('SELECT * FROM titles WHERE id = ?').bind(id).first<TitleRow>()) as TitleRow
}

async function titleStats(env: AdminEnv): Promise<Record<string, unknown>> {
  const database = db(env)
  const total = await database.prepare('SELECT COUNT(*) AS n FROM titles').first<{ n: number }>()
  const byMatch = await database.prepare('SELECT tmdb_match_status AS k, COUNT(*) AS n FROM titles GROUP BY tmdb_match_status').all<{ k: string; n: number }>()
  const lowPoster = await database.prepare("SELECT COUNT(*) AS n FROM titles WHERE poster_url IS NULL OR poster_url = '' OR poster_source = 'source_site'").first<{ n: number }>()
  const noSynopsis = await database.prepare("SELECT COUNT(*) AS n FROM titles WHERE synopsis IS NULL OR synopsis = ''").first<{ n: number }>()
  const hidden = await database.prepare("SELECT COUNT(*) AS n FROM titles WHERE status = 'hidden'").first<{ n: number }>()
  const cat = await database.prepare("SELECT json_each.value AS g, COUNT(*) AS n FROM titles, json_each(titles.genres_standard) WHERE titles.status = 'active' GROUP BY g ORDER BY n DESC").all<{ g: string; n: number }>().catch(() => ({ results: [] }))
  return {
    total: Number(total?.n ?? 0),
    match: Object.fromEntries((byMatch.results ?? []).map(row => [row.k, Number(row.n)])),
    lowPoster: Number(lowPoster?.n ?? 0),
    noSynopsis: Number(noSynopsis?.n ?? 0),
    hidden: Number(hidden?.n ?? 0),
    genres: Object.fromEntries((cat.results ?? []).map(row => [row.g, Number(row.n)])),
  }
}


// ============================================================================
// 第2期：反馈工单（前台提交 → 后台处置 → 前台干净度即时变化）
// ============================================================================
type TicketRow = {
  id: number
  at: number
  type: string
  title_id: string | null
  line_id: string | null
  source_id: string | null
  reporter_role: string | null
  note: string | null
  status: string
  resolution_action: string | null
  resolved_at: number | null
  title_name?: string | null
  source_name?: string | null
  checkpoint?: string | null
  time_sec?: number | null
}

async function listTickets(env: AdminEnv, statusParam: string): Promise<{ tickets: TicketRow[]; openCount: number }> {
  const database = db(env)
  const where = statusParam === 'all' ? '' : statusParam === 'resolved' ? "WHERE f.status != 'open'" : "WHERE f.status = 'open'"
  const { results } = await database
    .prepare(`SELECT f.*, COALESCE(t.canonical_title, f.title_name) AS title_name, s.name AS source_name
      FROM feedback_tickets f
      LEFT JOIN titles t ON t.id = f.title_id
      LEFT JOIN cms_sources s ON s.id = f.source_id
      ${where} ORDER BY CASE WHEN f.status = 'open' THEN 0 ELSE 1 END, f.at DESC LIMIT 100`)
    .all<TicketRow>()
  const open = await database.prepare("SELECT COUNT(*) AS n FROM feedback_tickets WHERE status = 'open'").first<{ n: number }>()
  return { tickets: results ?? [], openCount: Number(open?.n ?? 0) }
}

async function resolveTicket(env: AdminEnv, id: number, body: Record<string, unknown>, actor: string): Promise<{ id: number; status: string; action: string }> {
  const action = str(body.action, '处置动作', 32)
  if (!['block_line', 'dirty_source', 'hide_title', 'ignore'].includes(action)) throw new AdminError('处置动作不合法', 400, 'invalid_action')
  const database = db(env)
  const ticket = await database.prepare('SELECT * FROM feedback_tickets WHERE id = ?').bind(id).first<TicketRow>()
  if (!ticket) throw new AdminError('工单不存在', 404, 'ticket_not_found')
  const now = Date.now()
  const reason = `工单 #${id} ${action}`
  if (action === 'block_line' && ticket.line_id) {
    const sourceId = ticket.source_id || ticket.line_id.split(':')[0] || ''
    const titleId = await resolveTitleIdForCheck(env, ticket.title_id || '', ticket.title_name || '')
    const checkpoint = ['start', 'mid', 'end'].includes(ticket.checkpoint || '') ? ticket.checkpoint || '' : ''
    if (checkpoint) {
      await database.prepare("INSERT INTO line_cleanliness_checks (title_id, title_name, line_id, source_id, source_name, checkpoint, result, time_sec, note, checked_by, checked_at) VALUES (?, ?, ?, ?, ?, ?, 'dirty', ?, ?, ?, ?)")
        .bind(titleId, ticket.title_name || null, ticket.line_id, sourceId, ticket.source_name || null, checkpoint, ticket.time_sec ?? null, reason, actor.slice(0, 80) || 'manual', now).run()
    }
    await database.prepare(`INSERT INTO title_lines (id, title_id, source_id, playable_status, cleanliness_override, enabled, updated_at)
      VALUES (?, ?, ?, 'unknown', 'dirty', 1, ?)
      ON CONFLICT(id) DO UPDATE SET cleanliness_override = 'dirty', enabled = 1, updated_at = excluded.updated_at`)
      .bind(ticket.line_id, titleId, sourceId, now).run()
    await recomputeCleanLineCounts(env)
    await writeAudit(env, actor, 'ticket_block_line', 'line', ticket.line_id, null, { cleanliness_override: 'dirty', checkpoint: checkpoint || null, time_sec: ticket.time_sec ?? null }, reason)
  } else if (action === 'dirty_source' && ticket.source_id) {
    const source = await database.prepare('SELECT id, cleanliness FROM cms_sources WHERE id = ?').bind(ticket.source_id).first<{ id: string; cleanliness: string }>()
    if (source) {
      await database.prepare("UPDATE cms_sources SET cleanliness = 'dirty', cleanliness_source = 'user_report', cleanliness_updated_at = ?, cleanliness_note = ?, updated_at = ? WHERE id = ?")
        .bind(now, reason, now, ticket.source_id).run()
      await database.prepare("UPDATE title_lines SET cleanliness_override = 'dirty', updated_at = ? WHERE source_id = ? AND enabled = 1").bind(now, ticket.source_id).run().catch(() => undefined)
      await recomputeCleanLineCounts(env)
      await writeAudit(env, actor, 'ticket_dirty_source', 'source', ticket.source_id, { cleanliness: source.cleanliness }, { cleanliness: 'dirty' }, reason)
    }
  } else if (action === 'hide_title' && ticket.title_id) {
    const title = await database.prepare('SELECT id, status FROM titles WHERE id = ?').bind(ticket.title_id).first<{ id: string; status: string }>()
    if (title) {
      await database.prepare("UPDATE titles SET status = 'hidden', hero_eligible = 0, updated_at = ? WHERE id = ?").bind(now, ticket.title_id).run()
      await writeAudit(env, actor, 'ticket_hide_title', 'title', ticket.title_id, { status: title.status }, { status: 'hidden' }, reason)
    }
  }
  const status = action === 'ignore' ? 'ignored' : 'resolved'
  await database.prepare('UPDATE feedback_tickets SET status = ?, resolution_action = ?, resolved_at = ?, resolved_by = ? WHERE id = ?')
    .bind(status, action, now, actor.slice(0, 80), id).run()
  return { id, status, action }
}

/** /api/admin/* 子路由。调用前必须已通过 assertAdmin。 */
export async function handleAdmin(request: Request, env: AdminEnv, path: string): Promise<{ status: number; body: unknown }> {
  const sub = path.slice('/admin'.length) || '/'
  const method = request.method

  if (sub === '/overview' && method === 'GET') return { status: 200, body: await overview(env) }
  if (sub === '/titles' && method === 'GET') return { status: 200, body: await listTitles(env, new URL(request.url).searchParams) }
  if (sub === '/tickets' && method === 'GET') return { status: 200, body: await listTickets(env, new URL(request.url).searchParams.get('status') ?? 'open') }
  const ticketItem = sub.match(/^\/tickets\/(\d+)\/resolve$/)
  if (ticketItem && method === 'POST') return { status: 200, body: await resolveTicket(env, Number(ticketItem[1]), await readBody(request), clientIp(request)) }
  if (sub === '/cleanliness/checks' && method === 'GET') return { status: 200, body: await listLineChecks(env, new URL(request.url).searchParams) }
  if (sub === '/cleanliness/check' && method === 'POST') return { status: 200, body: await recordLineCheck(env, await readBody(request), clientIp(request)) }
  if (sub === '/titles/stats' && method === 'GET') return { status: 200, body: await titleStats(env) }
  if (sub === '/titles/seed' && method === 'POST') return { status: 200, body: await seedTitles(env, clientIp(request)) }
  const titleItem = sub.match(/^\/titles\/([A-Za-z0-9_-]+)$/)
  if (titleItem && method === 'PUT') return { status: 200, body: await updateTitle(env, titleItem[1], await readBody(request), clientIp(request)) }
  if (sub === '/insights' && method === 'GET') return { status: 200, body: await getAdminInsights(env, new URL(request.url).searchParams.get('days') ?? '7') }
  if (sub === '/whoami' && method === 'GET') return { status: 200, body: { ip: clientIp(request), ...geoFromRequest(request) } }
  if (sub === '/sources' && method === 'GET') return { status: 200, body: { sources: await listSources(env) } }
  if (sub === '/sources' && method === 'POST') return { status: 201, body: await addSource(env, await readBody(request)) }
  if (sub === '/sources/import' && method === 'POST') return { status: 200, body: await importSources(env, await readBody(request)) }
  if (sub === '/sources/check' && method === 'POST') return { status: 200, body: await checkAllSources(env) }
  if (sub === '/sources/duplicates' && method === 'GET') return { status: 200, body: await listSourceDuplicates(env) }
  if (sub === '/sources/merge' && method === 'POST') return { status: 200, body: await mergeSources(env, await readBody(request), clientIp(request)) }
  if (sub === '/audit-logs' && method === 'GET') {
    const limit = Number(new URL(request.url).searchParams.get('limit') ?? '50') || 50
    return { status: 200, body: await listAuditLogs(env, limit) }
  }
  if (sub === '/sources/test' && method === 'POST') {
    const result = await testSource(env, await readBody(request))
    void logProbes(env, [{ id: 'test', name: '测试', ...result }])
    return { status: 200, body: result }
  }
  if (sub === '/sources/test-all' && method === 'POST') {
    const result = await testAllSources(env)
    void logProbes(env, result.rows)
    return { status: 200, body: result }
  }

  const item = sub.match(/^\/sources\/([A-Za-z0-9_-]+)$/)
  if (item && method === 'PUT') return { status: 200, body: await updateSource(env, item[1], await readBody(request), clientIp(request)) }
  if (item && method === 'DELETE') return { status: 200, body: await deleteSource(env, item[1], clientIp(request)) }

  if (sub === '/config' && method === 'GET') return { status: 200, body: { config: await getConfig(env) } }
  if (sub === '/config' && method === 'PUT') return { status: 200, body: { config: await setConfig(env, await readBody(request)) } }

  if (sub === '/visits' && method === 'GET') {
    try {
      return { status: 200, body: { visits: await listVisits(env) } }
    } catch (error) {
      throw new AdminError(error instanceof Error ? error.message : '读取访客失败', 503, 'visits_unavailable')
    }
  }
  if (sub === '/visits' && method === 'DELETE') {
    try {
      return { status: 200, body: await clearVisits(env) }
    } catch (error) {
      throw new AdminError(error instanceof Error ? error.message : '清空访客失败', 503, 'visits_unavailable')
    }
  }

  if (sub === '/blocklist' && method === 'GET') {
    try {
      return { status: 200, body: { blocked: await listBlocked(env) } }
    } catch (error) {
      throw new AdminError(error instanceof Error ? error.message : '读取黑名单失败', 503, 'blocklist_unavailable')
    }
  }
  if (sub === '/blocklist' && method === 'POST') {
    const body = await readBody(request)
    try {
      return { status: 201, body: await addBlocked(env, body.ip, body.reason, body.ttlMinutes, clientIp(request)) }
    } catch (error) {
      throw new AdminError(error instanceof Error ? error.message : '封禁失败', 400, 'invalid_block')
    }
  }
  if (sub === '/blocklist' && method === 'DELETE') {
    const ip = new URL(request.url).searchParams.get('ip')
    try {
      return { status: 200, body: await removeBlocked(env, ip) }
    } catch (error) {
      throw new AdminError(error instanceof Error ? error.message : '解封失败', 400, 'invalid_block')
    }
  }

  if (sub === '/rooms' && method === 'GET') return { status: 200, body: { rooms: await listRooms(env), activeWindowSec: ROOM_ACTIVE_MS / 1000 } }

  const roomItem = sub.match(/^\/rooms\/([A-Z0-9]{6})$/)
  if (roomItem && method === 'DELETE') return { status: 200, body: await closeRoom(env, roomItem[1]) }

  if (sub === '/probes' && method === 'GET') {
    const limit = Number(new URL(request.url).searchParams.get('limit') ?? '30') || 30
    return { status: 200, body: await listProbes(env, limit) }
  }

  if (sub === '/playback' && method === 'GET') {
    const days = Number(new URL(request.url).searchParams.get('days') ?? '7') || 7
    return { status: 200, body: await getPlaybackStats(env, days) }
  }

  if (sub === '/audit' && method === 'GET') return { status: 200, body: await getAudit(env) }
  if (sub === '/audit' && method === 'PUT') return { status: 200, body: await saveAudit(env, await readBody(request)) }

  throw new AdminError('接口不存在', 404, 'not_found')
}