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

export type RateClass = 'content' | 'hls' | 'room'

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
  const { results } = await database.prepare('SELECT ip, reason, created_at, expires_at FROM ip_blocklist ORDER BY created_at DESC').all<BlockRow>()
  return results ?? []
}

export async function addBlocked(env: AccessEnv, ip: unknown, reason: unknown, ttlMinutes: unknown): Promise<BlockRow> {
  const database = db(env)
  if (!database) throw new Error('数据库未配置')
  const cleanIp = validIp(ip)
  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 120) : ''
  let ttl = 0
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