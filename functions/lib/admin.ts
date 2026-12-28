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

/**
 * 后台控制台 V1（owner 控制面）。
 *
 * 门禁：单管理员令牌 ADMIN_TOKEN（Cloudflare secret），常数时间比较，fail-closed。
 * 能力：片源运行时增删改启停 + 连通性测试；白名单键值配置；健康总览。
 * 不做：账号 / 角色 / 报表 / 审计。所有写接口都在 /api/admin/* 下，无令牌碰不到。
 */

export type AdminEnv = RoomEnv & { ADMIN_TOKEN?: string }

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
  /** 已知带博彩/推广水印的采集站（逗号分隔源站 ID 或名称），默认含生产已确认的艾旦资源站。 */
  cms_dirty_sources: 'smxk5u7xq9gpl,艾旦资源站',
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

/** 令牌门禁：未配置 secret → 503（绝不裸奔）；缺失或不匹配 → 401。 */
export function assertAdmin(request: Request, env: AdminEnv): void {
  const expected = (env.ADMIN_TOKEN ?? '').trim()
  if (!expected) throw new AdminError('后台未配置令牌', 503, 'admin_not_configured')
  const got = (request.headers.get('x-admin-token') ?? '').trim()
  if (!got || !safeEqual(got, expected)) throw new AdminError('令牌无效', 401, 'unauthorized')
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
  return rows.map(row => ({
    ...row,
    enabled: Number(row.enabled) === 1 ? 1 : 0,
    sort: Number(row.sort) || 0,
    is_adult: Number(row.is_adult) || 0,
    fail_count: Number(row.fail_count) || 0,
  }))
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

export type SourceCheckRow = SourceProbeRow & { enabled: number; lastMs?: number | null; site?: string | null; total?: number | null }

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
        site: source.site ?? null,
        total: source.total ?? null,
      })
    }
  })
  await Promise.all(workers)

  // 在线按耗时升序；失败的按「还留着启用」优先、名字其次，统一压到最后。
  const online = results.filter(row => row.ok).sort((a, b) => a.ms - b.ms)
  const offline = results
    .filter(row => !row.ok)
    .sort((a, b) => (b.enabled - a.enabled) || a.name.localeCompare(b.name, 'zh-Hans-CN'))
  const ordered = [...online, ...offline]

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

async function updateSource(env: AdminEnv, id: string, body: Record<string, unknown>): Promise<SourceRow> {
  const database = db(env)
  const row = await database.prepare('SELECT id, name, api, enabled, sort, updated_at FROM cms_sources WHERE id = ?').bind(id).first<SourceRow>()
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
  const now = Date.now()
  await database.prepare('UPDATE cms_sources SET name = ?, api = ?, enabled = ?, sort = ?, updated_at = ? WHERE id = ?')
    .bind(name, api, enabled, sort, now, id).run()
  // 手动重新启用时清零失败计数，避免历史连挂把下一次抖动直接判死。
  if (enabled === 1 && row.enabled === 0) {
    await database.prepare('UPDATE cms_sources SET fail_count = 0 WHERE id = ?').bind(id).run()
  }
  return { id, name, api, enabled, sort, updated_at: now }
}

async function deleteSource(env: AdminEnv, id: string): Promise<{ deleted: string }> {
  const database = db(env)
  const row = await database.prepare('SELECT id FROM cms_sources WHERE id = ?').bind(id).first()
  if (!row) throw new AdminError('源站不存在', 404, 'source_not_found')
  await database.prepare('DELETE FROM cms_sources WHERE id = ?').bind(id).run()
  return { deleted: id }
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
  const value = str(body.value, 'value', 200, false)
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
  await db(env).prepare('INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .bind(key, value, Date.now()).run()
  configCache = null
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

/** /api/admin/* 子路由。调用前必须已通过 assertAdmin。 */
export async function handleAdmin(request: Request, env: AdminEnv, path: string): Promise<{ status: number; body: unknown }> {
  const sub = path.slice('/admin'.length) || '/'
  const method = request.method

  if (sub === '/overview' && method === 'GET') return { status: 200, body: await overview(env) }
  if (sub === '/insights' && method === 'GET') return { status: 200, body: await getAdminInsights(env, new URL(request.url).searchParams.get('days') ?? '7') }
  if (sub === '/whoami' && method === 'GET') return { status: 200, body: { ip: clientIp(request), ...geoFromRequest(request) } }
  if (sub === '/sources' && method === 'GET') return { status: 200, body: { sources: await listSources(env) } }
  if (sub === '/sources' && method === 'POST') return { status: 201, body: await addSource(env, await readBody(request)) }
  if (sub === '/sources/import' && method === 'POST') return { status: 200, body: await importSources(env, await readBody(request)) }
  if (sub === '/sources/check' && method === 'POST') return { status: 200, body: await checkAllSources(env) }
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
  if (item && method === 'PUT') return { status: 200, body: await updateSource(env, item[1], await readBody(request)) }
  if (item && method === 'DELETE') return { status: 200, body: await deleteSource(env, item[1]) }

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