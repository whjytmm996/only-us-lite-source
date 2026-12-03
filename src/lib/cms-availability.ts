/**
 * 目录页在线片源预检：卡片可见时后台查一次聚合接口，
 * 结果与详情页 CmsSources 共用缓存——点进去不再等接口。
 *
 * 约束：并发最多 2，同名条目去重；服务端 /api/cms/search 自带 120s 边缘缓存，
 * 这里再加一层内存缓存（可用 10 分钟 / 失败 60 秒），滚动来回不重复打接口。
 */
import { searchCms, type CmsFilm, type CmsSearchResponse } from './cms'

export function cmsCacheKey(title: string, year?: number): string {
  return `${title}|${year ?? ''}`
}

const SEARCH_CACHE_LIMIT = 40
const searchCache = new Map<string, CmsSearchResponse>()

export function getCachedCmsSearch(key: string): CmsSearchResponse | null {
  return searchCache.get(key) ?? null
}

export function setCachedCmsSearch(key: string, value: CmsSearchResponse): void {
  if (searchCache.size >= SEARCH_CACHE_LIMIT && !searchCache.has(key)) {
    searchCache.delete(searchCache.keys().next().value as string)
  }
  searchCache.set(key, value)
}

export function deleteCachedCmsSearch(key: string): void {
  searchCache.delete(key)
  availabilityCache.delete(key)
}

export function normalizeCmsName(value: string): string {
  return value.toLowerCase().replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）[\]【】_/|]+/g, '')
}

/** 候选排序：完全同名 > 以片名开头 > 包含片名，其次看年份接近，最后保持接口顺序。 */
export function rankCmsFilms(films: CmsFilm[], title: string, year?: number): CmsFilm[] {
  const target = normalizeCmsName(title)
  return films
    .map((film, index) => {
      const name = normalizeCmsName(film.name)
      const strength = name === target ? 3 : name.startsWith(target) ? 2 : name.includes(target) ? 1 : 0
      const releaseYear = Number(film.year) || 0
      const distance = year && releaseYear ? Math.abs(releaseYear - year) : 9999
      return { film, strength, distance, index }
    })
    .sort((a, b) => b.strength - a.strength || a.distance - b.distance || a.index - b.index)
    .map(item => item.film)
}

export type CmsAvailability =
  | { status: 'ok'; lines: number; episodes: number }
  | { status: 'none' }
  | { status: 'unreachable' }

type AvailabilityEntry = { value: CmsAvailability; at: number }

const OK_TTL_MS = 10 * 60 * 1000
const FAIL_TTL_MS = 60 * 1000
const availabilityCache = new Map<string, AvailabilityEntry>()
const inflight = new Map<string, Promise<CmsAvailability>>()

export function peekCmsAvailability(title: string, year?: number): CmsAvailability | null {
  const entry = availabilityCache.get(cmsCacheKey(title, year))
  if (!entry) return null
  const ttl = entry.value.status === 'unreachable' ? FAIL_TTL_MS : OK_TTL_MS
  if (Date.now() - entry.at > ttl) {
    availabilityCache.delete(cmsCacheKey(title, year))
    return null
  }
  return entry.value
}

const MAX_CONCURRENT = 2
let active = 0
const waiters: Array<() => void> = []

function schedule<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      active += 1
      task()
        .then(resolve, reject)
        .finally(() => {
          active -= 1
          waiters.shift()?.()
        })
    }
    if (active < MAX_CONCURRENT) run()
    else waiters.push(run)
  })
}

/** 查一个片名有没有在线片源；结果同时写入详情页共用的搜索缓存。 */
export function probeCmsAvailability(title: string, year?: number): Promise<CmsAvailability> {
  const key = cmsCacheKey(title, year)
  const cached = peekCmsAvailability(title, year)
  if (cached) return Promise.resolve(cached)
  const running = inflight.get(key)
  if (running) return running

  const task = schedule(async () => {
    try {
      const result = getCachedCmsSearch(key) ?? (await searchCms(title))
      setCachedCmsSearch(key, result)
      const ranked = rankCmsFilms(result.films, title, year)
      const best = ranked[0]
      const value: CmsAvailability = best
        ? { status: 'ok', lines: best.lines.length, episodes: best.lines[0]?.episodes.length ?? 0 }
        : result.sources.length > 0 && result.sources.every(item => !item.ok)
          ? { status: 'unreachable' }
          : { status: 'none' }
      availabilityCache.set(key, { value, at: Date.now() })
      return value
    } catch {
      const value: CmsAvailability = { status: 'unreachable' }
      availabilityCache.set(key, { value, at: Date.now() })
      return value
    } finally {
      inflight.delete(key)
    }
  })
  inflight.set(key, task)
  return task
}
