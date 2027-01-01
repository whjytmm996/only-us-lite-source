import type { CatalogEnv } from './tmdb'
import { getDoubanSubject, suggestDoubanStrict } from './douban'
import { isReliableRating } from '../../shared/playback-rules'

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
const RATING_POOL_STALE_MS = 180 * 24 * 60 * 60 * 1000
const RATING_POOL_STALE_DAYS = 180
const RATING_POOL_RECHECK_MS = 24 * 60 * 60 * 1000
const RATING_POOL_MIN_RATING = 7.0
const RATING_POOL_REFRESH_DEFAULT_BATCH = 8
const RATING_POOL_REFRESH_MAX_BATCH = 12
const RATING_POOL_BACKFILL_LIMIT = 80
const RATING_POOL_REFRESH_BACKFILL_BATCH = 8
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

type SqlStmt = {
  bind: (...args: unknown[]) => SqlStmt
  all: <T>() => Promise<{ results?: T[] }>
  run: () => Promise<unknown>
  first: <T>() => Promise<T | null>
}
type SqlDb = { prepare: (sql: string) => SqlStmt }
type PoolRow = { pool_key: string; rating: number; data: string; updated_at: number }

export type RatingPoolStats = {
  total: number
  qualifying: number
  fresh: number
  stale: number
  staleDays: number
  minRating: number
}

export type RatingPoolRefreshResult = RatingPoolStats & {
  lastRefreshAt: number
  startedAt: number
  durationMs: number
  added: number
  checked: number
  refreshed: number
  kept: number
  failed: number
  batchSize: number
  scanCache: boolean
  cacheScanned: number
}

export type RatingPoolStatus = RatingPoolStats & {
  lastRefreshAt: number | null
  lastRefresh: Record<string, unknown> | null
  policy: string
}

function asSqlDb(env: { ROOM_DB?: unknown }): SqlDb | undefined {
  return env.ROOM_DB as unknown as SqlDb | undefined
}

async function ensureRatingPoolTables(env: { ROOM_DB?: unknown }): Promise<void> {
  const db = asSqlDb(env)
  if (!db) return
  try {
    await db
      .prepare('CREATE TABLE IF NOT EXISTS cms_rating_pool (pool_key TEXT PRIMARY KEY, rating REAL NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL)')
      .run()
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_cms_rating_pool_rating ON cms_rating_pool(rating DESC, updated_at DESC)').run()
    await db
      .prepare('CREATE TABLE IF NOT EXISTS cms_rating_pool_checks (pool_key TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, status TEXT NOT NULL, rating REAL)')
      .run()
    await db.prepare('CREATE TABLE IF NOT EXISTS cms_rating_pool_meta (meta_key TEXT PRIMARY KEY, meta_value TEXT NOT NULL)').run()
  } catch {
    /* 表已存在或 D1 临时失败：后续查询各自兜底 */
  }
}

async function upsertPoolCheck(env: { ROOM_DB?: unknown }, poolKey: string, checkedAt: number, status: string, rating: number | null): Promise<void> {
  const db = asSqlDb(env)
  if (!db) return
  try {
    await db
      .prepare(
        'INSERT INTO cms_rating_pool_checks (pool_key, checked_at, status, rating) VALUES (?, ?, ?, ?) ON CONFLICT(pool_key) DO UPDATE SET checked_at = excluded.checked_at, status = excluded.status, rating = excluded.rating',
      )
      .bind(poolKey, checkedAt, status, rating)
      .run()
  } catch {
    /* 核对记录失败不影响池子保留 */
  }
}

async function writePoolMeta(env: { ROOM_DB?: unknown }, metaKey: string, value: unknown): Promise<void> {
  const db = asSqlDb(env)
  if (!db) return
  try {
    await db
      .prepare('INSERT INTO cms_rating_pool_meta (meta_key, meta_value) VALUES (?, ?) ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value')
      .bind(metaKey, JSON.stringify(value))
      .run()
  } catch {
    /* 元信息写失败不影响池子 */
  }
}

