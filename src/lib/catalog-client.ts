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

async function requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), 12000)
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
      throw new CatalogApiError('聚合 API 请求超时', 'timeout', 0)
    }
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
