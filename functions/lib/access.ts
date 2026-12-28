import type { RoomDatabase, RoomEnv } from './room'

/**
 * 访问控制（Pages Functions 侧）。
 *
 * 两层：
 * 1. IP 黑名单——owner 手动封禁滥用 IP，可设自动过期；精确匹配单个 IP。
 * 2. 按 IP 固定窗口限流——搜索/目录、HLS 代理、房间写入分类限速，超限 429。
 *
 * 一律 fail-open：D1 不可用 / 表缺失 / 查询异常时放行，绝不因访问控制拖垮主站。
 * 不做硬 IP 白名单：两人均动态 IP（移动网络 / CGNAT / 异地），白名单会把自己锁门外。
 */

export type AccessEnv = RoomEnv

export type RequestGeo = { country: string; region: string; city: string }

type CfGeo = { country?: unknown; region?: unknown; city?: unknown }

function cleanGeoPart(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  let out = ''
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if (code >= 0x20 && code !== 0x7f) out += ch
  }
  return out.trim().slice(0, max)
}

/** Cloudflare 边缘地理信息；本地/无 cf 对象时回退常见 cf-* 请求头。 */
export function geoFromRequest(request: Request): RequestGeo {
  const cf = (request as Request & { cf?: CfGeo }).cf
  const safeCf = cf && typeof cf === 'object' ? cf : undefined
  const header = (name: string) => request.headers.get(name) ?? ''
  const countryRaw = (cleanGeoPart(safeCf?.country, 8) || cleanGeoPart(header('cf-ipcountry'), 8)).toUpperCase()
  const country = countryRaw === 'XX' || countryRaw === 'T1' ? '' : countryRaw
  const region = cleanGeoPart(safeCf?.region, 60) || cleanGeoPart(header('cf-region'), 60)
  const city = cleanGeoPart(safeCf?.city, 60) || cleanGeoPart(header('cf-city'), 60)
  return { country, region, city }
}

export function clientIp(request: Request): string {
  const cf = request.headers.get('cf-connecting-ip')
  if (cf) return cf.trim()
  const xff = request.headers.get('x-forwarded-for')
  if (xff) return xff.split(',')[0].trim()
  return 'unknown'
}

function db(env: AccessEnv): RoomDatabase | null {
  return env.ROOM_DB ?? null
}

const BLOCK_TTL_MS = 3000
let blockCache: { at: number; map: Map<string, number> } | null = null

async function loadBlocklist(env: AccessEnv): Promise<Map<string, number>> {
  const now = Date.now()
  if (blockCache && now - blockCache.at < BLOCK_TTL_MS) return blockCache.map
  const map = new Map<string, number>()
  const database = db(env)
  if (database) {
    try {
      const { results } = await database.prepare('SELECT ip, expires_at FROM ip_blocklist').all<{ ip: string; expires_at: number }>()
      for (const row of results ?? []) map.set(row.ip, row.expires_at)
    } catch {
      // fail-open：空表
    }
  }
  blockCache = { at: now, map }
  return map
}

/** 该 IP 是否被封（永久或尚未过期）。D1 异常放行。 */
export async function isBlocked(env: AccessEnv, ip: string): Promise<boolean> {
  if (ip === 'unknown') return false
  const map = await loadBlocklist(env)
  const expires = map.get(ip)
  if (expires === undefined) return false
  if (expires === 0) return true
  return Date.now() < expires
}

export type RateClass = 'content' | 'hls' | 'room' | 'admin' | 'telemetry' | 'admin_fail' | 'breach' | 'blocked'

/** 固定窗口限流：D1 upsert 自增并 RETURNING 计数。超限拒绝；D1 异常放行。 */
export async function rateLimit(
  env: AccessEnv,
  ip: string,
  cls: RateClass,
  limit: number,
  windowMs = 60_000,
): Promise<{ allowed: boolean; count: number }> {
  const database = db(env)
  if (!database || limit <= 0 || ip === 'unknown') return { allowed: true, count: 0 }
  const now = Date.now()
  const window = Math.floor(now / windowMs)
  const key = `${ip}|${cls}|${window}`
  const expires = (window + 1) * windowMs + 1000
  try {
    const row = await database
      .prepare('INSERT INTO rate_limit (key, count, expires_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count')
      .bind(key, expires)
      .first<{ count: number }>()
    const count = row?.count ?? 1
    return { allowed: count <= limit, count }
  } catch {
    return { allowed: true, count: 0 }
  }
}

