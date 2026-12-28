/**
 * 豆瓣补充源的前端客户端。
 *
 * 定位：TMDB 之外的第二来源，只做「搜得到 + 有评分/热评 + 能拿去片源里找片」。
 * 豆瓣接口随时可能不可用，所以这里所有方法都不抛错，失败一律给空。
 */

const API_BASE = (import.meta.env.VITE_CATALOG_API_BASE as string | undefined)?.replace(/\/$/, '') ?? '/api'

export type DoubanSuggestion = {
  id: string
  title: string
  year?: string
  poster?: string
  episode?: string
}

export type DoubanReview = {
  author: string
  rating?: number
  comment: string
  time?: string
}

export type DoubanSubject = {
  id: string
  title: string
  year?: string
  intro?: string
  rating?: number
  ratingCount?: number
  poster?: string
  genres?: string[]
  durations?: string[]
  release?: string
  url: string
  reviews: DoubanReview[]
}

async function getJson<T>(path: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<T | null> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return null
    return (await response.json()) as T
  } catch {
    return null
  } finally {
    window.clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export async function suggestDouban(query: string, signal?: AbortSignal): Promise<DoubanSuggestion[]> {
  const q = query.trim()
  if (!q) return []
  const data = await getJson<{ items?: DoubanSuggestion[] }>(
    `/douban/suggest?q=${encodeURIComponent(q)}`,
    signal,
    6000,
  )
  return Array.isArray(data?.items) ? data.items.filter(item => item && item.id && item.title) : []
}

export async function getDoubanSubject(
  id: string,
  options: { reviews?: number; signal?: AbortSignal } = {},
): Promise<DoubanSubject | null> {
  const reviews = Math.min(10, Math.max(0, options.reviews ?? 3))
  return await getJson<DoubanSubject>(
    `/douban/subject/${encodeURIComponent(id)}?reviews=${reviews}`,
    options.signal,
    10000,
  )
}
