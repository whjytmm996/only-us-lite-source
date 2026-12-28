import type { CatalogEnv } from './tmdb'

/**
 * 首页采集条目 → TMDB 元数据补齐（P0-3 / P1-1）。
 *
 * 采集站只给「最新综艺/AI 漫剧」和低清竖图；首页要承担选片承诺，必须有可信类型、简介、
 * 评分来源、横版 backdrop 和可上 Hero 的高清海报。这里按「清洗片名 + 年份」匹配 TMDB，
 * 命中结果写 D1 缓存 30 天，未命中的条目留空（前端不会把它放进推荐位）。
 */

export type CmsEnrichment = {
  tmdbId: number
  tmdbMediaType: 'movie' | 'tv'
  poster: string
  backdrop?: string
  overview: string
  year?: number
  voteAverage?: number
  voteCount?: number
  genres: string[]
  runtime?: number
  title: string
  originalTitle?: string
  popularity?: number
}

type RawTmdbItem = {
  id?: number
  media_type?: string
  title?: string
  name?: string
  original_title?: string
  original_name?: string
  release_date?: string
  first_air_date?: string
  overview?: string
  poster_path?: string | null
  backdrop_path?: string | null
  genre_ids?: number[]
  genres?: Array<{ id?: number; name?: string }>
  vote_average?: number
  vote_count?: number
  popularity?: number
  runtime?: number | null
  episode_run_time?: number[]
}

const GENRE_NAMES: Record<number, string> = {
  28: '动作', 12: '冒险', 16: '动画', 35: '喜剧', 80: '犯罪', 99: '纪录片', 18: '剧情',
  10751: '家庭', 14: '奇幻', 36: '历史', 27: '恐怖', 10402: '音乐', 9648: '悬疑',
  10749: '爱情', 878: '科幻', 10770: '电视电影', 53: '惊悚', 10752: '战争', 37: '西部',
  10759: '动作冒险', 10762: '儿童', 10763: '新闻', 10764: '真人秀', 10765: '科幻奇幻',
  10766: '肥皂剧', 10767: '脱口秀', 10768: '战争政治',
}

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const SEARCH_TIMEOUT_MS = 5500
const DETAIL_TIMEOUT_MS = 4500
const MAX_ENRICH = 32
const MAX_DETAIL = 20
const CONCURRENCY = 8

function normTitle(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\-_:：·,，.。!！?？'"“”‘’()（）[\]【】_/|\\]+/g, '')
    .replace(/(?:电视剧|电影|大电影|动画|剧场版|国语|粤语|中字|中文字幕|正片|全集|完结|抢先版|高清|超清|蓝光|hd|tc|bd|ts|1080p|720p|2160p|4k)/gi, '')
    .replace(/(?:第[0-9一二三四五六七八九十百]+(?:季|部)|season[0-9]+|s[0-9]{1,2})$/i, '')
    .replace(/^(?:新|后宫)(?=.)/, '')
}

function yearOf(date?: string): number | undefined {
  const hit = (date ?? '').match(/\d{4}/)
  return hit ? Number(hit[0]) : undefined
}

function tmdbUrl(path: string | null | undefined, size: string): string | undefined {
  if (!path) return undefined
  return `https://image.tmdb.org/t/p/${size}${path.startsWith('/') ? path : `/${path}`}`
}

function genreNames(item: RawTmdbItem): string[] {
  const direct = (item.genres ?? []).map(genre => genre.name).filter((name): name is string => Boolean(name))
  if (direct.length > 0) return direct
  return (item.genre_ids ?? []).map(id => GENRE_NAMES[id]).filter(Boolean)
}

async function tmdbGet<T>(env: CatalogEnv & { ROOM_DB?: unknown }, path: string, params: URLSearchParams): Promise<T | null> {
  const apiKey = env.TMDB_API_KEY
  const bearer = env.TMDB_BEARER_TOKEN
  if (!apiKey && !bearer) return null
  if (apiKey && !bearer) params.set('api_key', apiKey)
  const base = (env.TMDB_API_BASE || 'https://api.themoviedb.org/3').replace(/\/$/, '')
  const headers: Record<string, string> = { accept: 'application/json' }
  if (bearer) headers.authorization = `Bearer ${bearer}`
  try {
    const response = await fetch(`${base}${path}?${params}`, {
      headers,
      signal: AbortSignal.timeout(path.startsWith('/search/') ? SEARCH_TIMEOUT_MS : DETAIL_TIMEOUT_MS),
    })
    if (!response.ok) return null
    return (await response.json()) as T
  } catch {
    return null
  }
}