/** 清理过期计数行，由路由 waitUntil 概率触发，避免每请求都删。 */
export async function cleanupRateLimit(env: AccessEnv): Promise<void> {
  const database = db(env)
  if (!database) return
  try {
    await database.prepare('DELETE FROM rate_limit WHERE expires_at < ?').bind(Date.now()).run()
  } catch {
    // ignore
  }
}

export type SecurityEventKind = 'auth_fail' | 'auth_locked' | 'rate_limit' | 'auto_block' | 'blocked_hit' | 'admin_action'

export type SecurityEventRow = {
  id: number
  at: number
  kind: string
  ip: string
  country: string
  region: string
  city: string
  path: string
  detail: string
}

/** 安全事件留痕：只记动作/路径/IP 与地区，不记令牌、请求体或影片内容；D1 异常静默。 */
export async function logSecurityEvent(
  env: AccessEnv,
  input: { kind: SecurityEventKind; request?: Request; ip?: string; path?: string; detail?: string; geo?: RequestGeo },
): Promise<void> {
  const database = db(env)
  if (!database) return
  const request = input.request
  const geo = input.geo ?? (request ? geoFromRequest(request) : { country: '', region: '', city: '' })
  const ip = cleanGeoPart(input.ip ?? (request ? clientIp(request) : 'unknown'), 45) || 'unknown'
  const path = cleanGeoPart(input.path ?? (request ? new URL(request.url).pathname : ''), 160)
  const detail = cleanGeoPart(input.detail ?? '', 200)
  const at = Date.now()
  try {
    await database
      .prepare('INSERT INTO security_events (at, kind, ip, country, region, city, path, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(at, input.kind, ip, geo.country, geo.region, geo.city, path, detail)
      .run()
    if (Math.random() < 0.1) {
      await database.prepare('DELETE FROM security_events WHERE id <= (SELECT MAX(id) - 500 FROM security_events)').run()
    }
  } catch {
    // 表尚未迁移 / D1 抖动：静默，安全事件不能影响主链路
  }
}

export async function listSecurityEvents(env: AccessEnv, limit = 30): Promise<SecurityEventRow[]> {
  const database = db(env)
  if (!database) return []
  const take = Math.min(Math.max(Math.round(limit), 1), 100)
  try {
    const { results } = await database
      .prepare('SELECT id, at, kind, ip, country, region, city, path, detail FROM security_events ORDER BY id DESC LIMIT ?')
      .bind(take)
      .all<SecurityEventRow>()
    return results ?? []
  } catch {
    return []
  }
}

export async function securityKindCounts(env: AccessEnv, since: number): Promise<{ total: number; byKind: Record<string, number> }> {
  const database = db(env)
  const byKind: Record<string, number> = {}
  if (!database) return { total: 0, byKind }
  try {
    const { results } = await database
      .prepare('SELECT kind, COUNT(*) AS n FROM security_events WHERE at >= ? GROUP BY kind')
      .bind(since)
      .all<{ kind: string; n: number }>()
    let total = 0
    for (const row of results ?? []) {
      const n = Number(row.n) || 0
      byKind[row.kind] = n
      total += n
    }
    return { total, byKind }
  } catch {
    return { total: 0, byKind }
  }
}

/** 已封禁 IP 的页面请求按每小时最多记 1 条，避免被刷时把事件表写爆。 */
export async function recordBlockedHit(env: AccessEnv, request: Request): Promise<void> {
  const ip = clientIp(request)
  if (ip === 'unknown') return
  const verdict = await rateLimit(env, ip, 'blocked', 1, 3600_000)
  if (verdict.count === 1) await logSecurityEvent(env, { kind: 'blocked_hit', request, ip })
}

/**
 * 限流命中后的基础防护：
 * - 每个固定限流窗口第一次越界记 1 条 rate_limit 事件；
 * - 10 分钟内 3 个不同窗口都越界 → 自动临时封禁（默认 10 分钟）。
 * 不做永久自动封禁，也不按地区封禁：两人可能用动态 IP，罚短期行为不罚地址身份。
 */
export async function noteRateLimitBreach(
  env: AccessEnv,
  request: Request,
  ip: string,
  cls: RateClass,
  limit: number,
  count: number,
  opts: { autoBlockEnabled: boolean; threshold: number; minutes: number },
): Promise<void> {
  if (ip === 'unknown' || count !== limit + 1) return
  await logSecurityEvent(env, { kind: 'rate_limit', request, ip, detail: `触发 ${cls} 限流（超过 ${limit}/分钟）` })
  if (!opts.autoBlockEnabled || opts.threshold <= 0 || opts.minutes <= 0) return
  const breach = await rateLimit(env, ip, 'breach', 999, 10 * 60_000)
  if (breach.count < opts.threshold) return
  try {
    await addBlocked(env, ip, `连续 ${breach.count} 次触发限流，自动临时封禁 ${opts.minutes} 分钟`, opts.minutes)
    await logSecurityEvent(env, {
      kind: 'auto_block',
      request,
      ip,
      detail: `10 分钟内 ${breach.count} 次触发限流，自动封禁 ${opts.minutes} 分钟`,
    })
  } catch {
    // 当前 IP 保护或 D1 抖动：保持 fail-open
  }
}

export type BlockRow = { ip: string; reason: string; created_at: number; expires_at: number }

function validIp(value: unknown): string {
  const ip = typeof value === 'string' ? value.trim() : ''
  if (!ip || ip.length > 45) throw new Error('IP 不能为空或过长')
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (v4) {
    if (v4.slice(1).every(part => Number(part) <= 255)) return ip
    throw new Error('IPv4 段超出 0-255')
  }
  if (/^[0-9a-fA-F:]+$/.test(ip) && ip.includes(':')) return ip
  throw new Error('不是合法 IPv4 / IPv6')
}

export async function listBlocked(env: AccessEnv): Promise<BlockRow[]> {
  const database = db(env)
  if (!database) return []
  // 过期项不再返回，也不让它们长期占表。过期封禁本来就不再生效，列表里留着只会误导。
  const now = Date.now()
  try {
    await database.prepare('DELETE FROM ip_blocklist WHERE expires_at > 0 AND expires_at <= ?').bind(now).run()
  } catch {
    // fail-open：清理失败不影响读取
  }
  const { results } = await database.prepare('SELECT ip, reason, created_at, expires_at FROM ip_blocklist ORDER BY created_at DESC').all<BlockRow>()
  return results ?? []
}

export async function addBlocked(
  env: AccessEnv,
  ip: unknown,
  reason: unknown,
  ttlMinutes: unknown,
  guardIp?: string,
): Promise<BlockRow> {
  const database = db(env)
  if (!database) throw new Error('数据库未配置')
  const cleanIp = validIp(ip)
  // 后台自己也在用这个出口 IP：封了之后虽然 /api/admin 仍可进，但页面会被中间件拦，
  // 等于把自己锁在门外。直接拒绝，避免一键误伤。
  if (guardIp && cleanIp === guardIp) throw new Error('不能封禁当前后台 IP')
  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 120) : ''
  // 不传时长默认 24 小时；永久封禁必须显式传 0，避免漏参数造成不可逆误封。
  let ttl = 1440
  if (ttlMinutes !== undefined && ttlMinutes !== null && ttlMinutes !== '') {
    ttl = Number(ttlMinutes)
    if (!Number.isFinite(ttl) || ttl < 0 || ttl > 525600) throw new Error('过期分钟数无效（0=永久）')
  }
  const now = Date.now()
  const expires = ttl > 0 ? now + Math.floor(ttl) * 60_000 : 0
  await database
    .prepare('INSERT INTO ip_blocklist (ip, reason, created_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, expires_at = excluded.expires_at')
    .bind(cleanIp, cleanReason, now, expires)
    .run()
  blockCache = null
  return { ip: cleanIp, reason: cleanReason, created_at: now, expires_at: expires }
}

