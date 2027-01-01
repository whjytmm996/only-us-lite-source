import { CatalogError, detailTmdb, discoverTmdb, searchTmdb, topRatedTmdb, trendingTmdb, type CatalogEnv } from '../lib/tmdb'
import type { CatalogMediaType } from '../../src/lib/catalog'
import { handleRoomRequest, RoomError, type RoomEnv } from '../lib/room'
import { browseCms, browseCmsHome, cmsSearchQuery, searchCms } from '../lib/cms'
import { classifyCmsFilms, type CmsClassifyInput } from '../lib/cms-enrich'
import { getDoubanSubject, suggestDouban } from '../lib/douban'
import { hlsSecret, proxyHls, type HlsEnv } from '../lib/hls'
import {
  CloudError,
  createCloudLibrary,
  handleCloudLibraryRequest,
  type CloudEnv,
} from '../lib/cloud-library'
import { AdminError, assertAdmin, handleAdmin, loadConfigCached, loadSourceCleanliness, type AdminEnv } from '../lib/admin'
import { createFeedbackTicket, FeedbackError } from '../lib/feedback'
import {
  cleanupRateLimit,
  clientIp,
  isBlocked,
  logSecurityEvent,
  noteRateLimitBreach,
  rateLimit,
  recordBlockedHit,
  type RateClass,
} from '../lib/access'
import { cleanupPlaybackEvents, getFilmPlaybackHealth, PlaybackError, recordPlaybackEvent } from '../lib/playback'

type Ctx = {
  request: Request
  env: CatalogEnv & RoomEnv & CloudEnv & HlsEnv & AdminEnv & { ROOM_WS?: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } }
  waitUntil: (promise: Promise<unknown>) => void
}

const CACHE_TTL = 300
/** 热门/高分目录过期后继续留在边缘的宽限期：先用旧结果铺屏再后台刷新，上游挂了也不空屏。 */
const CATALOG_STALE_GRACE = 24 * 60 * 60

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      ...(init.headers ?? {}),
    },
  })
}

function fail(error: unknown): Response {
  if (error instanceof CatalogError) {
    return json({ error: error.message, code: error.code }, { status: error.status })
  }
  return json(
    { error: error instanceof Error ? error.message : '聚合 API 内部错误', code: 'internal_error' },
    { status: 500 },
  )
}

async function cachedJson(
  ctx: Ctx,
  url: URL,
  producer: () => Promise<unknown>,
  ttl = CACHE_TTL,
  options: { fresh?: boolean; staleGraceSec?: number } = {},
): Promise<Response> {
  const cacheKey = new Request(url.toString(), { method: 'GET' })
  const cache = typeof caches !== 'undefined' ? caches.default : undefined
  const graceSec = options.staleGraceSec ?? 0
  const store = async (data: unknown, background = false): Promise<Response> => {
    const response = json(data, {
      headers: {
        // 浏览器仍只缓存 ttl 秒；边缘按宽限期留存，过期后由本函数回旧值并后台刷新。
        'cache-control': `public, max-age=${ttl}, s-maxage=${graceSec > 0 ? graceSec : ttl}`,
        'x-catalog-cache': background ? 'refresh' : 'miss',
        ...(graceSec > 0 ? { 'x-catalog-fetched-at': String(Date.now()) } : {}),
      },
    })
    if (cache) {
      if (background) await cache.put(cacheKey, response.clone())
      else ctx.waitUntil(cache.put(cacheKey, response.clone()))
    }
    return response
  }
  if (cache && !options.fresh) {
    const hit = await cache.match(cacheKey)
    if (hit) {
      if (graceSec > 0) {
        const fetchedAt = Number(hit.headers.get('x-catalog-fetched-at') ?? '0')
        const ageSeconds = fetchedAt > 0 ? (Date.now() - fetchedAt) / 1000 : Number.POSITIVE_INFINITY
        if (ageSeconds > ttl) {
          // 过期旧结果先给用户，刷新放后台；刷新失败就继续用旧值，别让首页跟着上游一起挂。
          ctx.waitUntil(
            producer()
              .then(data => store(data, true))
              .catch(() => undefined),
          )
          const stale = new Response(hit.body, hit)
          stale.headers.set('x-catalog-cache', 'stale')
          return stale
        }
      }
      const response = new Response(hit.body, hit)
      response.headers.set('x-catalog-cache', 'hit')
      return response
    }
  }

  const data = await producer()
  return await store(data)
}

