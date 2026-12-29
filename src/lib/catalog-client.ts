import { reportRequestFailure } from './telemetry'
import type { CatalogDetail, CatalogFilm, CatalogSearchResponse, CatalogTrendingResponse } from './catalog'

export type CatalogErrorCode =
  | 'provider_not_configured'
  | 'upstream_error'
  | 'invalid_response'
  | 'network'
  | 'timeout'

export class CatalogApiError extends Error {
  code: CatalogErrorCode
  status: number

  constructor(message: string, code: CatalogErrorCode, status: number) {
    super(message)
    this.name = 'CatalogApiError'
    this.code = code
    this.status = status
  }
}

const API_BASE = (import.meta.env.VITE_CATALOG_API_BASE as string | undefined)?.replace(/\/$/, '') ?? '/api'

/** 取出 TMDB 图片的路径（含尺寸段）；不是 TMDB 图片返回 null。 */
function tmdbImagePath(value: string): string | null {
  const match = value.match(/^(?:https:\/\/image\.tmdb\.org)?(\/t\/p\/[^/]+\/[^?#]+)$/)
  return match ? match[1] : null
}

function posterUrl(path: string): string {
  return `${API_BASE}/poster?u=${encodeURIComponent(path)}`
}

/** 豆瓣图床带本站 Referer 会被 403，统一包成站内代理的特殊路径。 */
function doubanImagePath(value: string): string | null {
  const match = value.match(/^https?:\/\/(img\d+\.doubanio\.com)\/(view\/photo\/[a-z0-9_]+\/public\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp))(?:[?#].*)?$/i)
  return match ? `douban:${match[1]}/${match[2]}` : null
}

/**
 * 浏览器端用：TMDB 图片改走站内代理。国内直连 image.tmdb.org 一张要 3.5 秒，
 * 还占着连接数；站内代理在边缘缓存一份，浏览器再缓存 7 天。
 * 外部片源（CMS）图床带本站 Referer 常被 403/503，也统一走站内代理，服务端无 Referer 取图并缓存。
 * 相对路径 / data: 等其它地址原样返回。
 * size 可换成别的尺寸段（如 w1280），用于整屏大图。
 */
export function posterSrc(value: string | null | undefined, size?: string): string | undefined {
  if (!value) return undefined
  const doubanPath = doubanImagePath(value)
  if (doubanPath) return posterUrl(doubanPath)
  let path = tmdbImagePath(value)
  if (path) {
    if (size) path = path.replace(/^(\/t\/p\/)[^/]+/, `$1${size}`)
    return posterUrl(path)
  }
  if (/^https?:\/\//i.test(value)) return posterUrl(`cms:${value}`)
  return value
}

/** 和 posterSrc 配套的 srcset：按尺寸逐个换。 */
export function posterSrcSet(value: string | null | undefined, sizes: string[] = ['w342', 'w500', 'w780']): string | undefined {
  if (!value) return undefined
  const match = tmdbImagePath(value)?.match(/^(\/t\/p\/)[^/]+(\/.+)$/)
  if (!match) return undefined
  return sizes.map(size => `${posterUrl(`${match[1]}${size}${match[2]}`)} ${Number(size.replace(/\D/g, '')) || 500}w`).join(', ')
}

const REQUEST_TIMEOUT = 7000
/** 搜索/目录都是幂等 GET：弱网下第一次超时很常见，自动再打一次比直接报错体面。 */
const AUTO_RETRY = 1

async function requestOnce<T>(path: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<T> {
  const controller = new AbortController()
  let timedOut = false
  const timeout = window.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })

  try {
    const response = await fetch(`${API_BASE}${path}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    })
    const text = await response.text()
    let body: unknown = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      throw new CatalogApiError('聚合 API 返回了非 JSON 内容', 'invalid_response', response.status)
    }

    if (!response.ok) {
      const errorBody = body as { error?: string; code?: CatalogErrorCode } | null
      throw new CatalogApiError(
        errorBody?.error || `聚合 API 请求失败（HTTP ${response.status}）`,
        errorBody?.code || 'upstream_error',
        response.status,
      )
    }

    return body as T
  } catch (error) {
    if (error instanceof CatalogApiError) throw error
    if (error instanceof DOMException && error.name === 'AbortError') {
      // 外部 signal 取消（用户改了搜索词）是正常操作，不能记成故障，也不重试。
      if (timedOut) throw new CatalogApiError('聚合 API 请求超时', 'timeout', 0)
      throw new CatalogApiError('请求已取消', 'network', 0)
    }
    throw new CatalogApiError(error instanceof Error ? error.message : '网络请求失败', 'network', 0)
  } finally {
    window.clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

async function requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  let lastError: CatalogApiError | null = null
  for (let attempt = 0; attempt <= AUTO_RETRY; attempt += 1) {
    if (signal?.aborted) throw new CatalogApiError('请求已取消', 'network', 0)
    try {
      return await requestOnce<T>(path, signal, REQUEST_TIMEOUT)
    } catch (error) {
      // 用户主动换词/关页面：不重试、不记日志。
      if (signal?.aborted) throw error
      if (!(error instanceof CatalogApiError)) throw error
      lastError = error
      // 客户端错误（4xx）重试也一样，直接抛。
      if (error.status >= 400 && error.status < 500) break
      if (attempt < AUTO_RETRY) await new Promise(resolve => window.setTimeout(resolve, 350))
    }
  }

  const failure = lastError ?? new CatalogApiError('网络请求失败', 'network', 0)
  // 只在最终失败时落一条：重试过程不刷日志。
  reportRequestFailure(
    failure.code === 'timeout' ? `${path.split('?')[0]} 超时` : path.split('?')[0],
    failure.status,
    path,
  )
  throw failure
}

export async function searchCatalog(
  query: string,
  options: { language?: string; page?: number; signal?: AbortSignal } = {},
): Promise<CatalogSearchResponse> {
  const normalized = query.trim()
  if (!normalized) throw new CatalogApiError('请输入片名', 'invalid_response', 400)
  const params = new URLSearchParams({
    q: normalized,
    language: options.language ?? 'zh-CN',
    page: String(options.page ?? 1),
  })
  return requestJson<CatalogSearchResponse>(`/catalog/search?${params}`, options.signal)
}

/**
 * 搜索框远程联想：只查第一页，2.5 秒超时，不自动重试、不记故障。
 * 返回 null 表示这次联想失败或被取消（调用方静默回退到本地建议），[] 表示服务正常但没有结果。
 */
export async function suggestCatalog(
  query: string,
  options: { language?: string; signal?: AbortSignal } = {},
): Promise<CatalogFilm[] | null> {
  const normalized = query.trim()
  if (!normalized) return []
  if (options.signal?.aborted) return null
  const params = new URLSearchParams({
    q: normalized,
    language: options.language ?? 'zh-CN',
    page: '1',
  })
  try {
    const response = await requestOnce<CatalogSearchResponse>(
      `/catalog/search?${params}`,
      options.signal,
      2500,
    )
    return Array.isArray(response.results) ? response.results : []
  } catch {
    return null
  }
}

export async function getTrendingCatalog(
  options: { language?: string; page?: number; signal?: AbortSignal } = {},
): Promise<CatalogTrendingResponse> {
  const params = new URLSearchParams({
    language: options.language ?? 'zh-CN',
    page: String(options.page ?? 1),
  })
  return requestJson<CatalogTrendingResponse>(`/catalog/trending?${params}`, options.signal)
}

export async function getTopRatedCatalog(
  options: { language?: string; page?: number; signal?: AbortSignal } = {},
): Promise<CatalogTrendingResponse> {
  const params = new URLSearchParams({
    language: options.language ?? 'zh-CN',
    page: String(options.page ?? 1),
  })
  return requestJson<CatalogTrendingResponse>(`/catalog/top-rated?${params}`, options.signal)
}

export async function getDiscoverCatalog(
  genre: string,
  options: { language?: string; page?: number; signal?: AbortSignal } = {},
): Promise<CatalogTrendingResponse> {
  const params = new URLSearchParams({
    genre: genre.trim(),
    language: options.language ?? 'zh-CN',
    page: String(options.page ?? 1),
  })
  return requestJson<CatalogTrendingResponse>(`/catalog/discover?${params}`, options.signal)
}

export async function getCatalogDetail(
  tmdbId: number,
  mediaType: 'movie' | 'tv',
  options: { language?: string; signal?: AbortSignal } = {},
): Promise<CatalogDetail> {
  const params = new URLSearchParams({
    language: options.language ?? 'zh-CN',
    mediaType,
  })
  return requestJson<CatalogDetail>(`/catalog/film/${tmdbId}?${params}`, options.signal)
}

/* ------------------------------------------------------------------ *
 * 搜索本地缓存（SWR）
 *
 * 弱网下 TMDB 一次要 2 秒，超时一次就是 14 秒（7s × 重试 1 次）。
 * 同一个片名在 24 小时内再搜，先拿上次结果立刻铺屏，网络回来再刷新。
 * 只存搜索响应，条目数量有限；隐私模式下 localStorage 不可用时全部跳过。
 * ------------------------------------------------------------------ */

const SEARCH_CACHE_KEY = 'only-us-search-cache'
const SEARCH_CACHE_TTL = 24 * 3600 * 1000
const SEARCH_CACHE_MAX = 30

type SearchCacheEntry = { at: number; response: CatalogSearchResponse }

function searchCacheId(query: string): string {
  return query.trim().toLowerCase().slice(0, 80)
}

function readSearchCache(): Record<string, SearchCacheEntry> {
  try {
    const raw = window.localStorage.getItem(SEARCH_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, SearchCacheEntry>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function readCachedSearch(query: string): CatalogSearchResponse | null {
  const id = searchCacheId(query)
  if (!id) return null
  const entry = readSearchCache()[id]
  if (!entry || !entry.response || Date.now() - entry.at > SEARCH_CACHE_TTL) return null
  return entry.response.results?.length ? entry.response : null
}

export function writeCachedSearch(query: string, response: CatalogSearchResponse): void {
  const id = searchCacheId(query)
  if (!id || !response.results?.length) return
  try {
    const now = Date.now()
    const cache = readSearchCache()
    cache[id] = { at: now, response }
    const alive = Object.entries(cache)
      .filter(([, entry]) => entry && now - entry.at <= SEARCH_CACHE_TTL)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, SEARCH_CACHE_MAX)
    window.localStorage.setItem(SEARCH_CACHE_KEY, JSON.stringify(Object.fromEntries(alive)))
  } catch {
    // 配额满/隐私模式：缓存是锦上添花，失败不影响搜索。
  }
}

/* ------------------------------------------------------------------ *
 * 首页目录缓存（SWR）
 *
 * 首屏原来每次都等 /api/catalog/trending 回来才铺海报，手机弱网实测
 * 2.8 秒才出第一张卡。热门榜 30 分钟内不会有肉眼可见的变化，先用上次
 * 的结果立刻铺屏，再在后台刷新；分类目录同理，按类型各存一份。
 * ------------------------------------------------------------------ */

const CATALOG_CACHE_KEY = 'only-us-catalog-cache-v1'
const TRENDING_CACHE_TTL = 30 * 60 * 1000
const TOP_RATED_CACHE_TTL = 6 * 3600 * 1000
const DISCOVER_CACHE_TTL = 6 * 3600 * 1000
const DISCOVER_CACHE_MAX = 8

type CatalogCacheEntry = { at: number; response: CatalogTrendingResponse }
type CatalogCache = {
  trending?: CatalogCacheEntry
  topRated?: CatalogCacheEntry
  genres?: Record<string, CatalogCacheEntry>
}

function readCatalogCache(): CatalogCache {
  try {
    const raw = window.localStorage.getItem(CATALOG_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as CatalogCache
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function freshCatalogEntry(entry: CatalogCacheEntry | undefined, ttl: number): CatalogCacheEntry | null {
  if (!entry || !entry.response?.results?.length) return null
  if (Date.now() - Number(entry.at) > ttl) return null
  return entry
}

export function readCachedTrending(): CatalogTrendingResponse | null {
  return freshCatalogEntry(readCatalogCache().trending, TRENDING_CACHE_TTL)?.response ?? null
}

export function writeCachedTrending(response: CatalogTrendingResponse): void {
  if (!response.results?.length) return
  try {
    const cache = readCatalogCache()
    cache.trending = { at: Date.now(), response }
    window.localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // 配额满/隐私模式：失败就退回网络请求。
  }
}

export function readCachedTopRated(): CatalogTrendingResponse | null {
  return freshCatalogEntry(readCatalogCache().topRated, TOP_RATED_CACHE_TTL)?.response ?? null
}

export function writeCachedTopRated(response: CatalogTrendingResponse): void {
  if (!response.results?.length) return
  try {
    const cache = readCatalogCache()
    cache.topRated = { at: Date.now(), response }
    window.localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // 配额满/隐私模式：失败就退回网络请求。
  }
}

function discoverCacheId(genre: string): string {
  return genre.trim().toLowerCase().slice(0, 24)
}

export function readCachedDiscover(genre: string): CatalogTrendingResponse | null {
  const id = discoverCacheId(genre)
  if (!id) return null
  return freshCatalogEntry(readCatalogCache().genres?.[id], DISCOVER_CACHE_TTL)?.response ?? null
}

export function writeCachedDiscover(genre: string, response: CatalogTrendingResponse): void {
  const id = discoverCacheId(genre)
  if (!id || !response.results?.length) return
  try {
    const cache = readCatalogCache()
    const now = Date.now()
    const genres = cache.genres ?? {}
    genres[id] = { at: now, response }
    cache.genres = Object.fromEntries(
      Object.entries(genres)
        .filter(([, entry]) => entry && now - entry.at <= DISCOVER_CACHE_TTL)
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, DISCOVER_CACHE_MAX),
    )
    window.localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // 同上：缓存失败不影响目录加载。
  }
}
