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

// 采集站常把「预告 / 花絮 / 特辑 / 解说 / 片段」当成同名条目，名字还以正片开头，
// 于是排序时压过真片——用户点《沙丘3》结果播了预告片。这里显式识别并降权。
const TRAILER_WORDS = ['预告', '花絮', '特辑', '彩蛋', '解说', '片段', '抢先看', '幕后']

export function isCmsTrailerName(name: string): boolean {
  return TRAILER_WORDS.some(word => name.includes(word))
}

function asciiCodeToken(normalized: string): string {
  const tokens = normalized.match(/[a-z0-9]{6,}/g) ?? []
  return (
    tokens
      .filter(token => {
        if (/^(?:web|dl|webdl|hdtv|bluray|bdrip|remux|hdr|hdr10|hevc|avc|x264|x265|h264|h265|aac|ac3|dts|1080p|720p|2160p|4k)/.test(token)) return false
        const letters = token.match(/[a-z]/g)?.length ?? 0
        const digits = token.match(/\d/g)?.length ?? 0
        if (letters < 3 || digits < 2) return false
        return /^[a-z]{2,8}\d{2,8}$/.test(token) || /\d{4,}/.test(token)
      })
      .sort((a, b) => b.length - a.length)[0] ?? ''
  )
}

function editionTag(normalized: string): string {
  return normalized.match(/(?:part|season|episode|ep|s)\d{1,3}|第[0-9一二三四五六七八九十百]+(?:季|部|集)/)?.[0] ?? ''
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let index = 0
  while (index < limit && a[index] === b[index]) index++
  return index
}

/**
 * 候选和片名的契合度：3 完全同名、2 以片名开头、1 包含片名、0 完全无关。
 * 0 很重要：采集站在查不到时也会硬塞 12 条别的片（查「沙丘3」返回《花儿与少年第三季》），
 * 详情页拿它当默选项等于让用户一点就播错片，所以 0 分候选一律不自动选中。
 *
 * 超长片名在采集站常被简繁转换、裁掉前后缀；只要强资源编码相同且 Part/季集不冲突，
 * 仍算相关（1.x 分），并用公共前缀把带完整系列名的候选排到前面。
 */
export function cmsTitleMatch(filmName: string, title: string): number {
  const name = normalizeCmsName(filmName)
  const target = normalizeCmsName(title)
  if (!target) return 0
  if (name === target) return 3
  if (name.startsWith(target)) return 2
  if (name.includes(target)) return 1
  const code = asciiCodeToken(target)
  if (!code || !name.includes(code)) return 0
  const targetTag = editionTag(target)
  const nameTag = editionTag(name)
  if (targetTag && nameTag && targetTag !== nameTag) return 0
  return 1 + Math.min(0.4, commonPrefixLength(name, target) / 100)
}

/** 候选排序：完全同名 > 以片名开头 > 包含片名，其次看年份接近，最后保持接口顺序。预告片一律在同档内降权。 */
export function rankCmsFilms(films: CmsFilm[], title: string, year?: number): CmsFilm[] {
  return films
    .map((film, index) => {
      const strength = cmsTitleMatch(film.name, title)
      const releaseYear = Number(film.year) || 0
      const distance = year && releaseYear ? Math.abs(releaseYear - year) : 9999
      const trailer = isCmsTrailerName(film.name)
      return { film, strength, distance, index, trailer }
    })
    .sort(
      (a, b) =>
        // 先比片名契合度，只在同等契合时把预告片排到后面——不能因为「不是预告片」就让无关片顶上来。
        b.strength - a.strength ||
        Number(a.trailer) - Number(b.trailer) ||
        a.distance - b.distance ||
        a.index - b.index,
    )
    .map(item => item.film)
}