/**
 * 在线片源搜索的缓存（10 分钟）。
 *
 * - 1.8.9 之前用 Cache API（caches.default.put）：一次搜索并发抓 49 个采集站，
 *   贴到 Workers 免费版 50 子请求上限，cache.put 本身也算子请求，
 *   结果以 "Too many subrequests" 静默失败，缓存从未真正命中。
 * - 现在持久层存 D1（ROOM_DB）：D1 绑定不占 fetch 子请求额度，跨 colo / isolate 一致。
 *   完整搜索结果 JSON 约 600–700KB，先 gzip + base64 再落库（约 100KB，避开 D1 单行 1MB 限制）。
 * - 再加一层 isolate 内存 L1：同 isolate 内重复搜索直接返回，省掉 D1 往返。
 * - 表未建或 D1 抖动时自动退回实时聚合，不影响搜索本身；fresh=1 跳过两层缓存强制重抓。
 */
const CMS_SEARCH_CACHE_TTL = 600_000
const CMS_SEARCH_CACHE_MAX_CHARS = 500_000
const CMS_SEARCH_GZ_PREFIX = 'gz:'
const CMS_MEMORY_MAX_ENTRIES = 12
const CMS_MEMORY_MAX_CHARS = 6_000_000
const CMS_MEMORY_MAX_BODY = 900_000
const cmsMemoryCache = new Map<string, { body: string; expiresAt: number }>()
let cmsMemoryChars = 0

function memoryGetCmsSearch(key: string, now: number): string | null {
  const hit = cmsMemoryCache.get(key)
  if (!hit) return null
  if (hit.expiresAt <= now) {
    cmsMemoryCache.delete(key)
    cmsMemoryChars -= hit.body.length
    return null
  }
  return hit.body
}

function memorySetCmsSearch(key: string, body: string, expiresAt: number): void {
  if (body.length > CMS_MEMORY_MAX_BODY) return
  const prev = cmsMemoryCache.get(key)
  if (prev) {
    cmsMemoryChars -= prev.body.length
    cmsMemoryCache.delete(key)
  }
  while (cmsMemoryCache.size >= CMS_MEMORY_MAX_ENTRIES || cmsMemoryChars + body.length > CMS_MEMORY_MAX_CHARS) {
    const oldest = cmsMemoryCache.keys().next().value as string | undefined
    if (oldest === undefined) break
    const entry = cmsMemoryCache.get(oldest)
    if (entry) cmsMemoryChars -= entry.body.length
    cmsMemoryCache.delete(oldest)
  }
  cmsMemoryCache.set(key, { body, expiresAt })
  cmsMemoryChars += body.length
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function gzipBase64(text: string): Promise<string> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
  const buffer = await new Response(stream).arrayBuffer()
  return bytesToBase64(new Uint8Array(buffer))
}

async function gunzipBase64(text: string): Promise<string> {
  const stream = new Blob([base64ToBytes(text)]).stream().pipeThrough(new DecompressionStream('gzip'))
  return await new Response(stream).text()
}

async function decodeCmsCacheBody(stored: string): Promise<string> {
  if (stored.startsWith(CMS_SEARCH_GZ_PREFIX)) return await gunzipBase64(stored.slice(CMS_SEARCH_GZ_PREFIX.length))
  return stored
}