type CacheDb = {
  prepare: (sql: string) => {
    all?: <T>() => Promise<{ results?: T[] }>
    bind?: (...args: unknown[]) => { run: () => Promise<unknown> }
  }
  batch?: (statements: unknown[]) => Promise<unknown>
}

export function tmdbCacheKey(name: string, year: string): string {
  return `v2:${normTitle(name)}|${year}`
}

async function readCache(env: CatalogEnv & { ROOM_DB?: unknown }): Promise<Map<string, CmsEnrichment | null>> {
  const map = new Map<string, CmsEnrichment | null>()
  const db = env.ROOM_DB as CacheDb | undefined
  if (!db) return map
  try {
    const stmt = db.prepare('SELECT cache_key, data FROM cms_tmdb_cache WHERE expires_at > ?') as unknown as {
      bind: (now: number) => { all: <T>() => Promise<{ results?: T[] }> }
    }
    const { results } = await stmt.bind(Date.now()).all<{ cache_key: string; data: string }>()
    for (const row of results ?? []) {
      try {
        map.set(row.cache_key, JSON.parse(row.data) as CmsEnrichment)
      } catch {
        /* 损坏缓存忽略 */
      }
    }
  } catch {
    /* 表不存在或 D1 临时失败：走实时匹配 */
  }
  return map
}

async function ensureCacheTable(env: CatalogEnv & { ROOM_DB?: unknown }): Promise<void> {
  const db = env.ROOM_DB as { prepare?: (sql: string) => { run?: () => Promise<unknown> } } | undefined
  try {
    await db?.prepare?.('CREATE TABLE IF NOT EXISTS cms_tmdb_cache (cache_key TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL)')?.run?.()
  } catch {
    /* ignore */
  }
}

async function writeCache(env: CatalogEnv & { ROOM_DB?: unknown }, rows: Array<{ key: string; value: CmsEnrichment | null }>): Promise<void> {
  const db = env.ROOM_DB as { prepare?: (sql: string) => { bind?: (...args: unknown[]) => unknown } } | undefined
  if (!db?.prepare || rows.length === 0) return
  try {
    const expires = Date.now() + CACHE_TTL_MS
    for (const row of rows.slice(0, 80)) {
      const bound = db.prepare('INSERT INTO cms_tmdb_cache (cache_key, data, expires_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at')?.bind?.(row.key, JSON.stringify(row.value), expires) as { run?: () => Promise<unknown> } | undefined
      await bound?.run?.()
    }
  } catch {
    /* 写缓存失败不影响本次返回 */
  }
}

type MatchInput = { name: string; year: string; episodeCount: number }

function pickMatch(items: RawTmdbItem[], input: MatchInput): { item: RawTmdbItem; mediaType: 'movie' | 'tv'; score: number } | null {
  const base = normTitle(input.name)
  if (!base || base.length < 1) return null
  const cmsYear = Number(input.year) || undefined
  let best: { item: RawTmdbItem; mediaType: 'movie' | 'tv'; score: number } | null = null
  for (const item of items) {
    const mediaType = item.media_type === 'tv' ? 'tv' : item.media_type === 'movie' ? 'movie' : null
    if (!mediaType || !item.id) continue
    const title = normTitle(item.title || item.name || '')
    const original = normTitle(item.original_title || item.original_name || '')
    if (!title) continue
    const exact = title === base || original === base
    const contains = title.includes(base) || base.includes(title)
    if (!exact && !contains) continue
    const candYear = yearOf(item.release_date || item.first_air_date)
    const yearDiff = cmsYear && candYear ? Math.abs(cmsYear - candYear) : -1
    // 剧集可能跨年更新（采集站标最新年份，TMDB 标首播年份），允许更宽的年份差。
    const maxDiff = mediaType === 'tv' ? 8 : 2
    if (yearDiff >= 0 && yearDiff > maxDiff) continue
    const typeMatch = input.episodeCount > 1 ? mediaType === 'tv' : mediaType === 'movie'
    let score = exact ? 100 : 45
    if (yearDiff === 0) score += 40
    else if (yearDiff > 0) score += Math.max(0, 20 - yearDiff * 6)
    if (typeMatch) score += 25
    score += Math.min(15, Math.log10(Math.max(1, item.popularity ?? 1)) * 5)
    if (!best || score > best.score) best = { item, mediaType, score }
  }
  return best
}