async function readPoolMeta(env: { ROOM_DB?: unknown }): Promise<Record<string, unknown> | null> {
  const db = asSqlDb(env)
  if (!db) return null
  try {
    const row = await db.prepare("SELECT meta_value FROM cms_rating_pool_meta WHERE meta_key = 'last_refresh'").first<{ meta_value?: string }>()
    if (!row?.meta_value) return null
    const parsed = JSON.parse(row.meta_value) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * 写入评分池：收所有 TMDB / 豆瓣真实评分（>0）且有海报的条目；
 * 高分轨读取时再按 ≥7.0 过滤，今晚可看轨可复用低分评分，避免有分片被库存阈值直接丢掉。
 * 只做 UPSERT，永不 DELETE，过期条目由读取排序降权并等待定时复核。
 */
async function writeRatingPool(env: { ROOM_DB?: unknown }, entries: RatedPoolEntry[]): Promise<void> {
  const db = asSqlDb(env)
  if (!db || entries.length === 0) return
  const unique = new Map<string, RatedPoolEntry>()
  for (const entry of entries) {
    const vote = Number(entry?.enrichment?.voteAverage) || 0
    if (!entry || vote <= 0 || !entry.enrichment.poster) continue
    const key = tmdbCacheKey(entry.sourceName || entry.name, entry.year)
    const prev = unique.get(key)
    if (!prev || (entry.updatedAt || 0) >= (prev.updatedAt || 0)) unique.set(key, entry)
  }
  if (unique.size === 0) return
  await ensureRatingPoolTables(env)
  try {
    for (const [poolKey, entry] of [...unique.entries()].slice(0, 48)) {
      await db
        .prepare(
          'INSERT INTO cms_rating_pool (pool_key, rating, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(pool_key) DO UPDATE SET rating = excluded.rating, data = excluded.data, updated_at = excluded.updated_at WHERE excluded.updated_at >= cms_rating_pool.updated_at',
        )
        .bind(poolKey, Number(entry.enrichment.voteAverage) || 0, JSON.stringify(entry), entry.updatedAt || Date.now())
        .run()
    }
  } catch {
    /* 评分池写失败不影响识别返回 */
  }
}

function cacheRecordToPoolEntry(cacheKey: string, record: CacheRecord, now: number): RatedPoolEntry | null {
  // 1.9.20 固定主源：TMDB 主档有可靠评分时只用 TMDB，豆瓣只在 TMDB 没有可靠评分时回退并标 douban。
  const tmdbHasRating = Boolean(record.tmdb && isReliableRating(record.tmdb.voteAverage, record.tmdb.voteCount))
  const douban = record.douban && isReliableRating(record.douban.voteAverage, record.douban.voteCount) ? record.douban : null
  const tmdb = record.tmdb ?? null
  const enrichment = tmdbHasRating && tmdb
    ? { ...tmdb, source: 'tmdb' as const }
    : tmdb && douban
      ? {
          ...tmdb,
          ...douban,
          source: 'douban' as const,
          tmdbId: tmdb.tmdbId ?? douban.tmdbId,
          tmdbMediaType: tmdb.tmdbMediaType ?? douban.tmdbMediaType,
          poster: douban.poster || tmdb.poster,
          overview: douban.overview || tmdb.overview,
          title: tmdb.title || douban.title,
          year: tmdb.year || douban.year,
        }
      : douban ?? tmdb
  if (!enrichment || !isReliableRating(enrichment.voteAverage, enrichment.voteCount)) return null
  const year = String(enrichment.year || normYear(cacheKey.split('|')[1] || '') || '').trim()
  const displayName = (enrichment.title || '').trim()
  if (!displayName) return null
  const sourceName = cleanSourceTitle(displayName)
  return {
    key: stablePoolKey(cacheKey),
    name: displayName,
    sourceName,
    year: year || normYear(cacheKey.split('|')[1] ?? ''),
    // 评分池缓存没有采集站线路，不编造集数；0 表示「未知」，由卡片省略集数槽位、详情实时片源回填。
    episodeCount: 0,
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
 * 读取已核对评分池（TMDB / 豆瓣真实评分 ≥ minRating 且有海报）。
 * 新鲜条目优先，过期条目只降权保留、绝不删除；池为空时才从 cms_tmdb_cache 懒回填一次。
 */
export async function readRatedPool(
  env: { ROOM_DB?: unknown },
  minRating = 7.0,
  limit = 24,
): Promise<RatedPoolEntry[]> {
  const db = asSqlDb(env)
  if (!db) return []
  const now = Date.now()
  const staleCutoff = now - RATING_POOL_STALE_MS
  const collected: RatedPoolEntry[] = []
  try {
    const { results } = await db
      .prepare(
        'SELECT data FROM cms_rating_pool WHERE rating >= ? ORDER BY CASE WHEN updated_at >= ? THEN 0 ELSE 1 END ASC, rating DESC, updated_at DESC LIMIT ?',
      )
      .bind(minRating, staleCutoff, Math.max(limit, 48))
      .all<{ data: string }>()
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
      const { results } = await db
        .prepare('SELECT cache_key, data, expires_at FROM cms_tmdb_cache LIMIT ?')
        .bind(RATING_POOL_BACKFILL_LIMIT * 4)
        .all<{ cache_key: string; data: string; expires_at?: number }>()
      for (const row of results ?? []) {
        if (!String(row.cache_key).startsWith(CACHE_KEY_PREFIX)) continue
        try {
          const estimate = Number(row.expires_at) - CACHE_POSITIVE_TTL_MS
          const checkedAt = Number.isFinite(estimate) && estimate > 0 ? Math.min(now, estimate) : now
          const entry = cacheRecordToPoolEntry(String(row.cache_key), JSON.parse(row.data) as CacheRecord, checkedAt)
          if (entry && Number(entry.enrichment.voteAverage) > 0 && entry.enrichment.poster) backfilled.push(entry)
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
    const rating = Number(entry.enrichment.voteAverage) || 0
    const prevRating = Number(prev?.enrichment.voteAverage) || 0
    if (!prev || rating > prevRating || (rating === prevRating && (entry.updatedAt ?? 0) > (prev.updatedAt ?? 0))) deduped.set(key, entry)
  }
  return [...deduped.values()]
    .filter(entry => Number(entry.enrichment.voteAverage) >= minRating && Boolean(entry.enrichment.poster))
    .sort((a, b) => {
      const aFresh = (a.updatedAt ?? 0) >= staleCutoff ? 1 : 0
      const bFresh = (b.updatedAt ?? 0) >= staleCutoff ? 1 : 0
      if (aFresh !== bFresh) return bFresh - aFresh
      return (b.enrichment.voteAverage ?? 0) - (a.enrichment.voteAverage ?? 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })
    .slice(0, limit)
}

async function readRatingPoolStats(env: { ROOM_DB?: unknown }, now = Date.now()): Promise<RatingPoolStats> {
  const db = asSqlDb(env)
  if (!db) return { total: 0, qualifying: 0, fresh: 0, stale: 0, staleDays: RATING_POOL_STALE_DAYS, minRating: RATING_POOL_MIN_RATING }
  try {
    const { results } = await db.prepare('SELECT pool_key, rating, data, updated_at FROM cms_rating_pool').all<PoolRow>()
    const rows = results ?? []
    const staleCutoff = now - RATING_POOL_STALE_MS
    let qualifying = 0
    let stale = 0
    for (const row of rows) {
      if (Number(row.updated_at) < staleCutoff) stale += 1
      if (Number(row.rating) < RATING_POOL_MIN_RATING) continue
      try {
        const entry = JSON.parse(row.data) as RatedPoolEntry
        const vote = Number(entry?.enrichment?.voteAverage) || 0
        if (vote >= RATING_POOL_MIN_RATING && entry.enrichment.poster) qualifying += 1
      } catch {
        /* 损坏行只计入总数 */
      }
    }
    return {
      total: rows.length,
      qualifying,
      fresh: rows.length - stale,
      stale,
      staleDays: RATING_POOL_STALE_DAYS,
      minRating: RATING_POOL_MIN_RATING,
    }
  } catch {
    return { total: 0, qualifying: 0, fresh: 0, stale: 0, staleDays: RATING_POOL_STALE_DAYS, minRating: RATING_POOL_MIN_RATING }
  }
}

/** 管理端状态：池子当前行数、达标数、过期数与最近一次刷新记录。 */
export async function getRatingPoolStatus(env: { ROOM_DB?: unknown }): Promise<RatingPoolStatus> {
  const now = Date.now()
  const stats = await readRatingPoolStats(env, now)
  const lastRefresh = await readPoolMeta(env)
  return {
    ...stats,
    lastRefreshAt: typeof lastRefresh?.lastRefreshAt === 'number' ? Number(lastRefresh.lastRefreshAt) : null,
    lastRefresh,
    policy: '只增不减：UPSERT 所有真实评分（>0 且有海报）条目，高分轨读取时按 ≥7.0 过滤；过期不删除、读取时降权并由定时任务复核',
  }
}

async function verifyPoolEntry(
  env: CatalogEnv & { ROOM_DB?: unknown },
  entry: RatedPoolEntry,
): Promise<{ status: 'ok' | 'below_threshold' | 'missing_poster' | 'unverified'; enrichment?: CmsEnrichment }> {
  const queryName = entry.sourceName || entry.name
  const film: CmsClassifyInput = {
    key: entry.key,
    name: queryName,
    year: entry.year || '',
    episodeCount: Math.max(1, Number(entry.episodeCount) || 1),
    ...(entry.type ? { type: entry.type } : {}),
  }
  let enrichment: CmsEnrichment | null = null
  try {
    const params = new URLSearchParams({ query: queryName, language: 'zh-CN', include_adult: 'false', page: '1' })
    const response = await tmdbGet<{ results?: RawTmdbItem[] }>(env, '/search/multi', params)
    if (response.ok) {
      const picked = pickTmdbMatch(response.data?.results ?? [], film)
      if (picked) enrichment = toTmdbEnrichment(picked.item, picked.mediaType)
    }
  } catch {
    /* 继续尝试豆瓣 */
  }
  if (!enrichment || !(Number(enrichment.voteAverage) > 0) || !enrichment.poster) {
    try {
      const suggestions = await suggestDoubanStrict(queryName)
      if (suggestions && suggestions.length > 0) {
        const picked = pickDoubanMatch(suggestions as unknown as DoubanCandidate[], film)
        if (picked) {
          const subject = await getDoubanSubject(picked.item.id, 0)
          const douban = toDoubanEnrichment(picked.item, subject)
          if (Number(douban.voteAverage) > 0) enrichment = douban
        }
      }
    } catch {
      /* 两边都没查成 -> unverified，保留原条目 */
    }
  }
  if (!enrichment) return { status: 'unverified' }
  const vote = Number(enrichment.voteAverage) || 0
  if (vote <= 0) return { status: 'unverified' }
  if (vote < RATING_POOL_MIN_RATING) return { status: 'below_threshold', enrichment }
  if (!enrichment.poster) return { status: 'missing_poster', enrichment }
  return { status: 'ok', enrichment }
}

/**
 * 周期刷新评分池：
 * 1) 扫 cms_tmdb_cache 正结果补池（只补缺，≥7.0 且有海报）；
 * 2) 按最久未核对顺序抽一批条目，实时用 TMDB → 豆瓣复核；
 * 3) 复核仍达标则刷新 updated_at，降分/缺海报/查不到都保留原行（只记核对状态），永不删除。
 */
export async function refreshRatingPool(
  env: CatalogEnv & { ROOM_DB?: unknown },
  options: { batchSize?: number; scanCache?: boolean } = {},
): Promise<RatingPoolRefreshResult> {
  const db = asSqlDb(env)
  if (!db) throw new Error('评分池存储未绑定')
  await ensureRatingPoolTables(env)
  const startedAt = Date.now()
  const batchSize = Math.max(0, Math.min(RATING_POOL_REFRESH_MAX_BATCH, Math.floor(Number(options.batchSize ?? RATING_POOL_REFRESH_DEFAULT_BATCH)) || 0))
  const scanCache = options.scanCache !== false
  let added = 0
  let checked = 0
  let refreshed = 0
  let kept = 0
  let failed = 0
  let cacheScanned = 0

  const existing = new Set<string>()
  try {
    const { results } = await db.prepare('SELECT pool_key FROM cms_rating_pool').all<{ pool_key: string }>()
    for (const row of results ?? []) existing.add(String(row.pool_key))
  } catch {
    /* 忽略：下面即使重复也依赖 UPSERT */
  }

  if (scanCache) {
    const unratedBackfill: Array<{ cacheKey: string; record: CacheRecord }> = []
    try {
      const { results: cacheRows } = await db
        .prepare('SELECT cache_key, data, expires_at FROM cms_tmdb_cache ORDER BY expires_at DESC LIMIT ?')
        .bind(2000)
        .all<{ cache_key: string; data: string; expires_at?: number }>()
      const rows = cacheRows ?? []
      cacheScanned = rows.length
      for (const row of rows) {
        if (!String(row.cache_key).startsWith(CACHE_KEY_PREFIX)) continue
        let record: CacheRecord
        try {
          record = JSON.parse(row.data) as CacheRecord
        } catch {
          continue
        }
        const estimate = Number(row.expires_at) - CACHE_POSITIVE_TTL_MS
        const checkedAt = Number.isFinite(estimate) && estimate > 0 ? Math.min(startedAt, estimate) : startedAt
        const entry = cacheRecordToPoolEntry(String(row.cache_key), record, checkedAt)
        if (!entry || Number(entry.enrichment.voteAverage) <= 0 || !entry.enrichment.poster) {
          // 已核对但没评分的缓存（多为 TMDB 票数不足 + 旧版本跳过豆瓣）收集起来，本轮限量补评分。
          if (
            (record.tmdb || record.douban) &&
            !(Number(record.tmdb?.voteAverage) > 0) &&
            !(Number(record.douban?.voteAverage) > 0) &&
            unratedBackfill.length < RATING_POOL_REFRESH_BACKFILL_BATCH
          ) {
            unratedBackfill.push({ cacheKey: String(row.cache_key), record })
          }
          continue
        }
        const poolKey = tmdbCacheKey(entry.sourceName || entry.name, entry.year)
        if (existing.has(poolKey)) continue
        try {
          const res = await db
            .prepare(
              'INSERT INTO cms_rating_pool (pool_key, rating, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(pool_key) DO NOTHING',
            )
            .bind(poolKey, Number(entry.enrichment.voteAverage) || 0, JSON.stringify(entry), entry.updatedAt || startedAt)
            .run() as { meta?: { changes?: number } }
          if (Number(res?.meta?.changes ?? 0) > 0) {
            added += 1
            existing.add(poolKey)
          }
        } catch {
          /* 单条插入失败不影响整轮 */
        }
      }

      // 给「已核对但无评分」的条目补豆瓣评分：更新缓存主档并立即写入评分池，让今晚可看逐步有分。
      for (const { cacheKey, record } of unratedBackfill) {
        const base = record.tmdb || record.douban
        const name = String(base?.title || cacheKey.replace(`${CACHE_KEY_PREFIX}`, '').split('|')[0] || '').trim()
        const year = String(base?.year || cacheKey.split('|')[1] || '').trim()
        if (!name) continue
        try {
          const suggestions = await suggestDoubanStrict(name)
          if (!suggestions || suggestions.length === 0) continue
          const picked = pickDoubanMatch(suggestions as DoubanCandidate[], {
            key: cacheKey,
            name,
            year,
            episodeCount: base?.tmdbMediaType === 'tv' ? 2 : 1,
          })
          if (!picked?.item?.id) continue
          const subject = await getDoubanSubject(picked.item.id, 0)
          const douban = toDoubanEnrichment(picked.item, subject)
          if (!(Number(douban.voteAverage) > 0)) continue
          // 不把豆瓣分写进 TMDB 主档：保留 TMDB 原始身份，评分回退由统一主源规则在读取时决定。
          const nextRecord: CacheRecord = record.tmdb
            ? { ...record, douban, doubanChecked: true }
            : { ...record, douban, doubanChecked: true }
          const entry = cacheRecordToPoolEntry(cacheKey, nextRecord, startedAt)
          if (!entry) continue
          await db
            .prepare('UPDATE cms_tmdb_cache SET data = ?, expires_at = ? WHERE cache_key = ?')
            .bind(JSON.stringify(nextRecord), startedAt + CACHE_POSITIVE_TTL_MS, cacheKey)
            .run()
          const poolKey = tmdbCacheKey(entry.sourceName || entry.name, entry.year)
          if (!existing.has(poolKey)) {
            try {
              const res = await db
                .prepare(
                  'INSERT INTO cms_rating_pool (pool_key, rating, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(pool_key) DO NOTHING',
                )
                .bind(poolKey, Number(entry.enrichment.voteAverage) || 0, JSON.stringify(entry), startedAt)
                .run() as { meta?: { changes?: number } }
              if (Number(res?.meta?.changes ?? 0) > 0) {
                added += 1
                existing.add(poolKey)
              }
            } catch {
              /* 单条失败不打断 */
            }
          }
        } catch {
          /* 网络/解析失败留待下一轮定时刷新 */
        }
      }
    } catch {
      /* 缓存表不可用：仍可做定时复核 */
    }
  }

  if (batchSize > 0) {
    const dueCutoff = startedAt - RATING_POOL_RECHECK_MS
    try {
      const { results } = await db
        .prepare(
          'SELECT p.pool_key, p.data FROM cms_rating_pool p LEFT JOIN cms_rating_pool_checks c ON c.pool_key = p.pool_key WHERE COALESCE(c.checked_at, 0) <= ? ORDER BY p.updated_at ASC LIMIT ?',
        )
        .bind(dueCutoff, batchSize)
        .all<{ pool_key: string; data: string }>()
      const candidates: Array<{ poolKey: string; entry: RatedPoolEntry }> = []
      for (const row of results ?? []) {
        try {
          const entry = JSON.parse(row.data) as RatedPoolEntry
          if (entry?.enrichment) candidates.push({ poolKey: String(row.pool_key), entry })
        } catch {
          checked += 1
          failed += 1
          await upsertPoolCheck(env, String(row.pool_key), Date.now(), 'broken', null)
        }
      }
      await withLimit(candidates, 4, async ({ poolKey, entry }) => {
        checked += 1
        const checkedAt = Date.now()
        const result = await verifyPoolEntry(env, entry)
        if (result.status === 'ok' && result.enrichment) {
          const enrichment = result.enrichment
          const updated: RatedPoolEntry = {
            ...entry,
            name: (enrichment.title || entry.name).trim(),
            year: String(enrichment.year || entry.year || '').trim(),
            enrichment: {
              ...enrichment,
              overview: (enrichment.overview || '').slice(0, 500),
              genres: Array.isArray(enrichment.genres) ? enrichment.genres.slice(0, 6) : [],
            },
            updatedAt: checkedAt,
          }
          try {
            await db
              .prepare(
                'INSERT INTO cms_rating_pool (pool_key, rating, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(pool_key) DO UPDATE SET rating = excluded.rating, data = excluded.data, updated_at = excluded.updated_at',
              )
              .bind(poolKey, Number(enrichment.voteAverage) || 0, JSON.stringify(updated), checkedAt)
              .run()
            refreshed += 1
          } catch {
            failed += 1
          }
          await upsertPoolCheck(env, poolKey, checkedAt, 'ok', Number(enrichment.voteAverage) || null)
          return
        }
        if (result.status === 'unverified') failed += 1
        else kept += 1
        await upsertPoolCheck(env, poolKey, checkedAt, result.status, Number(entry.enrichment.voteAverage) || null)
      })
    } catch {
      /* 候选查询失败：仍写一条刷新记录，方便状态接口显示最近失败 */
    }
  }

  const finishedAt = Date.now()
  const stats = await readRatingPoolStats(env, finishedAt)
  const result: RatingPoolRefreshResult = {
    ...stats,
    lastRefreshAt: finishedAt,
    startedAt,
    durationMs: finishedAt - startedAt,
    added,
    checked,
    refreshed,
    kept,
    failed,
    batchSize,
    scanCache,
    cacheScanned,
  }
  await writePoolMeta(env, 'last_refresh', result)
  return result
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
      // TMDB 命中但票数不足没有可靠评分时，不把 doubanChecked 置 true：下一阶段用豆瓣补评分，
      // 补到就合并进 TMDB 主档并写入评分池，解决「今晚可看」绝大多数无分的供给缺口。
      const hasRating = isReliableRating(enrichment.voteAverage, enrichment.voteCount)
      entry.record = { ...entry.record, tmdbChecked: true, tmdb: hasRating ? { ...enrichment, source: 'tmdb' } : enrichment, doubanChecked: hasRating, douban: null }
      entry.tmdbChecked = true
      entry.doubanChecked = hasRating
      matches[entry.film.key] = enrichment
      rememberMatch(entry.film, enrichment)
      writes.push({ key: entry.cacheKey, value: entry.record, positive: true })
    } else {
      entry.record = { ...entry.record, tmdbChecked: true, tmdb: null }
      entry.tmdbChecked = true
      writes.push({ key: entry.cacheKey, value: entry.record, positive: false })
    }
  }

  // 第二阶段：TMDB 没命中，或命中但没有可靠评分的，再查豆瓣（最多 16 条建议 + 8 条详情）。
  const needsDoubanRating = (record: CacheRecord): boolean =>
    !record.tmdb || !isReliableRating(record.tmdb.voteAverage, record.tmdb.voteCount)
  const needDouban = active
    .filter(entry => entry.tmdbChecked && needsDoubanRating(entry.record) && !entry.doubanChecked)
    .slice(0, DOUBAN_BATCH_LIMIT)
  const deferredDouban = active.filter(
    entry => entry.tmdbChecked && needsDoubanRating(entry.record) && !entry.doubanChecked && !needDouban.includes(entry),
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
      // 保留已有 TMDB 主档，别因为豆瓣没命中把已核对身份擦掉。
      entry.record = { ...entry.record, tmdbChecked: true, tmdb: entry.record.tmdb ?? null, doubanChecked: true, douban: null }
      entry.doubanChecked = true
      writes.push({ key: entry.cacheKey, value: entry.record, positive: Boolean(entry.record.tmdb) })
      continue
    }
    doubanMatched.push({ entry, candidate: picked.item })
  }

  const mergeDoubanRating = (base: CmsEnrichment | null | undefined, douban: CmsEnrichment): CmsEnrichment => {
    if (!base) return douban
    // 固定主源：TMDB 已有可靠评分就不让豆瓣覆盖分数与来源；只有 TMDB 缺可靠评分时才用豆瓣回退并标 douban。
    if (isReliableRating(base.voteAverage, base.voteCount)) {
      return { ...base, source: 'tmdb', ...(douban.doubanId ? { doubanId: douban.doubanId } : {}) }
    }
    if (!isReliableRating(douban.voteAverage, douban.voteCount)) return base
    return {
      ...base,
      ...(douban.doubanId ? { doubanId: douban.doubanId } : {}),
      voteAverage: douban.voteAverage,
      voteCount: douban.voteCount,
      source: 'douban',
      ...(base.poster ? {} : douban.poster ? { poster: douban.poster } : {}),
      ...(base.overview ? {} : douban.overview ? { overview: douban.overview } : {}),
    }
  }

  const doubanDetailed = await withLimit(doubanMatched.slice(0, DOUBAN_SUBJECT_LIMIT), 4, async pair => ({
    ...pair,
    subject: await getDoubanSubject(pair.candidate.id, 0),
  }))
  for (const { entry, candidate, subject } of doubanDetailed) {
    const douban = toDoubanEnrichment(candidate, subject)
    const tmdbBase = entry.record.tmdb ?? null
    const enrichment = mergeDoubanRating(tmdbBase, douban)
    entry.record = tmdbBase
      ? { ...entry.record, tmdbChecked: true, tmdb: enrichment, doubanChecked: true, douban }
      : { ...entry.record, tmdbChecked: true, tmdb: null, doubanChecked: true, douban }
    entry.doubanChecked = true
    matches[entry.film.key] = enrichment
    rememberMatch(entry.film, enrichment)
    writes.push({ key: entry.cacheKey, value: entry.record, positive: true })
  }
  // 超过详情预算的豆瓣命中：只用建议结果确认身份（有海报/年份，无评分），不额外消耗外网 fetch。
  for (const { entry, candidate } of doubanMatched.slice(DOUBAN_SUBJECT_LIMIT)) {
    const douban = toDoubanEnrichment(candidate, null)
    const tmdbBase = entry.record.tmdb ?? null
    const enrichment = mergeDoubanRating(tmdbBase, douban)
    entry.record = tmdbBase
      ? { ...entry.record, tmdbChecked: true, tmdb: enrichment, doubanChecked: true, douban }
      : { ...entry.record, tmdbChecked: true, tmdb: null, doubanChecked: true, douban }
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