async function cachedCmsSearch(
  ctx: Ctx,
  keyUrl: URL,
  producer: () => Promise<unknown>,
  fresh: boolean,
  ttlMs: number = CMS_SEARCH_CACHE_TTL,
  responseCacheControl?: string,
): Promise<Response> {
  const db = ctx.env.ROOM_DB
  const cacheKey = keyUrl.toString()
  const now = Date.now()
  const headers = (base: Record<string, string>): Record<string, string> => ({
    ...base,
    ...(!fresh && responseCacheControl ? { 'cache-control': responseCacheControl } : {}),
  })

  if (!fresh) {
    const local = memoryGetCmsSearch(cacheKey, now)
    if (local) {
      try {
        return json(JSON.parse(local), { headers: headers({ 'x-catalog-cache': 'hit-l1' }) })
      } catch {
        /* 内存体损坏就当没命中 */
      }
    }
    if (db) {
      try {
        const row = await db
          .prepare('SELECT body, expires_at FROM cms_search_cache WHERE cache_key = ?')
          .bind(cacheKey)
          .first<{ body: string; expires_at: number }>()
        if (row && row.expires_at > now) {
          const body = await decodeCmsCacheBody(row.body)
          memorySetCmsSearch(cacheKey, body, row.expires_at)
          return json(JSON.parse(body), { headers: headers({ 'x-catalog-cache': 'hit' }) })
        }
      } catch {
        /* 表还没建、缓存体损坏或 D1 临时失败：不拦搜索 */
      }
    }
  }

  const data = await producer()
  const body = JSON.stringify(data)
  const expiresAt = now + ttlMs
  memorySetCmsSearch(cacheKey, body, expiresAt)
  if (db) {
    try {
      const stored = CMS_SEARCH_GZ_PREFIX + (await gzipBase64(body))
      if (stored.length <= CMS_SEARCH_CACHE_MAX_CHARS) {
        await db
          .prepare(
            `INSERT INTO cms_search_cache (cache_key, body, expires_at) VALUES (?, ?, ?)
             ON CONFLICT(cache_key) DO UPDATE SET body = excluded.body, expires_at = excluded.expires_at`,
          )
          .bind(cacheKey, stored, expiresAt)
          .run()
        if (Math.random() < 0.05) {
          await db.prepare('DELETE FROM cms_search_cache WHERE expires_at < ?').bind(now).run()
        }
      }
    } catch {
      /* 写缓存失败不影响这次返回 */
    }
  }
  return json(data, { headers: headers({ 'x-catalog-cache': 'miss' }) })
}

/**
 * 豆瓣接口的缓存。和 cachedJson 的区别：空结果只缓存 10 分钟。
 * 豆瓣偶发 403/超时时我们会返回空数组，这种「空」不能钉在边缘 24 小时，
 * 否则一次抖动等于一整天搜不到豆瓣。
 */
async function cachedDoubanJson(ctx: Ctx, url: URL, producer: () => Promise<{ items?: unknown[] } | unknown>): Promise<Response> {
  const cacheKey = new Request(url.toString(), { method: 'GET' })
  const cache = typeof caches !== 'undefined' ? caches.default : undefined
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) {
      const response = new Response(hit.body, hit)
      response.headers.set('x-douban-cache', 'hit')
      return response
    }
  }

  const data = await producer()
  const empty = Boolean(data && typeof data === 'object' && Array.isArray((data as { items?: unknown[] }).items) && (data as { items: unknown[] }).items.length === 0)
  const ttl = empty ? 600 : 24 * 3600
  const response = json(data, {
    headers: {
      // 浏览器/SW 最多留 1 小时，边缘按 ttl 缓存。
      'cache-control': `public, max-age=3600, s-maxage=${ttl}`,
      'x-douban-cache': 'miss',
    },
  })
  if (cache) ctx.waitUntil(cache.put(cacheKey, response.clone()))
  return response
}

const POSTER_TTL = 7 * 24 * 3600
const POSTER_PATH_RE = /^\/t\/p\/(?:w\d+|h\d+|original)\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp)$/i
const DOUBAN_POSTER_RE = /^douban:(img\d+\.doubanio\.com)\/(view\/photo\/[a-z0-9_]+\/public\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp))$/i
const POSTER_MAX_BYTES = 1.5 * 1024 * 1024
const CMS_POSTER_TIMEOUT_MS = 8000
const CMS_POSTER_MAX_HOPS = 2
const CMS_POSTER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

/** 阻止站内图片代理被拿去做内网探测：只允许公网 http(s)、标准端口、无凭据。 */
function isPrivatePosterHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true
  if (host.includes(':')) {
    return host === '::' || host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80') || host.startsWith('::ffff:')
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const octets = host.split('.').map(Number)
    if (octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return true
    const [a, b] = octets
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
  }
  return false
}

function parseCmsPosterUrl(upstream: string): URL | null {
  if (!upstream.startsWith('cms:')) return null
  try {
    const parsed = new URL(upstream.slice(4))
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.username || parsed.password) return null
    if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return null
    if (isPrivatePosterHost(parsed.hostname)) return null
    return parsed
  } catch {
    return null
  }
}

async function posterCacheDigest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes).slice(0, 16)).map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 外部 CMS 海报取图：手动跟随重定向并逐跳校验目标，最多 2 跳，超时 8 秒。 */
async function fetchCmsPoster(target: URL): Promise<Response | null> {
  let current = target
  for (let hop = 0; hop <= CMS_POSTER_MAX_HOPS; hop += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CMS_POSTER_TIMEOUT_MS)
    try {
      const res = await fetch(current.toString(), {
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'image/avif,image/webp,image/*', 'user-agent': CMS_POSTER_UA },
      })
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        try { await res.body?.cancel() } catch { /* 忽略清理失败 */ }
        if (!location || hop === CMS_POSTER_MAX_HOPS) return null
        let next: URL
        try { next = new URL(location, current) } catch { return null }
        const validated = parseCmsPosterUrl(`cms:${next.toString()}`)
        if (!validated) return null
        current = validated
        continue
      }
      return res
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
  return null
}