export async function removeBlocked(env: AccessEnv, ip: unknown): Promise<{ removed: string }> {
  const database = db(env)
  if (!database) throw new Error('数据库未配置')
  const cleanIp = validIp(ip)
  await database.prepare('DELETE FROM ip_blocklist WHERE ip = ?').bind(cleanIp).run()
  blockCache = null
  return { removed: cleanIp }
}

/**
 * 访客记录：只记录页面导航（GET + text/html），一个 IP 一行，命中自增。
 * 写盘走 waitUntil，不进响应链路；表缺失 / D1 异常一律静默。
 */
export type VisitRow = {
  ip: string
  first_at: number
  last_at: number
  hits: number
  ua: string
  country: string
  region: string
  city: string
  last_path: string
}

const TZ_OFFSET_MS = 8 * 3600_000

export function dayKey(ts: number): string {
  return new Date(ts + TZ_OFFSET_MS).toISOString().slice(0, 10)
}

export async function recordVisit(env: AccessEnv, request: Request, response: Response): Promise<void> {
  if (request.method !== 'GET') return
  if (response.status >= 400) return
  const ip = clientIp(request)
  if (ip === 'unknown') return
  const url = new URL(request.url)
  if (url.pathname.startsWith('/api/')) return
  const type = response.headers.get('content-type') ?? ''
  if (!type.includes('text/html')) return
  const database = db(env)
  if (!database) return
  const now = Date.now()
  const ua = (request.headers.get('user-agent') ?? '').slice(0, 160)
  const geo = geoFromRequest(request)
  const path = url.pathname.slice(0, 120)
  try {
    await database
      .prepare(
        'INSERT INTO visits (ip, first_at, last_at, hits, ua, country, region, city, last_path) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?) ON CONFLICT(ip) DO UPDATE SET last_at = excluded.last_at, hits = visits.hits + 1, ua = excluded.ua, country = excluded.country, region = excluded.region, city = excluded.city, last_path = excluded.last_path',
      )
      .bind(ip, now, now, ua, geo.country, geo.region, geo.city, path)
      .run()
  } catch {
    // 老库未迁移（缺 region/city 列）时退回旧写入，绝不因统计字段影响访问
    try {
      await database
        .prepare(
          'INSERT INTO visits (ip, first_at, last_at, hits, ua, country, last_path) VALUES (?, ?, ?, 1, ?, ?, ?) ON CONFLICT(ip) DO UPDATE SET last_at = excluded.last_at, hits = visits.hits + 1, ua = excluded.ua, country = excluded.country, last_path = excluded.last_path',
        )
        .bind(ip, now, now, ua, geo.country, path)
        .run()
    } catch {
      // 表未建 / D1 抖动：不影响访问
    }
  }
  // 按日聚合（只保留 35 天），给后台趋势和地区分布用；老库没有表就静默跳过。
  try {
    const day = dayKey(now)
    await database
      .prepare(
        'INSERT INTO visit_daily (day, ip, hits, country, region, city, first_at, last_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?) ON CONFLICT(day, ip) DO UPDATE SET hits = visit_daily.hits + 1, country = excluded.country, region = excluded.region, city = excluded.city, last_at = excluded.last_at',
      )
      .bind(day, ip, geo.country, geo.region, geo.city, now, now)
      .run()
    if (Math.random() < 0.05) {
      await database.prepare('DELETE FROM visit_daily WHERE day < ?').bind(dayKey(now - 35 * 86_400_000)).run()
    }
  } catch {
    // 表未建：忽略
  }
}

