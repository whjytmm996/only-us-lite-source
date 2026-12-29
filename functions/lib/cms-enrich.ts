import type { CatalogEnv } from './tmdb'
import { getDoubanSubject, suggestDoubanStrict } from './douban'

/**
 * 首页采集条目 → TMDB / 豆瓣身份识别。
 *
 * 采集站最新列表里混着足球录像、AI 漫剧、成人传媒和少量真正的影视剧；首页推荐位只认
 * TMDB / 豆瓣有档案的剧集。这里按「清洗片名 + 年份」先查 TMDB，未命中再查豆瓣，命中结果
 * 写 D1 `cms_tmdb_cache` 缓存（正结果 30 天，确认未收录 3 天），未命中的条目由前端放进下方
 * 的独立模板，不再冒充高分片。
 *
 * 注意：调用方必须控制单次请求的外网 fetch 数量（Workers 免费版单次 50 个子请求上限），
 * 本模块单次 classifyCmsFilms 最多 26 次 TMDB 搜索 + 6 次豆瓣建议 + 6 次豆瓣条目 = 38 次。
 */

export type CmsEnrichment = {
  source: 'tmdb' | 'douban'
  tmdbId?: number
  tmdbMediaType?: 'movie' | 'tv'
  doubanId?: string
  poster?: string
  backdrop?: string
  overview: string
  year?: number
  voteAverage?: number
  voteCount?: number
  genres: string[]
  runtime?: number
  title: string
  originalTitle?: string
  region?: string
  popularity?: number
}

export type CmsClassifyInput = {
  key: string
  name: string
  year: string
  episodeCount: number
  type?: string
  lineCount?: number
  siteCount?: number
}

/** 已核对评分池条目：来自 TMDB / 豆瓣真实评分，持久化在 cms_rating_pool，供首页高分推荐保底。 */
export type RatedPoolEntry = {
  key: string
  name: string
  sourceName: string
  year: string
  type?: string
  episodeCount: number
  lineCount: number
  siteCount: number
  enrichment: CmsEnrichment
  updatedAt: number
}

export type CmsClassifyResult = {
  matches: Record<string, CmsEnrichment>
  /** 本轮因预算或上游异常还没结论的条目 key；调用方应再发一轮，不要当成未收录。 */
  pending: string[]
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
  original_language?: string
}

const GENRE_NAMES: Record<number, string> = {
  28: '动作', 12: '冒险', 16: '动画', 35: '喜剧', 80: '犯罪', 99: '纪录片', 18: '剧情',
  10751: '家庭', 14: '奇幻', 36: '历史', 27: '恐怖', 10402: '音乐', 9648: '悬疑',
  10749: '爱情', 878: '科幻', 10770: '电视电影', 53: '惊悚', 10752: '战争', 37: '西部',
  10759: '动作冒险', 10762: '儿童', 10763: '新闻', 10764: '真人秀', 10765: '科幻奇幻',
  10766: '肥皂剧', 10767: '脱口秀', 10768: '战争政治',
}

const REGION_BY_LANGUAGE: Record<string, string> = {
  zh: '中国',
  ja: '日本',
  ko: '韩国',
  en: '欧美',
  th: '泰国',
  fr: '法国',
  es: '西班牙',
  de: '德国',
  it: '意大利',
  hi: '印度',
  ru: '俄罗斯',
  pt: '巴西',
}

const CACHE_KEY_PREFIX = 'v3:'
const CACHE_POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const CACHE_MISS_TTL_MS = 3 * 24 * 60 * 60 * 1000
const RATING_POOL_TTL_MS = 180 * 24 * 60 * 60 * 1000
const RATING_POOL_BACKFILL_LIMIT = 80
const SEARCH_TIMEOUT_MS = 5000
// 单次请求预算：候选最多 32 部，24 次 TMDB 搜索 + 至多 8 次豆瓣建议 + 8 次豆瓣条目 = 40 次，一轮可结算完且低于 Workers 50 次上限。
const TMDB_BATCH_LIMIT = 24
const DOUBAN_BATCH_LIMIT = 16
const DOUBAN_SUBJECT_LIMIT = 8
const CONCURRENCY = 8
const MAX_INPUTS = 32

type CacheRecord = {
  tmdbChecked?: boolean
  tmdb?: CmsEnrichment | null
  doubanChecked?: boolean
  douban?: CmsEnrichment | null
}

