import { reportRequestFailure } from './telemetry'
import type { CatalogDetail, CatalogSearchResponse, CatalogTrendingResponse } from './catalog'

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

/**
 * 浏览器端用：TMDB 图片改走站内代理。国内直连 image.tmdb.org 一张要 3.5 秒，
 * 还占着连接数；站内代理在边缘缓存一份，浏览器再缓存 7 天。其它地址原样返回。
 * size 可换成别的尺寸段（如 w1280），用于整屏大图。
 */
export function posterSrc(value: string | null | undefined, size?: string): string | undefined {
  if (!value) return undefined
  let path = tmdbImagePath(value)
  if (!path) return value
  if (size) path = path.replace(/^(\/t\/p\/)[^/]+/, `$1${size}`)
  return posterUrl(path)
}

/** 和 posterSrc 配套的 srcset：按尺寸逐个换。 */
export function posterSrcSet(value: string | null | undefined, sizes: string[] = ['w342', 'w500', 'w780']): string | undefined {
  if (!value) return undefined
  const match = tmdbImagePath(value)?.match(/^(\/t\/p\/)[^/]+(\/.+)$/)
  if (!match) return undefined
  return sizes.map(size => `${posterUrl(`${match[1]}${size}${match[2]}`)} ${Number(size.replace(/\D/g, '')) || 500}w`).join(', ')
}

async function requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  let timedOut = false
  const timeout = window.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, 12000)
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
    if (error instanceof CatalogApiError) {
      // 4xx/5xx 落一条：用户只看到"加载不出来"，日志里得能对上是哪个接口、什么状态码。
      reportRequestFailure(path.split('?')[0], error.status, path)
      throw error
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
      // 外部 signal 取消（用户改了搜索词）是正常操作，不能记成故障。
      if (timedOut) reportRequestFailure(`${path.split('?')[0]} 超时`, 0, path)
      throw new CatalogApiError('聚合 API 请求超时', 'timeout', 0)
    }
    reportRequestFailure(path.split('?')[0], 0, path)
    throw new CatalogApiError(error instanceof Error ? error.message : '网络请求失败', 'network', 0)
  } finally {
    window.clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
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

export async function getTrendingCatalog(
  options: { language?: string; page?: number; signal?: AbortSignal } = {},
): Promise<CatalogTrendingResponse> {
  const params = new URLSearchParams({
    language: options.language ?? 'zh-CN',
    page: String(options.page ?? 1),
  })
  return requestJson<CatalogTrendingResponse>(`/catalog/trending?${params}`, options.signal)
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
