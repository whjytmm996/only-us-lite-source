import { CatalogError, detailTmdb, discoverTmdb, searchTmdb, trendingTmdb, type CatalogEnv } from '../lib/tmdb'
import type { CatalogMediaType } from '../../src/lib/catalog'
import { handleRoomRequest, RoomError, type RoomEnv } from '../lib/room'
import { searchCms } from '../lib/cms'
import { hlsSecret, proxyHls, type HlsEnv } from '../lib/hls'
import {
  CloudError,
  createCloudLibrary,
  handleCloudLibraryRequest,
  type CloudEnv,
} from '../lib/cloud-library'
import { AdminError, assertAdmin, handleAdmin, loadConfigCached, type AdminEnv } from '../lib/admin'
import { cleanupRateLimit, clientIp, isBlocked, rateLimit, type RateClass } from '../lib/access'

type Ctx = {
  request: Request
  env: CatalogEnv & RoomEnv & CloudEnv & HlsEnv & AdminEnv & { ROOM_WS?: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } }
  waitUntil: (promise: Promise<unknown>) => void
}

const CACHE_TTL = 300

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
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
  options: { fresh?: boolean } = {},
): Promise<Response> {
  const cacheKey = new Request(url.toString(), { method: 'GET' })
  const cache = typeof caches !== 'undefined' ? caches.default : undefined
  if (cache && !options.fresh) {
    const hit = await cache.match(cacheKey)
    if (hit) {
      const response = new Response(hit.body, hit)
      response.headers.set('x-catalog-cache', 'hit')
      return response
    }
  }

  const data = await producer()
  const response = json(data, {
    headers: {
      'cache-control': `public, max-age=${ttl}, s-maxage=${ttl}`,
      'x-catalog-cache': 'miss',
    },
  })
  if (cache) ctx.waitUntil(cache.put(cacheKey, response.clone()))
  return response
}

const POSTER_TTL = 7 * 24 * 3600
const POSTER_PATH_RE = /^\/t\/p\/(?:w\d+|h\d+|original)\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp)$/i
const POSTER_MAX_BYTES = 1.5 * 1024 * 1024

/**
 * 海报走站内代理。国内直连 image.tmdb.org 一张要 3.5 秒，还占着浏览器的连接数；
 * 这里从边缘取回后缓存一份（浏览器再缓存 7 天），之后同一张图基本是就近返回。
 * 只放行 TMDB 的图片路径，不能当通用图片代理用。
 */
async function posterProxy(ctx: Ctx, url: URL): Promise<Response> {
  const upstream = url.searchParams.get('u') ?? ''
  if (!POSTER_PATH_RE.test(upstream)) {
    return json({ error: '图片地址无效', code: 'invalid_poster' }, { status: 400 })
  }
  const cache = typeof caches !== 'undefined' ? caches.default : undefined
  // 缓存键放在本站域名下的固定前缀里，只认路径部分；和真实请求地址分开，避免互相串。
  const cacheKey = new Request(`${url.origin}/api/poster-cache${upstream}`, { method: 'GET' })
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) {
      const cached = new Response(hit.body, hit)
      cached.headers.set('x-poster-cache', 'hit')
      return cached
    }
  }

  const response = await fetch(`https://image.tmdb.org${upstream}`, {
    headers: { accept: 'image/avif,image/webp,image/*' },
  })
  if (!response.ok) return json({ error: '图片获取失败', code: 'poster_upstream' }, { status: 502 })
  const type = response.headers.get('content-type') ?? ''
  if (!type.startsWith('image/')) return json({ error: '图片格式无效', code: 'invalid_poster' }, { status: 502 })
  const body = await response.arrayBuffer()
  if (body.byteLength > POSTER_MAX_BYTES) return json({ error: '图片过大', code: 'invalid_poster' }, { status: 502 })

  const out = new Response(body, {
    status: 200,
    headers: {
      'content-type': type,
      'cache-control': `public, max-age=${POSTER_TTL}`,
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
    const isAdmin = path.startsWith('/admin')
    if (method !== 'GET' && method !== 'HEAD' && !isRoom && !isLibraryRoot && !isLibraryItem && !isAdmin) {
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

    // IP 黑名单：精确封禁，永久或到点自动解封。health 始终放行。
    const ip = clientIp(ctx.request)
    if (await isBlocked(ctx.env, ip)) {
      return json({ error: '该 IP 已被限制访问', code: 'ip_blocked' }, { status: 403 })
    }

    // 海报不占内容接口的限流额度，也不受维护模式影响。
    if (path === '/poster') return await posterProxy(ctx, url)

    if (isAdmin) {
      try {
        assertAdmin(ctx.request, ctx.env)
        const result = await handleAdmin(ctx.request, ctx.env, path)
        return json(result.body, { status: result.status })
      } catch (error) {
        if (error instanceof AdminError) return json({ error: error.message, code: error.code }, { status: error.status })
        throw error
      }
    }

    // 运行时配置（~3s 缓存）。维护模式只停新内容分发，已在播的房间与 admin/health 不受影响。
    const cfg = await loadConfigCached(ctx.env)

    // 按 IP 分类限流（fail-open）。HLS 分片多，额度放宽，绝不卡正常播放。
    if (cfg.rate_limit_enabled === '1') {
      let cls: RateClass | null = null
      let limit = 0
      if (path === '/cms/search' || path.startsWith('/catalog/')) {
        cls = 'content'
        limit = Number(cfg.rl_content_per_min) || 60
      } else if (path === '/hls') {
        cls = 'hls'
        limit = Number(cfg.rl_hls_per_min) || 600
      } else if (path.startsWith('/room/') || isLibraryRoot || isLibraryItem) {
        cls = 'room'
        limit = Number(cfg.rl_room_per_min) || 120
      }
      if (cls) {
        const verdict = await rateLimit(ctx.env, ip, cls, limit)
        if (!verdict.allowed) return json({ error: '请求过于频繁，请稍后再试', code: 'rate_limited' }, { status: 429 })
      }
      if (Math.random() < 0.02) ctx.waitUntil(cleanupRateLimit(ctx.env))
    }

    if (cfg.maintenance === '1' && (path === '/cms/search' || path.startsWith('/catalog/') || path === '/hls')) {
      return json({ error: cfg.maintenance_message || '系统维护中，稍后再来', code: 'maintenance' }, { status: 503 })
    }

    if (path === '/cms/search') {
      const query = (url.searchParams.get('wd') ?? '').trim()
      if (!query) return json({ error: '请输入片名', code: 'invalid_query' }, { status: 400 })
      const maxLen = Number(cfg.cms_max_query_len) || 40
      if (query.length > maxLen) return json({ error: `搜索词不能超过 ${maxLen} 个字符`, code: 'invalid_query' }, { status: 400 })
      // 采集站慢时一次搜索要几秒：按「查询词 + 来源」缓存十分钟，重复打开同一部片秒开；
      // 详情页点「重新获取」带 fresh=1，跳过缓存重新查一遍并刷新缓存。
      const origin = ctx.request.headers.get('origin') ?? ''
      const cacheUrl = new URL(url)
      cacheUrl.searchParams.set('o', origin)
      cacheUrl.searchParams.delete('fresh')
      return await cachedJson(
        ctx,
        cacheUrl,
        () => searchCms(query, ctx.env, origin || undefined),
        600,
        { fresh: url.searchParams.get('fresh') === '1' },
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
      return await cachedJson(ctx, url, () =>
        trendingTmdb(ctx.env, url.searchParams.get('language'), page),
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