/**
 * 海报走站内代理。TMDB / 豆瓣图床 / 外部 CMS 图床统一从边缘取回并缓存 7 天。
 * CMS 图床带本站 Referer 常被 403/503，服务端不带 Referer 取图；只允许公网 http(s)、
 * 标准端口、无凭据，重定向逐跳校验，响应必须是图片且不超过 1.5MB。
 */
async function posterProxy(ctx: Ctx, url: URL): Promise<Response> {
  const upstream = url.searchParams.get('u') ?? ''
  const douban = DOUBAN_POSTER_RE.exec(upstream)
  const cmsTarget = parseCmsPosterUrl(upstream)
  const tmdb = POSTER_PATH_RE.test(upstream)
  if (!tmdb && !douban && !cmsTarget) {
    return json({ error: '图片地址无效', code: 'invalid_poster' }, { status: 400 })
  }
  const cache = typeof caches !== 'undefined' ? caches.default : undefined
  // 缓存键放在本站域名下的固定前缀里，只认路径部分；和真实请求地址分开，避免互相串。
  const cachePath = douban
    ? `/douban/${douban[1]}/${douban[2]}`
    : cmsTarget
      ? `/cms/${await posterCacheDigest(cmsTarget.toString())}`
      : upstream
  const cacheKey = new Request(`${url.origin}/api/poster-cache${cachePath}`, { method: 'GET' })
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) {
      const cached = new Response(hit.body, hit)
      cached.headers.set('x-poster-cache', 'hit')
      cached.headers.set('cache-control', `public, max-age=${POSTER_TTL}, s-maxage=${POSTER_TTL}, stale-while-revalidate=86400`)
      return cached
    }
  }

  let response: Response | null
  if (cmsTarget) {
    response = await fetchCmsPoster(cmsTarget)
  } else {
    // 豆瓣图床带我方 Referer 会返回 403，必须用豆瓣自己的 Referer 取；TMDB 仍直取。
    const target = douban ? `https://${douban[1]}/${douban[2]}` : `https://image.tmdb.org${upstream}`
    try {
      response = await fetch(target, {
        headers: {
          accept: 'image/avif,image/webp,image/*',
          ...(douban ? { referer: 'https://movie.douban.com/', 'user-agent': 'Mozilla/5.0 (compatible; OnlyUsPoster/1.0)' } : {}),
        },
      })
    } catch {
      response = null
    }
  }
  if (!response || !response.ok) return json({ error: '图片获取失败', code: 'poster_upstream' }, { status: 502 })
  const type = response.headers.get('content-type') ?? ''
  if (!type.startsWith('image/')) return json({ error: '图片格式无效', code: 'invalid_poster' }, { status: 502 })
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > POSTER_MAX_BYTES) return json({ error: '图片过大', code: 'invalid_poster' }, { status: 502 })
  const body = await response.arrayBuffer()
  if (body.byteLength > POSTER_MAX_BYTES) return json({ error: '图片过大', code: 'invalid_poster' }, { status: 502 })

  const out = new Response(body, {
    status: 200,
    headers: {
      'content-type': type,
      'cache-control': `public, max-age=${POSTER_TTL}, s-maxage=${POSTER_TTL}, stale-while-revalidate=86400`,
      'x-poster-cache': 'miss',
    },
  })
  // 写缓存的结果写进响应头，线上能直接看出边缘缓存有没有写进去。
  let putState = 'skip'
  if (cache) {
    try {
      await cache.put(cacheKey, out.clone())
      putState = 'ok'
    } catch (error) {
      putState = `err:${String(error instanceof Error ? error.message : error).slice(0, 80)}`
    }
  }
  out.headers.set('x-poster-put', putState)
  return out
}