export async function listVisits(env: AccessEnv, limit = 300): Promise<VisitRow[]> {
  const database = db(env)
  if (!database) return []
  const take = Math.min(Math.max(limit, 1), 300)
  let results: VisitRow[] = []
  try {
    const response = await database
      .prepare('SELECT ip, first_at, last_at, hits, ua, country, region, city, last_path FROM visits ORDER BY last_at DESC LIMIT ?')
      .bind(take)
      .all<VisitRow>()
    results = response.results ?? []
  } catch {
    const response = await database
      .prepare("SELECT ip, first_at, last_at, hits, ua, country, '' AS region, '' AS city, last_path FROM visits ORDER BY last_at DESC LIMIT ?")
      .bind(take)
      .all<VisitRow>()
    results = response.results ?? []
  }
  void database
    .prepare('DELETE FROM visits WHERE ip IN (SELECT ip FROM visits ORDER BY last_at DESC LIMIT -1 OFFSET 300)')
    .run()
    .catch(() => undefined)
  return results ?? []
}

export type TrafficDay = { day: string; hits: number; ips: number }
export type GeoBucketRow = { country: string; region: string; city: string; hits: number; ips: number }
export type TrafficInsights = {
  days: TrafficDay[]
  totalHits: number
  totalIps: number
  todayHits: number
  todayIps: number
  yesterdayHits: number
  geo: GeoBucketRow[]
}