function toEnrichment(item: RawTmdbItem, mediaType: 'movie' | 'tv'): CmsEnrichment | null {
  const poster = tmdbUrl(item.poster_path, 'w500')
  if (!item.id || !poster) return null
  const voteCount = Number(item.vote_count) || 0
  const voteAverage = Number(item.vote_average) || 0
  const reliableVote = voteCount >= 50 && voteAverage > 0 && !(voteAverage >= 9.5 && voteCount < 300)
  return {
    tmdbId: item.id,
    tmdbMediaType: mediaType,
    poster,
    backdrop: tmdbUrl(item.backdrop_path, 'w1280'),
    overview: (item.overview || '').trim(),
    year: yearOf(item.release_date || item.first_air_date),
    ...(reliableVote ? { voteAverage: Math.round(voteAverage * 10) / 10, voteCount } : {}),
    genres: genreNames(item),
    ...(item.runtime ? { runtime: item.runtime } : item.episode_run_time?.[0] ? { runtime: item.episode_run_time[0] } : {}),
    title: item.title || item.name || '',
    originalTitle: item.original_title || item.original_name || undefined,
    popularity: item.popularity,
  }
}

async function withLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      out[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return out
}

/**
 * 输入首页候选（已按采集站排序），返回 name+year 对应的 TMDB 匹配；未匹配返回 undefined。
 * 命中缓存直接复用；未命中的写回缓存（未命中缓存为 null 也写，避免每次请求重试冷门片）。
 */
export async function enrichCmsFilms(
  env: CatalogEnv & { ROOM_DB?: unknown },
  films: MatchInput[],
): Promise<Map<string, CmsEnrichment>> {
  const result = new Map<string, CmsEnrichment>()
  if (!env.TMDB_API_KEY && !env.TMDB_BEARER_TOKEN) return result
  const cache = await readCache(env)
  const pending: MatchInput[] = []
  const seen = new Set<string>()
  const cacheWrites: Array<{ key: string; value: CmsEnrichment | null }> = []
  const cacheMisses = new Map<string, { key: string; value: CmsEnrichment | null }>()
  for (const film of films.slice(0, MAX_ENRICH)) {
    const key = tmdbCacheKey(film.name, film.year)
    if (seen.has(key)) continue
    seen.add(key)
    if (cache.has(key)) {
      const hit = cache.get(key)
      if (hit) result.set(key, hit)
      continue
    }
    pending.push(film)
  }
  if (pending.length === 0) return result
  await ensureCacheTable(env)

  const searched = await withLimit(pending, CONCURRENCY, async film => {
    const key = tmdbCacheKey(film.name, film.year)
    const params = new URLSearchParams({ query: film.name, language: 'zh-CN', include_adult: 'false', page: '1' })
    const data = await tmdbGet<{ results?: RawTmdbItem[] }>(env, '/search/multi', params)
    const picked = pickMatch(data?.results ?? [], film)
    if (!picked) return { key, film, match: null as null | { item: RawTmdbItem; mediaType: 'movie' | 'tv'; score: number } }
    return { key, film, match: picked }
  })

  // 对命中的条目补详情（时长、真实体量、类型名）；限制前 24 条，控制上游并发。
  const matched = searched.filter(entry => entry.match).slice(0, MAX_DETAIL)
  const detailed = await withLimit(matched, CONCURRENCY, async entry => {
    const match = entry.match!
    const params = new URLSearchParams({ language: 'zh-CN' })
    const detail = await tmdbGet<RawTmdbItem>(env, `/${match.mediaType}/${match.item.id}`, params)
    return { key: entry.key, item: detail ? { ...match.item, ...detail, media_type: match.mediaType } : match.item, mediaType: match.mediaType }
  })
  const detailByKey = new Map(detailed.map(entry => [entry.key, entry]))

  for (const entry of searched) {
    if (!entry.match) {
      const row = { key: entry.key, value: null }
      cacheWrites.push(row)
      cacheMisses.set(entry.key, row)
      continue
    }
    const detail = detailByKey.get(entry.key)
    const enrichment = toEnrichment(detail?.item ?? entry.match.item, entry.match.mediaType)
    if (enrichment) result.set(entry.key, enrichment)
    cacheWrites.push({ key: entry.key, value: enrichment })
  }
  await writeCache(env, cacheWrites)
  return result
}