export async function onRequest(ctx: Ctx): Promise<Response> {
  const url = new URL(ctx.request.url)
  const path = url.pathname.replace(/^\/api/, '') || '/'
  const method = ctx.request.method

  try {
    const isRoom = /^\/room\/[A-Z0-9]{6}$/.test(path)
    const isLibraryRoot = path === '/library'
    const isLibraryItem = /^\/library\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(path)
    const isAdmin = path === '/admin' || path.startsWith('/admin/')
    const isPlaybackReport = path === '/playback/report'
    const isPlaybackHealth = path === '/playback/health'
    const isFeedback = path === '/feedback'
    const isCmsRecognize = path === '/cms/recognize'
    if (method !== 'GET' && method !== 'HEAD' && !isRoom && !isLibraryRoot && !isLibraryItem && !isAdmin && !isPlaybackReport && !isFeedback && !isCmsRecognize) {
      return json({ error: '只支持 GET / HEAD / POST / PUT', code: 'method_not_allowed' }, { status: 405 })
    }

    if (path === '/health') {
      return json({
        ok: true,
        tmdbConfigured: Boolean(ctx.env.TMDB_API_KEY || ctx.env.TMDB_BEARER_TOKEN || ctx.env.CATALOG_MOCK === '1'),
        mock: ctx.env.CATALOG_MOCK === '1',
        region: ctx.env.DEFAULT_REGION ?? 'CN',
        roomRelayConfigured: Boolean(ctx.env.ROOM_DB),
        roomSocketConfigured: Boolean(ctx.env.ROOM_WS),
        cloudLibraryConfigured: Boolean(ctx.env.ROOM_DB),
        hlsSigned: Boolean(hlsSecret(ctx.env)),
      })
    }

    // IP 黑名单：精确封禁，永久或到点自动解封。health 始终放行；
    // /api/admin/* 也放行，否则误封自己的出口 IP 后连解封入口都进不去。
    const ip = clientIp(ctx.request)
    if (!isAdmin && await isBlocked(ctx.env, ip)) {
      ctx.waitUntil(recordBlockedHit(ctx.env, ctx.request))
      return json({ error: '该 IP 已被限制访问', code: 'ip_blocked' }, { status: 403 })
    }

    // 海报不占内容接口的限流额度，也不受维护模式影响。
    if (path === '/poster') return await posterProxy(ctx, url)

    if (isAdmin) {
      // 后台令牌是单因子，必须限速：D1 异常时 rateLimit 自动放行，不会把后台锁死。
      const verdict = await rateLimit(ctx.env, ip, 'admin', 60)
      if (!verdict.allowed) return json({ error: '尝试过于频繁，请稍后再试', code: 'rate_limited' }, { status: 429 })
      try {
        await assertAdmin(ctx.request, ctx.env)
        const result = await handleAdmin(ctx.request, ctx.env, path)
        if (method !== 'GET' && method !== 'HEAD') {
          ctx.waitUntil(logSecurityEvent(ctx.env, { kind: 'admin_action', request: ctx.request, detail: `${method} ${path}` }))
        }
        return json(result.body, { status: result.status })
      } catch (error) {
        if (error instanceof AdminError) {
          // 令牌错误 5 次 / 15 分钟锁定该 IP 的令牌尝试；有效令牌在 assertAdmin 已放行，不会被误锁。
          if (error.status === 401) {
            const fail = await rateLimit(ctx.env, ip, 'admin_fail', 5, 15 * 60_000)
            if (fail.count <= 5) {
              ctx.waitUntil(logSecurityEvent(ctx.env, { kind: 'auth_fail', request: ctx.request, detail: '后台令牌错误' }))
            } else if (fail.count === 6) {
              ctx.waitUntil(logSecurityEvent(ctx.env, { kind: 'auth_locked', request: ctx.request, detail: '15 分钟内错误 5 次，已锁定令牌尝试' }))
            }
            if (fail.count > 5) {
              return json({ error: '令牌错误次数过多，请 15 分钟后再试', code: 'admin_locked' }, { status: 429 })
            }
          }
          return json({ error: error.message, code: error.code }, { status: error.status })
        }
        throw error
      }
    }

    // 运行时配置（~3s 缓存）。维护模式只停新内容分发，已在播的房间与 admin/health 不受影响。
    const cfg = await loadConfigCached(ctx.env)

    // 按 IP 分类限流（fail-open）。HLS 分片多，额度放宽，绝不卡正常播放。
    if (cfg.rate_limit_enabled === '1') {
      let cls: RateClass | null = null
      let limit = 0
      if (path === '/cms/search' || path === '/cms/home' || path === '/cms/recognize' || path.startsWith('/catalog/')) {
        cls = 'content'
        limit = Number(cfg.rl_content_per_min) || 60
      } else if (path === '/hls') {
        cls = 'hls'
        limit = Number(cfg.rl_hls_per_min) || 600
      } else if (path.startsWith('/room/') || isLibraryRoot || isLibraryItem) {
        cls = 'room'
        limit = Number(cfg.rl_room_per_min) || 120
      } else if (isPlaybackReport || isPlaybackHealth) {
        cls = 'telemetry'
        limit = 120
      }
      if (cls) {
        const verdict = await rateLimit(ctx.env, ip, cls, limit)
        if (!verdict.allowed) {
          ctx.waitUntil(
            noteRateLimitBreach(ctx.env, ctx.request, ip, cls, limit, verdict.count, {
              autoBlockEnabled: cfg.auto_block_enabled === '1',
              threshold: Number(cfg.auto_block_threshold) || 3,
              minutes: Number(cfg.auto_block_minutes) || 10,
            }),
          )
          return json({ error: '请求过于频繁，请稍后再试', code: 'rate_limited' }, { status: 429 })
        }
      }
      if (Math.random() < 0.02) ctx.waitUntil(cleanupRateLimit(ctx.env))
    }

    if (cfg.maintenance === '1' && (path === '/cms/search' || path === '/cms/home' || path.startsWith('/catalog/') || path === '/hls')) {
      return json({ error: cfg.maintenance_message || '系统维护中，稍后再来', code: 'maintenance' }, { status: 503 })
    }

    // 轻量播放遥测：只收线路/耗时/错误分类，不阻塞播放；维护模式不拦它。
    if (isPlaybackReport) {
      try {
        const result = await recordPlaybackEvent(ctx.request, ctx.env)
        if (Math.random() < 0.02) ctx.waitUntil(cleanupPlaybackEvents(ctx.env))
        return json(result)
      } catch (error) {
        if (error instanceof PlaybackError) return json({ error: error.message, code: error.code }, { status: error.status })
        throw error
      }
    }

    // 影片 × 线路的 24h 真实播放成功率 / 连续失败熔断 / 可播有效期内状态；只读聚合，不暴露原始事件。
    if (isPlaybackHealth) {
      const filmKey = (url.searchParams.get('film') ?? '').trim().toLowerCase()
      if (!/^[a-z0-9]{1,40}$/.test(filmKey)) {
        return json({ error: '缺少有效的影片标识', code: 'invalid_film' }, { status: 400 })
      }
      const health = await getFilmPlaybackHealth(ctx.env, filmKey)
      return json(health, { headers: { 'cache-control': 'no-store' } })
    }

    if (path === '/feedback' && method === 'POST') {
      try {
        return json(await createFeedbackTicket(ctx.request, ctx.env))
      } catch (error) {
        if (error instanceof FeedbackError) return json({ error: error.message, code: error.code }, { status: error.status })
        throw error
      }
    }

    // 片源站干净度名单：后台可配置，前端在详情/房间加载时拉取；只暴露源站标识/名称，不含密钥。
    if (path === '/cms/cleanliness') {
      const cleanliness = await loadSourceCleanliness(ctx.env)
      return json(cleanliness, { headers: { 'cache-control': 'no-store' } })
    }

    if (path === '/cms/home') {
      // 缓存键只保留路径 + 版本号 + 上海自然日：同一天所有 worker/请求共用一份首页快照，
      // TTL 到次日 00:00（UTC+8），避免 10 分钟一换池子让首页数量来回跳。
      const cacheUrl = new URL(url.pathname, url.origin)
      const nowMs = Date.now()
      const shanghaiNow = nowMs + 8 * 60 * 60 * 1000
      const dayKey = new Date(shanghaiNow).toISOString().slice(0, 10)
      const nextShanghaiMidnight = (Math.floor(shanghaiNow / 86_400_000) + 1) * 86_400_000 - 8 * 60 * 60 * 1000
      cacheUrl.searchParams.set('v', '14')
      cacheUrl.searchParams.set('day', dayKey)
      const fresh = url.searchParams.get('fresh') === '1'
      return await cachedCmsSearch(
        ctx,
        cacheUrl,
        () => browseCmsHome(ctx.env),
        fresh,
        Math.max(60_000, nextShanghaiMidnight - nowMs),
        'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
      )
    }

    // 首页候选片的 TMDB / 豆瓣身份核对：独立路由把外网 fetch 控制在 38 次以内，
    // 不和 /cms/home 的 49 个采集站请求挤同一个 50 子请求额度。
    if (path === '/cms/recognize' && method === 'POST') {
      let body: unknown = null
      try {
        body = await ctx.request.json()
      } catch {
        return json({ error: '请求体不是合法 JSON', code: 'invalid_body' }, { status: 400 })
      }
      const rawItems = Array.isArray((body as { items?: unknown } | null)?.items) ? (body as { items: unknown[] }).items : []
      if (rawItems.length === 0) return json({ error: '缺少待识别的片单', code: 'invalid_items' }, { status: 400 })
      if (rawItems.length > 64) return json({ error: '一次最多识别 64 部', code: 'too_many_items' }, { status: 400 })
      const items: CmsClassifyInput[] = []
      for (const item of rawItems) {
        if (!item || typeof item !== 'object') continue
        const raw = item as Record<string, unknown>
        const key = typeof raw.key === 'string' ? raw.key.trim().slice(0, 40) : ''
        const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 120) : ''
        if (!key || !name) continue
        items.push({
          key,
          name,
          year: typeof raw.year === 'string' ? raw.year.trim().slice(0, 12) : '',
          episodeCount: Math.max(1, Math.min(9999, Number(raw.episodeCount) || 1)),
          ...(typeof raw.type === 'string' && raw.type.trim() ? { type: raw.type.trim().slice(0, 30) } : {}),
          ...(Number(raw.lineCount) > 0 ? { lineCount: Math.max(1, Math.min(9999, Number(raw.lineCount))) } : {}),
          ...(Number(raw.siteCount) > 0 ? { siteCount: Math.max(1, Math.min(999, Number(raw.siteCount))) } : {}),
        })
      }
      if (items.length === 0) return json({ error: '片单条目格式无效', code: 'invalid_items' }, { status: 400 })
      const result = await classifyCmsFilms(ctx.env, items)
      return json(result, { headers: { 'cache-control': 'no-store' } })
    }

    if (path === '/cms/search') {
      const query = (url.searchParams.get('wd') ?? '').trim()
      if (!query) return json({ error: '请输入片名', code: 'invalid_query' }, { status: 400 })
      const maxLen = Number(cfg.cms_max_query_len) || 80
      if (query.length > maxLen) return json({ error: `搜索词不能超过 ${maxLen} 个字符`, code: 'invalid_query' }, { status: 400 })
      const upstreamQuery = cmsSearchQuery(query)
      // 采集站慢时一次搜索要几秒：按「查询词 + 来源」缓存十分钟，重复打开同一部片秒开；
      // 详情页点「重新获取」带 fresh=1，跳过缓存重新查一遍并刷新缓存。
      const compact = url.searchParams.get('compact') === '1'
      const origin = compact ? '' : ctx.request.headers.get('origin') ?? ''
      const cacheUrl = new URL(url)
      cacheUrl.searchParams.set('o', origin)
      // 缓存键和业务查询分开：全角/大小写/多余空白都归一，原 query 仍原样交给采集站。
      // 响应结构升级（films + adultFilms 分区）时换缓存代际，避免上线后十分钟内读到旧的混合结果。
      cacheUrl.searchParams.set('wd', upstreamQuery.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim())
      cacheUrl.searchParams.set('v', '5')
      const fresh = url.searchParams.get('fresh') === '1'
      cacheUrl.searchParams.delete('fresh')
      return await cachedCmsSearch(
        ctx,
        cacheUrl,
        () => (compact ? browseCms(upstreamQuery, ctx.env) : searchCms(upstreamQuery, ctx.env, origin || undefined)),
        fresh,
      )
    }

    // m3u8 / 分片代理：跨域、响应头、HTTPS 页面播 HTTP 流都在这里兜住。
    if (path === '/hls') {
      if (cfg.hls_proxy_enabled === '0') return json({ error: '代理已临时关闭', code: 'hls_proxy_disabled' }, { status: 503 })
      return await proxyHls(ctx.request, url, ctx.env)
    }

    if (isLibraryRoot) {
      try {
        const result = await createCloudLibrary(ctx.request, ctx.env)
        return json(result, { status: 201 })
      } catch (error) {
        if (error instanceof CloudError) {
          return json({ error: error.message, code: error.code }, { status: error.status })
        }
        throw error
      }
    }

    if (isLibraryItem) {
      try {
        const result = await handleCloudLibraryRequest(ctx.request, ctx.env, path.slice('/library/'.length))
        return json(result.body, { status: result.status })
      } catch (error) {
        if (error instanceof CloudError) {
          return json({ error: error.message, code: error.code }, { status: error.status })
        }
        throw error
      }
    }

    const roomSocketPath = path.match(/^\/room\/([A-Z0-9]{6})\/ws$/)
    if (roomSocketPath) {
      if (!ctx.env.ROOM_WS) {
        return json({ error: '实时通道不可用', code: 'room_socket_unavailable' }, { status: 503 })
      }
      const stub = ctx.env.ROOM_WS.get(ctx.env.ROOM_WS.idFromName(roomSocketPath[1]))
      const socketUrl = new URL(ctx.request.url)
      socketUrl.pathname = '/ws'
      socketUrl.searchParams.set('code', roomSocketPath[1])
      return await stub.fetch(new Request(socketUrl.toString(), ctx.request))
    }

    const roomPath = path.match(/^\/room\/([A-Z0-9]{6})$/)
    if (roomPath) {
      try {
        const result = await handleRoomRequest(ctx.request, ctx.env, roomPath[1], url)
        return json(result.body, { status: result.status })
      } catch (error) {
        if (error instanceof RoomError) {
          return json({ error: error.message, code: error.code }, { status: error.status })
        }
        throw error
      }
    }

    if (path === '/catalog/trending') {
      const page = Math.min(10, Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1))
      return await cachedJson(
        ctx,
        url,
        () => trendingTmdb(ctx.env, url.searchParams.get('language'), page),
        CACHE_TTL,
        { staleGraceSec: CATALOG_STALE_GRACE },
      )
    }

    if (path === '/catalog/top-rated') {
      const page = Math.min(10, Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1))
      return await cachedJson(
        ctx,
        url,
        () => topRatedTmdb(ctx.env, url.searchParams.get('language'), page),
        CACHE_TTL,
        { staleGraceSec: CATALOG_STALE_GRACE },
      )
    }

    if (path === '/catalog/discover') {
      const genre = (url.searchParams.get('genre') ?? '').trim()
      if (!genre) return json({ error: '缺少影片类型', code: 'invalid_query' }, { status: 400 })
      const page = Math.min(10, Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1))
      return await cachedJson(ctx, url, () =>
        discoverTmdb(ctx.env, genre, url.searchParams.get('language'), page),
      )
    }

    if (path === '/catalog/search') {
      const query = (url.searchParams.get('q') ?? '').trim()
      if (!query) return json({ error: '请输入片名', code: 'invalid_query' }, { status: 400 })
      if (query.length > 80) return json({ error: '搜索词不能超过 80 个字符', code: 'invalid_query' }, { status: 400 })
      const page = Math.min(20, Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1))
      return await cachedJson(ctx, url, () =>
        searchTmdb(
          ctx.env,
          query,
          url.searchParams.get('language'),
          page,
          url.searchParams.get('region'),
        ),
      )
    }

    if (path === '/douban/suggest') {
      const query = (url.searchParams.get('q') ?? '').trim()
      if (!query) return json({ error: '请输入片名', code: 'invalid_query' }, { status: 400 })
      if (query.length > 80) return json({ error: '搜索词不能超过 80 个字符', code: 'invalid_query' }, { status: 400 })
      return await cachedDoubanJson(ctx, url, async () => ({ items: await suggestDouban(query) }))
    }

    const doubanSubject = path.match(/^\/douban\/subject\/(\d{4,12})$/)
    if (doubanSubject) {
      const reviews = Math.min(10, Math.max(0, Number(url.searchParams.get('reviews') ?? '3') || 3))
      return await cachedDoubanJson(ctx, url, async () => {
        const subject = await getDoubanSubject(doubanSubject[1], reviews)
        if (!subject) throw new CatalogError(404, 'not_found', '豆瓣条目暂时取不到，稍后再试')
        return subject
      })
    }

    const detail = path.match(/^\/catalog\/film\/(\d+)$/)
    if (detail) {
      const tmdbId = Number(detail[1])
      if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) {
        return json({ error: '影片 ID 无效', code: 'invalid_id' }, { status: 400 })
      }
      const mediaTypeRaw = url.searchParams.get('mediaType') ?? 'movie'
      if (mediaTypeRaw !== 'movie' && mediaTypeRaw !== 'tv') {
        return json({ error: 'mediaType 必须是 movie 或 tv', code: 'invalid_media_type' }, { status: 400 })
      }
      const mediaType: CatalogMediaType = mediaTypeRaw
      return await cachedJson(ctx, url, () =>
        detailTmdb(ctx.env, tmdbId, mediaType, url.searchParams.get('language'), url.searchParams.get('region')),
      )
    }

    return json({ error: '接口不存在', code: 'not_found' }, { status: 404 })
  } catch (error) {
    return fail(error)
  }
}