export async function getTrafficInsights(env: AccessEnv, days = 7): Promise<TrafficInsights> {
  const take = Math.min(Math.max(Math.round(days), 1), 30)
  const now = Date.now()
  const todayStart = Math.floor((now + TZ_OFFSET_MS) / 86_400_000) * 86_400_000 - TZ_OFFSET_MS
  const dayList = Array.from({ length: take }, (_, index) => dayKey(todayStart - (take - 1 - index) * 86_400_000))
  const firstDay = dayList[0] ?? dayKey(now)
  const dailyMap = new Map<string, { hits: number; ips: number }>()
  const geo: GeoBucketRow[] = []
  let totalIps = 0
  const database = db(env)
  if (database) {
    try {
      const daily = await database
        .prepare('SELECT day, SUM(hits) AS hits, COUNT(*) AS ips FROM visit_daily WHERE day >= ? GROUP BY day ORDER BY day')
        .bind(firstDay)
        .all<{ day: string; hits: number; ips: number }>()
      for (const row of daily.results ?? []) {
        dailyMap.set(row.day, { hits: Number(row.hits) || 0, ips: Number(row.ips) || 0 })
      }
      const geoRes = await database
        .prepare(
          'SELECT country, region, city, SUM(hits) AS hits, COUNT(DISTINCT ip) AS ips FROM visit_daily WHERE day >= ? GROUP BY country, region, city ORDER BY hits DESC, ips DESC LIMIT 12',
        )
        .bind(firstDay)
        .all<GeoBucketRow>()
      for (const row of geoRes.results ?? []) {
        geo.push({ country: row.country || '', region: row.region || '', city: row.city || '', hits: Number(row.hits) || 0, ips: Number(row.ips) || 0 })
      }
      const unique = await database
        .prepare('SELECT COUNT(DISTINCT ip) AS n FROM visit_daily WHERE day >= ?')
        .bind(firstDay)
        .first<{ n: number }>()
      totalIps = Number(unique?.n ?? 0)
      if (Math.random() < 0.1) {
        await database.prepare('DELETE FROM visit_daily WHERE day < ?').bind(dayKey(now - 35 * 86_400_000)).run()
      }
    } catch {
      // 老库没有 visit_daily：返回空趋势，页面给升级提示
    }
  }
  const filled = dayList.map(day => ({ day, hits: dailyMap.get(day)?.hits ?? 0, ips: dailyMap.get(day)?.ips ?? 0 }))
  const totalHits = filled.reduce((sum, item) => sum + item.hits, 0)
  const today = filled[filled.length - 1]
  const yesterday = filled[filled.length - 2]
  return {
    days: filled,
    totalHits,
    totalIps,
    todayHits: today?.hits ?? 0,
    todayIps: today?.ips ?? 0,
    yesterdayHits: yesterday?.hits ?? 0,
    geo,
  }
}

/** 清空访客记录。只允许后台令牌调用，用于隐私清理或换手。 */
export async function clearVisits(env: AccessEnv): Promise<{ cleared: number }> {
  const database = db(env)
  if (!database) return { cleared: 0 }
  let cleared = 0
  try {
    const result = await database.prepare('DELETE FROM visits').run() as { meta?: { changes?: number } }
    cleared += Number(result.meta?.changes ?? 0)
  } catch {
    // ignore
  }
  try {
    const result = await database.prepare('DELETE FROM visit_daily').run() as { meta?: { changes?: number } }
    cleared += Number(result.meta?.changes ?? 0)
  } catch {
    // 表未建：忽略
  }
  return { cleared }
}