import type { CatalogFilm } from './catalog'
import type { DoubanSubject, DoubanSuggestion } from './douban'

/**
 * 豆瓣资料与 TMDB 主档的合并规则。
 *
 * 原则：TMDB 负责「这是哪部片、能播什么」，豆瓣只负责补「中文评分、简介、短评」。
 * 两边 id 体系不同，所以不在结果层硬拼两套列表，而是：
 * 1. 搜索时按「片名 + 年份」把豆瓣建议认领到 TMDB 条目，认领过的从补充条里删掉；
 * 2. 详情页只保留 TMDB 一条主档，豆瓣资料异步补进来，失败就当没有。
 *
 * 这里不做任何网络请求，方便单独验证匹配规则。
 */

const TITLE_NOISE = /[\s\u3000\-:：·・,，.。!！?？'"“”‘’()（）[\]【】]/g

export function normalizeMediaTitle(value: string): string {
  return value.toLocaleLowerCase().replace(TITLE_NOISE, '')
}

function yearOf(value: string | number | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (!value) return null
  const match = String(value).match(/(?:19|20)\d{2}/)
  return match ? Number(match[0]) : null
}

function titleMatches(item: Pick<CatalogFilm, 'title' | 'originalTitle'>, title: string): boolean {
  const target = normalizeMediaTitle(title)
  if (!target) return false
  return (
    normalizeMediaTitle(item.title) === target ||
    Boolean(item.originalTitle && normalizeMediaTitle(item.originalTitle) === target)
  )
}

/**
 * 0–110 分，-1 表示不是同一部。
 * 片名必须命中；年份差 1 年以内才认，避免把翻拍/续集认成同一部。
 */
export function doubanSuggestionScore(
  item: Pick<CatalogFilm, 'title' | 'originalTitle' | 'year' | 'mediaType'>,
  suggestion: Pick<DoubanSuggestion, 'title' | 'year' | 'episode'>,
): number {
  if (!titleMatches(item, suggestion.title)) return -1
  const itemYear = yearOf(item.year)
  const suggestionYear = yearOf(suggestion.year)
  let score = 60
  if (itemYear && suggestionYear) {
    const diff = Math.abs(itemYear - suggestionYear)
    if (diff > 1) return -1
    score = diff === 0 ? 100 : 80
  }
  // 豆瓣建议里带集数的一般是剧集；这条只用来在同名同年里排先后，不单独作为否决条件。
  if (item.mediaType === 'tv' && suggestion.episode) score += 6
  if (item.mediaType === 'movie' && !suggestion.episode) score += 3
  return score
}

export function matchDoubanSuggestion(
  item: Pick<CatalogFilm, 'title' | 'originalTitle' | 'year' | 'mediaType'>,
  suggestions: DoubanSuggestion[],
): DoubanSuggestion | null {
  let best: DoubanSuggestion | null = null
  let bestScore = -1
  for (const suggestion of suggestions) {
    const score = doubanSuggestionScore(item, suggestion)
    if (score > bestScore) {
      best = suggestion
      bestScore = score
    }
  }
  return best
}

/** 把搜索里的豆瓣建议分成「已认领到 TMDB」和「TMDB 真没有」两组。 */
export function splitDoubanSuggestions(
  results: CatalogFilm[],
  suggestions: DoubanSuggestion[],
): { matches: Map<string, DoubanSuggestion>; extras: DoubanSuggestion[] } {
  const matches = new Map<string, DoubanSuggestion>()
  const used = new Set<string>()

  for (const item of results) {
    const pool = suggestions.filter(suggestion => !used.has(suggestion.id))
    const match = matchDoubanSuggestion(item, pool)
    if (!match) continue
    matches.set(item.id, match)
    used.add(match.id)
  }

  return {
    matches,
    extras: suggestions.filter(suggestion => !used.has(suggestion.id)),
  }
}

/** 豆瓣条目和 TMDB 条目是否同一部片；用于丢弃错误匹配，宁可没有也不贴错资料。 */
export function isSameDoubanWork(
  item: Pick<CatalogFilm, 'title' | 'originalTitle' | 'year'>,
  subject: Pick<DoubanSubject, 'title' | 'year'>,
): boolean {
  if (!titleMatches(item, subject.title)) return false
  const itemYear = yearOf(item.year)
  const subjectYear = yearOf(subject.year)
  if (itemYear && subjectYear && Math.abs(itemYear - subjectYear) > 1) return false
  return true
}

/* ------------------------------------------------------------------ *
 * 本地缓存
 *
 * 只放这台设备自己的匹配结果和豆瓣资料，不上传。豆瓣随时可能 403，
 * 命中缓存就不再打请求；负缓存 6 小时，避免每次打开详情都去撞墙。
 * ------------------------------------------------------------------ */

const LINK_KEY = 'only-us-douban-link-v1'
const SUBJECT_KEY = 'only-us-douban-subject-v1'
const LINK_TTL = 30 * 24 * 3600 * 1000
const SUBJECT_TTL = 7 * 24 * 3600 * 1000
const NEGATIVE_TTL = 6 * 3600 * 1000
const LINK_MAX = 160
const SUBJECT_MAX = 40

type Saved<T> = Record<string, { at: number; value: T }>

function readSaved<T>(key: string): Saved<T> {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Saved<T>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeSaved<T>(key: string, saved: Saved<T>, max: number): void {
  try {
    const now = Date.now()
    const alive = Object.entries(saved)
      .filter(([, entry]) => entry && typeof entry.at === 'number' && now - entry.at <= Math.max(LINK_TTL, SUBJECT_TTL))
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, max)
    window.localStorage.setItem(key, JSON.stringify(Object.fromEntries(alive)))
  } catch {
    // 隐私模式或配额满：缓存只是省请求，失败不影响主流程。
  }
}

export type DoubanLinkEntry = { at: number; id: string | null }

/** 返回 null 表示从未查过；id 为 null 表示查过但 TMDB 这部片在豆瓣没找到。 */
export function readDoubanLink(catalogId: string): DoubanLinkEntry | null {
  const entry = readSaved<{ id: string | null }>(LINK_KEY)[catalogId]
  if (!entry) return null
  const ttl = entry.value.id ? LINK_TTL : NEGATIVE_TTL
  if (Date.now() - entry.at > ttl) return null
  return { at: entry.at, id: entry.value.id }
}

export function writeDoubanLink(catalogId: string, id: string | null): void {
  const saved = readSaved<{ id: string | null }>(LINK_KEY)
  saved[catalogId] = { at: Date.now(), value: { id } }
  writeSaved(LINK_KEY, saved, LINK_MAX)
}

export function readDoubanSubject(id: string): DoubanSubject | null {
  const entry = readSaved<DoubanSubject>(SUBJECT_KEY)[id]
  if (!entry || Date.now() - entry.at > SUBJECT_TTL) return null
  return entry.value ?? null
}

export function writeDoubanSubject(subject: DoubanSubject): void {
  const saved = readSaved<DoubanSubject>(SUBJECT_KEY)
  saved[subject.id] = { at: Date.now(), value: subject }
  writeSaved(SUBJECT_KEY, saved, SUBJECT_MAX)
}