type CacheDb = {
  prepare: (sql: string) => {
    all?: <T>() => Promise<{ results?: T[] }>
    run?: () => Promise<unknown>
    bind?: (...args: unknown[]) => { run: () => Promise<unknown> }
  }
}

function normTitle(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\-_:：·,，.。!！?？'"“”‘’()（）[\]【】_/|\\]+/g, '')
    .replace(/(?:电视剧|电影|大电影|动画|剧场版|国语|粤语|中字|中文字幕|正片|全集|完结|抢先版|高清|超清|蓝光|hd|tc|bd|ts|1080p|720p|2160p|4k)/gi, '')
    .replace(/(?:第[0-9一二三四五六七八九十百]+(?:季|部)|season[0-9]+|s[0-9]{1,2})$/i, '')
    .replace(/^(?:新|后宫)(?=.)/, '')
}

function normYear(value: string): string {
  const hit = String(value ?? '').match(/\d{4}/)
  return hit ? hit[0] : ''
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

async function tmdbGet<T>(
  env: CatalogEnv & { ROOM_DB?: unknown },
  path: string,
  params: URLSearchParams,
): Promise<{ ok: true; data: T } | { ok: false }> {
  const apiKey = env.TMDB_API_KEY
  const bearer = env.TMDB_BEARER_TOKEN
  if (!apiKey && !bearer) return { ok: false }
  if (apiKey && !bearer) params.set('api_key', apiKey)
  const base = (env.TMDB_API_BASE || 'https://api.themoviedb.org/3').replace(/\/$/, '')
  const headers: Record<string, string> = { accept: 'application/json' }
  if (bearer) headers.authorization = `Bearer ${bearer}`
  try {
    const response = await fetch(`${base}${path}?${params}`, {
      headers,
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    })
    if (!response.ok) return { ok: false }
    return { ok: true, data: (await response.json()) as T }
  } catch {
    return { ok: false }
  }
}

export function tmdbCacheKey(name: string, year: string): string {
  return `${CACHE_KEY_PREFIX}${normTitle(name)}|${normYear(year)}`
}

async function readCache(env: CatalogEnv & { ROOM_DB?: unknown }): Promise<Map<string, CacheRecord>> {
  const map = new Map<string, CacheRecord>()
  const db = env.ROOM_DB as CacheDb | undefined
  if (!db?.prepare) return map
  try {
    const stmt = db.prepare('SELECT cache_key, data FROM cms_tmdb_cache WHERE expires_at > ?') as unknown as {
      bind: (now: number) => { all: <T>() => Promise<{ results?: T[] }> }
    }
    const { results } = await stmt.bind(Date.now()).all<{ cache_key: string; data: string }>()
    for (const row of results ?? []) {
      if (!String(row.cache_key).startsWith(CACHE_KEY_PREFIX)) continue
      try {
        const parsed = JSON.parse(row.data) as CacheRecord
        if (parsed && typeof parsed === 'object') map.set(row.cache_key, parsed)
      } catch {
        /* 损坏缓存忽略 */
      }
    }
  } catch {
    /* 表不存在或 D1 临时失败：走实时识别 */
  }
  return map
}

async function ensureCacheTable(env: CatalogEnv & { ROOM_DB?: unknown }): Promise<void> {
  const db = env.ROOM_DB as CacheDb | undefined
  try {
    await db?.prepare?.('CREATE TABLE IF NOT EXISTS cms_tmdb_cache (cache_key TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL)')?.run?.()
  } catch {
    /* ignore */
  }
}

async function writeCache(env: CatalogEnv & { ROOM_DB?: unknown }, rows: Array<{ key: string; value: CacheRecord; positive: boolean }>): Promise<void> {
  const db = env.ROOM_DB as CacheDb | undefined
  if (!db?.prepare || rows.length === 0) return
  try {
    for (const row of rows.slice(0, 80)) {
      const expires = Date.now() + (row.positive ? CACHE_POSITIVE_TTL_MS : CACHE_MISS_TTL_MS)
      const bound = db
        .prepare('INSERT INTO cms_tmdb_cache (cache_key, data, expires_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at')
        ?.bind?.(row.key, JSON.stringify(row.value), expires) as { run?: () => Promise<unknown> } | undefined
      await bound?.run?.()
    }
  } catch {
    /* 写缓存失败不影响本次返回 */
  }
}

function stablePoolKey(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0
  return `p${hash.toString(36)}`
}

function cleanSourceTitle(title: string): string {
  return title.replace(/[。．.!！]+$/u, '').trim() || title.trim()
}

function toPoolEntry(
  film: CmsClassifyInput,
  enrichment: CmsEnrichment,
  fallbackKey = '',
  now = Date.now(),
): RatedPoolEntry | null {
  const vote = Number(enrichment.voteAverage) || 0
  if (vote <= 0) return null
  const name = (enrichment.title || film.name || '').trim()
  const sourceName = (film.name || name).trim()
  if (!name || !sourceName) return null
  return {
    key: film.key || fallbackKey || stablePoolKey(tmdbCacheKey(sourceName, film.year)),
    name,
    sourceName,
    year: String(enrichment.year || normYear(film.year) || '').trim(),
    ...(film.type ? { type: film.type.slice(0, 30) } : {}),
    episodeCount: Math.max(1, Number(film.episodeCount) || 1),
    lineCount: Math.max(1, Number(film.lineCount) || 1),
    siteCount: Math.max(1, Number(film.siteCount) || 1),
    enrichment: {
      ...enrichment,
      overview: (enrichment.overview || '').slice(0, 500),
      genres: Array.isArray(enrichment.genres) ? enrichment.genres.slice(0, 6) : [],
    },
    updatedAt: now,
  }
}

async function ensureRatingPoolTable(env: { ROOM_DB?: unknown }): Promise<void> {
  const db = env.ROOM_DB as CacheDb | undefined
  try {
    await db
      ?.prepare?.('CREATE TABLE IF NOT EXISTS cms_rating_pool (pool_key TEXT PRIMARY KEY, rating REAL NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL)')
      ?.run?.()
  } catch {
    /* ignore */
  }
}

async function writeRatingPool(env: { ROOM_DB?: unknown }, entries: RatedPoolEntry[]): Promise<void> {
  const db = env.ROOM_DB as CacheDb | undefined
  if (!db?.prepare || entries.length === 0) return
  const unique = new Map<string, RatedPoolEntry>()
  for (const entry of entries) {
    if (!entry || !(Number(entry.enrichment.voteAverage) > 0)) continue
    const key = tmdbCacheKey(entry.sourceName || entry.name, entry.year)
    const prev = unique.get(key)
    if (!prev || (entry.updatedAt || 0) >= (prev.updatedAt || 0)) unique.set(key, entry)
  }
  if (unique.size === 0) return
  await ensureRatingPoolTable(env)
  try {
    for (const [poolKey, entry] of [...unique.entries()].slice(0, 48)) {
      const bound = db
        .prepare(
          'INSERT INTO cms_rating_pool (pool_key, rating, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(pool_key) DO UPDATE SET rating = excluded.rating, data = excluded.data, updated_at = excluded.updated_at',
        )
        ?.bind?.(poolKey, Number(entry.enrichment.voteAverage) || 0, JSON.stringify(entry), entry.updatedAt || Date.now()) as
        | { run?: () => Promise<unknown> }
        | undefined
      await bound?.run?.()
    }
    const cutoff = Date.now() - RATING_POOL_TTL_MS
    const cleanup = db.prepare('DELETE FROM cms_rating_pool WHERE updated_at < ?')?.bind?.(cutoff) as { run?: () => Promise<unknown> } | undefined
    await cleanup?.run?.()
  } catch {
    /* 评分池写失败不影响识别返回 */
  }
}

function cacheRecordToPoolEntry(cacheKey: string, record: CacheRecord, now: number): RatedPoolEntry | null {
  const enrichment =
    record.tmdb && Number(record.tmdb.voteAverage) > 0
      ? record.tmdb
      : record.douban && Number(record.douban.voteAverage) > 0
        ? record.douban
        : null
  if (!enrichment) return null
  const year = String(enrichment.year || normYear(cacheKey.split('|')[1] || '') || '').trim()
  const displayName = (enrichment.title || '').trim()
  if (!displayName) return null
  const sourceName = cleanSourceTitle(displayName)
  return {
    key: stablePoolKey(cacheKey),
    name: displayName,
    sourceName,
    year: year || normYear(cacheKey.split('|')[1] ?? ''),
    episodeCount: enrichment.tmdbMediaType === 'tv' ? 2 : 1,
    lineCount: 1,
    siteCount: 1,
    enrichment: {
      ...enrichment,
      overview: (enrichment.overview || '').slice(0, 500),
      genres: Array.isArray(enrichment.genres) ? enrichment.genres.slice(0, 6) : [],
    },
    updatedAt: now,
  }
}

/**
 * 读取已核对评分池（TMDB / 豆瓣真实评分 ≥ minRating），按评分降序。
 * 首次/池为空时，从 cms_tmdb_cache 现有正结果回填一次，避免升级后高分推荐空白。
 */
export async function readRatedPool(
  env: { ROOM_DB?: unknown },
  minRating = 7.0,
  limit = 24,
): Promise<RatedPoolEntry[]> {
  const db = env.ROOM_DB as CacheDb | undefined
  if (!db?.prepare) return []
  const now = Date.now()
  const collected: RatedPoolEntry[] = []
  try {
    const stmt = db.prepare('SELECT data FROM cms_rating_pool WHERE rating >= ? ORDER BY rating DESC, updated_at DESC LIMIT ?') as unknown as {
      bind: (rating: number, count: number) => { all: <T>() => Promise<{ results?: T[] }> }
    }
    const { results } = await stmt.bind(minRating, Math.max(limit, 24)).all<{ data: string }>()
    for (const row of results ?? []) {
      try {
        const entry = JSON.parse(row.data) as RatedPoolEntry
        if (entry && entry.enrichment && Number(entry.enrichment.voteAverage) >= minRating) collected.push(entry)
      } catch {
        /* 损坏行忽略 */
      }
    }
  } catch {
    /* 表还没建：下面回填时创建 */
  }

  if (collected.length === 0) {
    const backfilled: RatedPoolEntry[] = []
    try {
      const stmt = db.prepare('SELECT cache_key, data FROM cms_tmdb_cache LIMIT ?') as unknown as {
        bind: (count: number) => { all: <T>() => Promise<{ results?: T[] }> }
      }
      const { results } = await stmt.bind(RATING_POOL_BACKFILL_LIMIT * 4).all<{ cache_key: string; data: string }>()
      for (const row of results ?? []) {
        if (!String(row.cache_key).startsWith(CACHE_KEY_PREFIX)) continue
        try {
          const entry = cacheRecordToPoolEntry(String(row.cache_key), JSON.parse(row.data) as CacheRecord, now)
          if (entry && Number(entry.enrichment.voteAverage) >= minRating) backfilled.push(entry)
        } catch {
          /* 损坏缓存忽略 */
        }
      }
    } catch {
      /* 缓存表不可用：高分推荐走显式空态 */
    }
    if (backfilled.length > 0) {
      const deduped = new Map<string, RatedPoolEntry>()
      for (const entry of backfilled) {
        const key = tmdbCacheKey(entry.sourceName || entry.name, entry.year)
        if (!deduped.has(key)) deduped.set(key, entry)
      }
      const ranked = [...deduped.values()].slice(0, RATING_POOL_BACKFILL_LIMIT)
      await writeRatingPool(env, ranked)
      collected.push(...ranked)
    }
  }

  const deduped = new Map<string, RatedPoolEntry>()
  for (const entry of collected) {
    const key = tmdbCacheKey(entry.sourceName || entry.name, entry.year)
    const prev = deduped.get(key)
    if (!prev || (entry.enrichment.voteAverage ?? 0) > (prev.enrichment.voteAverage ?? 0)) deduped.set(key, entry)
  }
  return [...deduped.values()]
    .filter(entry => Number(entry.enrichment.voteAverage) >= minRating && Boolean(entry.enrichment.poster))
    .sort((a, b) => (b.enrichment.voteAverage ?? 0) - (a.enrichment.voteAverage ?? 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, limit)
}

function pickTmdbMatch(
  items: RawTmdbItem[],
  film: CmsClassifyInput,
): { item: RawTmdbItem; mediaType: 'movie' | 'tv'; score: number } | null {
  const base = normTitle(film.name)
  if (!base || base.length < 1) return null
  const cmsYear = Number(normYear(film.year)) || undefined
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
    if (!exact && Math.min(title.length, base.length) < 2) continue
    if (/(幕后|特别篇|花絮|预告|解说|合集)/.test(item.title || item.name || '')) continue
    const candYear = yearOf(item.release_date || item.first_air_date)
    const yearDiff = cmsYear && candYear ? Math.abs(cmsYear - candYear) : -1
    // 剧集可能跨年更新（采集站标最新年份，TMDB 标首播年份），允许更宽的年份差。
    const maxDiff = mediaType === 'tv' ? (exact ? 25 : 8) : 2
    if (yearDiff >= 0 && yearDiff > maxDiff) continue
    const typeMatch = film.episodeCount > 1 ? mediaType === 'tv' : mediaType === 'movie'
    let score = exact ? 100 : 45
    if (yearDiff === 0) score += 40
    else if (yearDiff > 0) score += Math.max(0, 20 - yearDiff * 6)
    if (typeMatch) score += 25
    score += Math.min(15, Math.log10(Math.max(1, item.popularity ?? 1)) * 5)
    if (!best || score > best.score) best = { item, mediaType, score }
  }
  return best
}

function toTmdbEnrichment(item: RawTmdbItem, mediaType: 'movie' | 'tv'): CmsEnrichment | null {
  if (!item.id) return null
  const voteCount = Number(item.vote_count) || 0
  const voteAverage = Number(item.vote_average) || 0
  const reliableVote = voteCount >= 50 && voteAverage > 0 && !(voteAverage >= 9.5 && voteCount < 300)
  const poster = tmdbUrl(item.poster_path, 'w500')
  const backdrop = tmdbUrl(item.backdrop_path, 'w1280')
  const runtime = item.runtime || item.episode_run_time?.[0]
  return {
    source: 'tmdb',
    tmdbId: item.id,
    tmdbMediaType: mediaType,
    ...(poster ? { poster } : {}),
    ...(backdrop ? { backdrop } : {}),
    overview: (item.overview || '').trim(),
    year: yearOf(mediaType === 'tv' ? item.first_air_date : item.release_date) ?? yearOf(item.release_date || item.first_air_date),
    ...(reliableVote ? { voteAverage: Math.round(voteAverage * 10) / 10, voteCount } : {}),
    genres: genreNames(item),
    ...(runtime ? { runtime } : {}),
    title: item.title || item.name || '',
    originalTitle: item.original_title || item.original_name || undefined,
    ...(item.original_language && REGION_BY_LANGUAGE[item.original_language] ? { region: REGION_BY_LANGUAGE[item.original_language] } : {}),
    popularity: item.popularity,
  }
}

type DoubanCandidate = {
  id: string
  title: string
  year?: string
  poster?: string
  episode?: string
}

function pickDoubanMatch(items: DoubanCandidate[], film: CmsClassifyInput): { item: DoubanCandidate; score: number } | null {
  const base = normTitle(film.name)
  if (!base) return null
  const cmsYear = Number(normYear(film.year)) || undefined
  const wantTv = film.episodeCount > 1 || Number(film.episodeCount) > 1
  let best: { item: DoubanCandidate; score: number } | null = null
  for (const item of items) {
    if (!item?.id || !item.title) continue
    const title = normTitle(item.title)
    if (!title) continue
    const exact = title === base
    const contains = title.includes(base) || base.includes(title)
    if (!exact && !contains) continue
    if (!exact && Math.min(title.length, base.length) < 2) continue
    const candYear = Number(normYear(item.year ?? '')) || undefined
    const yearDiff = cmsYear && candYear ? Math.abs(cmsYear - candYear) : -1
    const looksTv = Boolean(item.episode)
    const maxDiff = looksTv ? (exact ? 25 : 8) : 2
    if (yearDiff >= 0 && yearDiff > maxDiff) continue
    let score = exact ? 100 : 45
    if (yearDiff === 0) score += 40
    else if (yearDiff > 0) score += Math.max(0, 20 - yearDiff * 6)
    if (looksTv === wantTv) score += 25
    if (!best || score > best.score) best = { item, score }
  }
  return best
}

function parseRuntime(durations?: string[]): number | undefined {
  const raw = durations?.[0]
  if (!raw) return undefined
  const hit = raw.match(/(\d+)\s*分钟/)
  return hit ? Number(hit[1]) : undefined
}

function toDoubanEnrichment(
  candidate: DoubanCandidate,
  subject: Awaited<ReturnType<typeof getDoubanSubject>>,
): CmsEnrichment {
  const rating = subject?.rating && subject.rating > 0 && (subject.ratingCount ?? 0) >= 20 ? Math.round(subject.rating * 10) / 10 : undefined
  const poster = (subject?.poster || candidate.poster || '').replace(/^http:\/\//i, 'https://') || undefined
  return {
    source: 'douban',
    doubanId: subject?.id || candidate.id,
    ...(poster ? { poster } : {}),
    overview: (subject?.intro || '').trim(),
    year: Number(subject?.year || candidate.year || '') || undefined,
    ...(rating ? { voteAverage: rating, voteCount: subject?.ratingCount } : {}),
    genres: (subject?.genres ?? []).slice(0, 4),
    ...(parseRuntime(subject?.durations) ? { runtime: parseRuntime(subject?.durations) } : {}),
    title: subject?.title || candidate.title,
    tmdbMediaType: candidate.episode ? 'tv' : 'movie',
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
 * 批量识别采集条目：只有确认真实存在于 TMDB 或豆瓣的返回在 matches；
 * 确认两边都没有的进确认未收录（不返回），因预算/上游失败没查完的进 pending。
 */
export async function classifyCmsFilms(
  env: CatalogEnv & { ROOM_DB?: unknown },
  films: CmsClassifyInput[],
): Promise<CmsClassifyResult> {
  const inputs: CmsClassifyInput[] = []
  const seenKeys = new Set<string>()
  for (const film of films.slice(0, MAX_INPUTS)) {
    if (!film?.key || !film.name || seenKeys.has(film.key)) continue
    seenKeys.add(film.key)
    inputs.push({
      key: film.key,
      name: film.name,
      year: film.year || '',
      episodeCount: Number(film.episodeCount) || 1,
      ...(film.type ? { type: film.type.slice(0, 30) } : {}),
      ...(film.lineCount ? { lineCount: Math.max(1, Math.min(9999, Number(film.lineCount) || 1)) } : {}),
      ...(film.siteCount ? { siteCount: Math.max(1, Math.min(999, Number(film.siteCount) || 1)) } : {}),
    })
  }
  const matches: Record<string, CmsEnrichment> = {}
  const pending = new Set<string>()
  const poolMap = new Map<string, RatedPoolEntry>()
  const rememberMatch = (film: CmsClassifyInput, enrichment: CmsEnrichment): void => {
    const entry = toPoolEntry(film, enrichment)
    if (!entry) return
    const key = tmdbCacheKey(entry.sourceName || entry.name, entry.year)
    poolMap.set(key, entry)
  }
  if (inputs.length === 0) return { matches, pending: [] }

  const cache = await readCache(env)
  const active: Array<{ film: CmsClassifyInput; cacheKey: string; record: CacheRecord; tmdbChecked: boolean; doubanChecked: boolean }> = []
  for (const film of inputs) {
    const cacheKey = tmdbCacheKey(film.name, film.year)
    const record = cache.get(cacheKey) ?? {}
    if (record.tmdb) {
      matches[film.key] = record.tmdb
      rememberMatch(film, record.tmdb)
      continue
    }
    if (record.douban) {
      matches[film.key] = record.douban
      rememberMatch(film, record.douban)
      continue
    }
    if (record.tmdbChecked && record.doubanChecked) continue
    active.push({
      film,
      cacheKey,
      record,
      tmdbChecked: Boolean(record.tmdbChecked),
      doubanChecked: Boolean(record.doubanChecked),
    })
  }
  if (active.length === 0) {
    await writeRatingPool(env, [...poolMap.values()])
    return { matches, pending: [] }
  }
  await ensureCacheTable(env)
  const writes: Array<{ key: string; value: CacheRecord; positive: boolean }> = []
  const pendingKeys = new Set<string>()

  // 第一阶段：TMDB 搜索（最多 24 次外网 fetch）。
  const needTmdb = active.filter(entry => !entry.tmdbChecked).slice(0, TMDB_BATCH_LIMIT)
  const deferredTmdb = active.filter(entry => !entry.tmdbChecked).slice(TMDB_BATCH_LIMIT)
  for (const entry of deferredTmdb) pendingKeys.add(entry.film.key)

  const tmdbResults = await withLimit(needTmdb, CONCURRENCY, async entry => {
    const params = new URLSearchParams({ query: entry.film.name, language: 'zh-CN', include_adult: 'false', page: '1' })
    const response = await tmdbGet<{ results?: RawTmdbItem[] }>(env, '/search/multi', params)
    return { entry, response }
  })
  for (const { entry, response } of tmdbResults) {
    if (!response.ok) {
      pendingKeys.add(entry.film.key)
      continue
    }
    const picked = pickTmdbMatch(response.data?.results ?? [], entry.film)
    const enrichment = picked ? toTmdbEnrichment(picked.item, picked.mediaType) : null
    if (enrichment) {
      entry.record = { ...entry.record, tmdbChecked: true, tmdb: enrichment, doubanChecked: true, douban: null }
      entry.tmdbChecked = true
      entry.doubanChecked = true
      matches[entry.film.key] = enrichment
      rememberMatch(entry.film, enrichment)
      writes.push({ key: entry.cacheKey, value: entry.record, positive: true })
    } else {
      entry.record = { ...entry.record, tmdbChecked: true, tmdb: null }
      entry.tmdbChecked = true
      writes.push({ key: entry.cacheKey, value: entry.record, positive: false })
    }
  }

  // 第二阶段：TMDB 没命中的再查豆瓣（最多 16 条建议 + 8 条详情）。
  const needDouban = active
    .filter(entry => entry.tmdbChecked && entry.record.tmdb === null && !entry.doubanChecked)
    .slice(0, DOUBAN_BATCH_LIMIT)
  const deferredDouban = active.filter(
    entry => entry.tmdbChecked && entry.record.tmdb === null && !entry.doubanChecked && !needDouban.includes(entry),
  )
  for (const entry of deferredDouban) pendingKeys.add(entry.film.key)

  const doubanSuggestions = await withLimit(needDouban, 4, async entry => ({
    entry,
    suggestions: await suggestDoubanStrict(entry.film.name),
  }))
  const doubanMatched: Array<{ entry: typeof needDouban[number]; candidate: DoubanCandidate }> = []
  for (const { entry, suggestions } of doubanSuggestions) {
    if (suggestions === null) {
      pendingKeys.add(entry.film.key)
      continue
    }
    const picked = pickDoubanMatch(suggestions as DoubanCandidate[], entry.film)
    if (!picked) {
      entry.record = { ...entry.record, tmdbChecked: true, tmdb: null, doubanChecked: true, douban: null }
      entry.doubanChecked = true
      writes.push({ key: entry.cacheKey, value: entry.record, positive: false })
      continue
    }
    doubanMatched.push({ entry, candidate: picked.item })
  }

  const doubanDetailed = await withLimit(doubanMatched.slice(0, DOUBAN_SUBJECT_LIMIT), 4, async pair => ({
    ...pair,
    subject: await getDoubanSubject(pair.candidate.id, 0),
  }))
  for (const { entry, candidate, subject } of doubanDetailed) {
    const enrichment = toDoubanEnrichment(candidate, subject)
    entry.record = { ...entry.record, tmdbChecked: true, tmdb: null, doubanChecked: true, douban: enrichment }
    entry.doubanChecked = true
    matches[entry.film.key] = enrichment
    rememberMatch(entry.film, enrichment)
    writes.push({ key: entry.cacheKey, value: entry.record, positive: true })
  }
  // 超过详情预算的豆瓣命中：只用建议结果确认身份（有海报/年份，无评分），不额外消耗外网 fetch。
  for (const { entry, candidate } of doubanMatched.slice(DOUBAN_SUBJECT_LIMIT)) {
    const enrichment = toDoubanEnrichment(candidate, null)
    entry.record = { ...entry.record, tmdbChecked: true, tmdb: null, doubanChecked: true, douban: enrichment }
    entry.doubanChecked = true
    matches[entry.film.key] = enrichment
    rememberMatch(entry.film, enrichment)
    writes.push({ key: entry.cacheKey, value: entry.record, positive: true })
  }

  // 任何一轮没有结论的（比如阶段一上游超时）都算 pending，让前端继续问下一轮。
  for (const entry of active) {
    if (matches[entry.film.key]) continue
    const confirmed = entry.tmdbChecked && entry.doubanChecked && !entry.record.tmdb && !entry.record.douban
    if (!confirmed) pendingKeys.add(entry.film.key)
  }
  await writeCache(env, writes)
  await writeRatingPool(env, [...poolMap.values()])
  return { matches, pending: [...pendingKeys].filter(key => !matches[key]) }
}