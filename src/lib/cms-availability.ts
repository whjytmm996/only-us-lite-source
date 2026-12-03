/**
 * 在线片源搜索结果的内存缓存（详情页 CmsSources 用）。
 *
 * 首页卡片不再后台预检片源：每次预检都是一次完整的采集站聚合搜索，
 * 一页 6 张卡就是 6 次 5–8 秒的请求。点开详情时再查，查过的片名在这里命中。
 */
import type { CmsFilm, CmsSearchResponse } from './cms'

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
