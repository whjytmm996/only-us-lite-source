import type {
  CatalogCastMember,
  CatalogDetail,
  CatalogFilm,
  CatalogMediaType,
  CatalogProviderOffer,
  CatalogSeason,
  CatalogSearchResponse,
  CatalogTrendingResponse,
} from '../../src/lib/catalog'
import { catalogFilmId, tmdbImage } from '../../src/lib/catalog'

export type CatalogEnv = {
  TMDB_API_KEY?: string
  TMDB_BEARER_TOKEN?: string
  TMDB_API_BASE?: string
  CATALOG_MOCK?: string
  DEFAULT_REGION?: string
  SESSION_SECRET?: string
}

export class CatalogError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'CatalogError'
    this.status = status
    this.code = code
  }
}

type TmdbSearchItem = {
  id: number
  media_type?: string
  title?: string
  name?: string
  original_title?: string
  original_name?: string
  release_date?: string
  first_air_date?: string
  overview?: string
  poster_path?: string
  backdrop_path?: string
  genre_ids?: number[]
  runtime?: number
  vote_average?: number
}

type TmdbDetail = {
  id: number
  title?: string
  name?: string
  original_title?: string
  original_name?: string
  release_date?: string
  first_air_date?: string
  overview?: string
  tagline?: string
  poster_path?: string
  backdrop_path?: string
  genres?: Array<{ id: number; name: string }>
  runtime?: number
  episode_run_time?: number[]
  vote_average?: number
  origin_country?: string[]
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null }
  credits?: {
    cast?: Array<{ id: number; name: string; character?: string; profile_path?: string | null }>
    crew?: Array<{ name: string; job?: string }>
  }
  seasons?: Array<{ id: number; name: string; season_number: number; episode_count: number; poster_path?: string | null; air_date?: string | null }>
  'watch/providers'?: {
    results?: Record<string, {
      link?: string
      flatrate?: Array<{ provider_id: number; provider_name: string; logo_path?: string | null }>
      free?: Array<{ provider_id: number; provider_name: string; logo_path?: string | null }>
      ads?: Array<{ provider_id: number; provider_name: string; logo_path?: string | null }>
      rent?: Array<{ provider_id: number; provider_name: string; logo_path?: string | null }>
      buy?: Array<{ provider_id: number; provider_name: string; logo_path?: string | null }>
    }>
  }
  /** append_to_response=recommendations：同一次详情请求带回，前端不用再发第二枪。 */
  recommendations?: { results?: TmdbSearchItem[] }
}

type TmdbSearchResponse = {
  page: number
  total_pages: number
  total_results: number
  results: TmdbSearchItem[]
}

const GENRE_NAMES: Record<number, string> = {
  28: '动作', 12: '冒险', 16: '动画', 35: '喜剧', 80: '犯罪', 99: '纪录片', 18: '剧情',
  10751: '家庭', 14: '奇幻', 36: '历史', 27: '恐怖', 10402: '音乐', 9648: '悬疑',
  10749: '爱情', 878: '科幻', 10770: '电视电影', 53: '惊悚', 10752: '战争', 37: '西部',
  10759: '动作冒险', 10762: '儿童', 10763: '新闻', 10764: '真人秀', 10765: '科幻奇幻',
  10766: '肥皂剧', 10767: '脱口秀', 10768: '战争政治',
}

/** 中文类型名 → TMDB genre id，首页分类 chip 只允许取这张白名单。 */
const GENRE_IDS: Record<string, number> = Object.fromEntries(
  Object.entries(GENRE_NAMES).map(([id, name]) => [name, Number(id)]),
)

function normalizeLanguage(value: string | null): string {
  if (!value) return 'zh-CN'
  const allowed = new Set(['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE'])
  return allowed.has(value) ? value : 'zh-CN'
}

function normalizeRegion(value: string | null, env: CatalogEnv): string {
  const raw = (value ?? env.DEFAULT_REGION ?? 'CN').toUpperCase()
  return /^[A-Z]{2}$/.test(raw) ? raw : 'CN'
}

function mediaTypeOf(item: TmdbSearchItem, fallback?: CatalogMediaType): CatalogMediaType | null {
  if (item.media_type === 'movie') return 'movie'
  if (item.media_type === 'tv') return 'tv'
  return fallback ?? null
}

function mapSearchItem(item: TmdbSearchItem, fallbackType?: CatalogMediaType): CatalogFilm | null {
  const mediaType = mediaTypeOf(item, fallbackType)
  if (!mediaType) return null
  const date = item.release_date || item.first_air_date || ''
  const year = date ? Number(date.slice(0, 4)) : undefined
  return {
    id: catalogFilmId(item.id, mediaType),
    provider: 'tmdb',
    tmdbId: item.id,
    mediaType,
    title: item.title || item.name || '未命名',
    originalTitle: item.original_title || item.original_name || undefined,
    year: Number.isFinite(year) ? year : undefined,
    overview: item.overview || undefined,
    poster: tmdbImage(item.poster_path ?? undefined, 'w500'),
    backdrop: tmdbImage(item.backdrop_path ?? undefined, 'w780'),
    genres: item.genre_ids?.map(id => GENRE_NAMES[id]).filter(Boolean),
    runtime: item.runtime,
    voteAverage: item.vote_average,
  }
}

function mapDetail(item: TmdbDetail, mediaType: CatalogMediaType, region: string): CatalogDetail {
  const date = item.release_date || item.first_air_date || ''
  const year = date ? Number(date.slice(0, 4)) : undefined
  const runtime = item.runtime || item.episode_run_time?.[0]
  const externalIds = [
    item.external_ids?.imdb_id ? { provider: 'imdb' as const, value: item.external_ids.imdb_id } : null,
    item.external_ids?.tvdb_id ? { provider: 'tvdb' as const, value: String(item.external_ids.tvdb_id) } : null,
  ].filter(Boolean) as Array<{ provider: 'imdb' | 'tvdb'; value: string }>

  const cast: CatalogCastMember[] = (item.credits?.cast ?? []).slice(0, 12).map(member => ({
    id: member.id,
    name: member.name,
    character: member.character,
    profile: tmdbImage(member.profile_path ?? undefined, 'w342'),
  }))
  const director = (item.credits?.crew ?? []).find(person => person.job === 'Director')?.name

  const seasons: CatalogSeason[] = (item.seasons ?? []).map(season => ({
    id: season.id,
    name: season.name,
    seasonNumber: season.season_number,
    episodeCount: season.episode_count,
    poster: tmdbImage(season.poster_path ?? undefined, 'w342'),
    airDate: season.air_date ?? undefined,
  }))

  const offers: CatalogProviderOffer[] = []
  const watch = item['watch/providers']?.results?.[region]
  if (watch) {
    const groups: Array<{ key: CatalogProviderOffer['offerType']; list?: Array<{ provider_id: number; provider_name: string; logo_path?: string | null }> }> = [
      { key: 'flatrate', list: watch.flatrate },
      { key: 'free', list: watch.free },
      { key: 'ads', list: watch.ads },
      { key: 'rent', list: watch.rent },
      { key: 'buy', list: watch.buy },
    ]
    for (const group of groups) {
      for (const provider of group.list ?? []) {
        offers.push({
          providerId: provider.provider_id,
          providerName: provider.provider_name,
          logo: tmdbImage(provider.logo_path ?? undefined, 'w342'),
          offerType: group.key,
          region,
          url: watch.link,
        })
      }
    }
  }

  return {
    id: catalogFilmId(item.id, mediaType),
    provider: 'tmdb',
    tmdbId: item.id,
    mediaType,
    title: item.title || item.name || '未命名',
    originalTitle: item.original_title || item.original_name || undefined,
    year: Number.isFinite(year) ? year : undefined,
    overview: item.overview || undefined,
    poster: tmdbImage(item.poster_path ?? undefined, 'w500'),
    backdrop: tmdbImage(item.backdrop_path ?? undefined, 'w780'),
    genres: item.genres?.map(genre => genre.name),
    runtime: runtime || undefined,
    voteAverage: item.vote_average,
    externalIds: externalIds,
    tagline: item.tagline || undefined,
    region: item.origin_country?.[0],
    releaseDate: date || undefined,
    cast,
    director,
    seasons,
    availability: offers,
    sourceNote: offers.length > 0 ? '官方平台观看信息，非内部可播放源' : 'TMDB 未返回该地区的官方平台',
    recommendations: (item.recommendations?.results ?? [])
      .map(result => mapSearchItem(result))
      .filter((film): film is CatalogFilm => Boolean(film))
      .slice(0, 12),
  }
}

const MOCK_FILMS: CatalogFilm[] = [
  {
    id: catalogFilmId(1, 'movie'),
    provider: 'tmdb',
    tmdbId: 1,
    mediaType: 'movie',
    title: 'Big Buck Bunny',
    originalTitle: 'Big Buck Bunny',
    year: 2008,
    overview: 'Blender 基金会开源动画，用于验证搜索、详情与来源合并。',
    poster: 'https://media.w3.org/2010/05/bunny/poster.png',
    backdrop: 'https://media.w3.org/2010/05/bunny/poster.png',
    genres: ['动画', '喜剧'],
    runtime: 10,
    voteAverage: 8.0,
  },
  {
    id: catalogFilmId(2, 'movie'),
    provider: 'tmdb',
    tmdbId: 2,
    mediaType: 'movie',
    title: 'Sintel',
    originalTitle: 'Sintel',
    year: 2010,
    overview: 'Blender 基金会开源奇幻短片，用于验证中文/英文搜索与详情。',
    poster: 'https://media.w3.org/2010/05/sintel/poster.png',
    backdrop: 'https://media.w3.org/2010/05/sintel/poster.png',
    genres: ['奇幻', '动画'],
    runtime: 15,
    voteAverage: 7.8,
  },
  {
    id: catalogFilmId(3, 'movie'),
    provider: 'tmdb',
    tmdbId: 3,
    mediaType: 'movie',
    title: 'Arrival',
    originalTitle: 'Arrival',
    year: 2016,
    overview: '没有本机片源的演示条目，用于验证详情页和来源为空的状态。',
    poster: 'https://media.w3.org/2010/05/sintel/poster.png',
    backdrop: 'https://media.w3.org/2010/05/sintel/poster.png',
    genres: ['科幻', '剧情'],
    runtime: 116,
    voteAverage: 7.6,
  },
]

/** 本机联调用的中文条目：标题与采集站真实条目对得上，点开就能验证「在线片源」整条链路。 */
const CMS_DEMO_FILM: CatalogFilm = {
  id: catalogFilmId(999001, 'tv'),
  provider: 'tmdb',
  tmdbId: 999001,
  mediaType: 'tv',
  title: '庆余年',
  originalTitle: '庆余年',
  year: 2024,
  overview: '本机 CATALOG_MOCK=1 时的联调条目：详情页的「在线片源 · 苹果CMS 聚合」会去金鹰 / 非凡取真实 m3u8。',
  poster: '',
  genres: ['剧情', '古装'],
  voteAverage: 8.0,
}

MOCK_FILMS.push(CMS_DEMO_FILM)

/**
 * 只在 CATALOG_MOCK=1 下使用：内置条目没命中时，按搜索词临时生成一个条目。
 * 这样本机联调可以直接拿任意片名去验「在线播放源」，不必先有 TMDB key。
 */
const SYNTHESIZED_FILMS = new Map<string, CatalogFilm>()

function synthesizeFilm(query: string): CatalogFilm {
  const title = query.trim()
  let hash = 5381
  for (let index = 0; index < title.length; index += 1) hash = ((hash * 33) ^ title.charCodeAt(index)) >>> 0
  const tmdbId = 900000 + (hash % 90000)
  const id = catalogFilmId(tmdbId, 'tv')
  const existing = SYNTHESIZED_FILMS.get(id)
  if (existing) return existing
  const film: CatalogFilm = {
    id,
    provider: 'tmdb',
    tmdbId,
    mediaType: 'tv',
    title,
    originalTitle: title,
    overview: `本机 CATALOG_MOCK=1：按片名「${title}」临时生成的条目，用来验证在线片源；点开详情会去采集站取真实 m3u8。`,
    poster: '',
    genres: [],
    voteAverage: 0,
  }
  SYNTHESIZED_FILMS.set(id, film)
  return film
}

function mockSearch(query: string, page: number): CatalogSearchResponse {
  const text = query.trim().toLowerCase()
  const results = MOCK_FILMS.filter(film =>
    [film.title, film.originalTitle, String(film.year)]
      .filter(Boolean)
      .some(value => String(value).toLowerCase().includes(text))
  )
  if (results.length === 0 && query.trim()) results.push(synthesizeFilm(query))
  return {
    provider: 'tmdb',
    query,
    page,
    totalPages: 1,
    totalResults: results.length,
    results,
  }
}

function mockDetail(tmdbId: number, mediaType: CatalogMediaType, region: string): CatalogDetail | null {
  const film =
    MOCK_FILMS.find(item => item.tmdbId === tmdbId && item.mediaType === mediaType) ??
    SYNTHESIZED_FILMS.get(catalogFilmId(tmdbId, mediaType))
  if (!film) return null
  return {
    ...film,
    externalIds: [{ provider: 'tmdb', value: String(tmdbId) }],
    cast: [{ id: 1, name: 'Blender Foundation', character: '制作' }],
    director: 'Blender Foundation',
    seasons: [],
    availability: [
      {
        providerId: 1,
        providerName: 'Blender 官方',
        offerType: 'free',
        region,
        url: 'https://www.blender.org/',
      },
    ],
    sourceNote: '官方平台观看信息，非内部可播放源',
  }
}

export async function searchTmdb(env: CatalogEnv, query: string, language: string | null, page: number, region: string | null): Promise<CatalogSearchResponse> {
  if (env.CATALOG_MOCK === '1') return mockSearch(query, page)
  const params = new URLSearchParams({
    query,
    language: normalizeLanguage(language),
    include_adult: 'false',
    page: String(page),
  })
  if (region) params.set('region', normalizeRegion(region, env))
  const data = await tmdbFetch<TmdbSearchResponse>(env, '/search/multi', params)
  const results = (data.results ?? [])
    .map(mapSearchItem)
    .filter((item): item is CatalogFilm => Boolean(item))
    // TMDB multi 偶尔会混进人物/关键词等非影视项（mediaType 不是 movie/tv），
    // 详情接口只认这两种，露出去就是一张点了必报错的红卡片，一律丢掉。
    .filter(item => item.mediaType === 'movie' || item.mediaType === 'tv')
  return {
    provider: 'tmdb',
    query,
    page: data.page ?? page,
    totalPages: data.total_pages ?? 0,
    totalResults: data.total_results ?? results.length,
    results,
  }
}

export async function trendingTmdb(
  env: CatalogEnv,
  language: string | null,
  page: number,
): Promise<CatalogTrendingResponse> {
  if (env.CATALOG_MOCK === '1') {
    return {
      provider: 'tmdb',
      page: 1,
      totalPages: 1,
      results: MOCK_FILMS,
    }
  }
  const params = new URLSearchParams({
    language: normalizeLanguage(language),
    page: String(page),
  })
  const data = await tmdbFetch<TmdbSearchResponse>(env, '/trending/movie/week', params)
  const results = (data.results ?? [])
    .map(item => mapSearchItem(item, 'movie'))
    .filter((item): item is CatalogFilm => Boolean(item))
  return {
    provider: 'tmdb',
    page: data.page ?? page,
    totalPages: data.total_pages ?? 0,
    results,
  }
}

/** 高分精选：全库高评分电影（评分≥8 的常客），用投票数门槛挡掉小众刷分片。 */
export async function topRatedTmdb(
  env: CatalogEnv,
  language: string | null,
  page: number,
): Promise<CatalogTrendingResponse> {
  if (env.CATALOG_MOCK === '1') {
    return {
      provider: 'tmdb',
      page: 1,
      totalPages: 1,
      results: [...MOCK_FILMS].sort((a, b) => (b.voteAverage ?? 0) - (a.voteAverage ?? 0)),
    }
  }
  const params = new URLSearchParams({
    language: normalizeLanguage(language),
    sort_by: 'vote_average.desc',
    'vote_count.gte': '500',
    include_adult: 'false',
    page: String(page),
  })
  const data = await tmdbFetch<TmdbSearchResponse>(env, '/discover/movie', params)
  const results = (data.results ?? [])
    .map(item => mapSearchItem(item, 'movie'))
    .filter((item): item is CatalogFilm => Boolean(item))
  return {
    provider: 'tmdb',
    page: data.page ?? page,
    totalPages: data.total_pages ?? 0,
    results,
  }
}

/** 按类型拉片：首页分类 chip 用，只放行白名单里的中文类型名。 */
export async function discoverTmdb(
  env: CatalogEnv,
  genre: string,
  language: string | null,
  page: number,
): Promise<CatalogTrendingResponse> {
  const genreId = GENRE_IDS[genre]
  if (!genreId) throw new CatalogError(400, 'invalid_query', '未知的影片类型')

  if (env.CATALOG_MOCK === '1') {
    return {
      provider: 'tmdb',
      page: 1,
      totalPages: 1,
      results: MOCK_FILMS.filter(film => film.genres?.includes(genre)),
    }
  }

  const params = new URLSearchParams({
    language: normalizeLanguage(language),
    sort_by: 'popularity.desc',
    with_genres: String(genreId),
    include_adult: 'false',
    page: String(page),
  })
  const data = await tmdbFetch<TmdbSearchResponse>(env, '/discover/movie', params)
  const results = (data.results ?? [])
    .map(item => mapSearchItem(item, 'movie'))
    .filter((item): item is CatalogFilm => Boolean(item))
  return {
    provider: 'tmdb',
    page: data.page ?? page,
    totalPages: data.total_pages ?? 0,
    results,
  }
}

export async function detailTmdb(env: CatalogEnv, tmdbId: number, mediaType: CatalogMediaType, language: string | null, region: string | null): Promise<CatalogDetail> {
  if (env.CATALOG_MOCK === '1') {
    const result = mockDetail(tmdbId, mediaType, normalizeRegion(region, env))
    if (!result) throw new CatalogError(404, 'not_found', '演示数据不存在')
    return result
  }
  const params = new URLSearchParams({
    language: normalizeLanguage(language),
    append_to_response: 'credits,external_ids,watch/providers,recommendations',
  })
  const data = await tmdbFetch<TmdbDetail>(env, `/${mediaType}/${tmdbId}`, params)
  return mapDetail(data, mediaType, normalizeRegion(region, env))
}

async function tmdbFetch<T>(env: CatalogEnv, path: string, params: URLSearchParams): Promise<T> {
  const apiKey = env.TMDB_API_KEY
  const bearer = env.TMDB_BEARER_TOKEN
  if (!apiKey && !bearer) {
    throw new CatalogError(503, 'provider_not_configured', 'TMDB 未配置：请在 Worker 环境设置 TMDB_API_KEY 或 TMDB_BEARER_TOKEN')
  }
  const base = (env.TMDB_API_BASE || 'https://api.themoviedb.org/3').replace(/\/$/, '')
  if (apiKey && !bearer) params.set('api_key', apiKey)
  const url = `${base}${path}?${params}`
  const headers: Record<string, string> = { accept: 'application/json' }
  if (bearer) headers.authorization = `Bearer ${bearer}`

  const response = await fetch(url, { headers })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new CatalogError(502, 'upstream_error', `TMDB 返回 HTTP ${response.status}${body ? `：${body.slice(0, 120)}` : ''}`)
  }
  try {
    return await response.json<T>()
  } catch {
    throw new CatalogError(502, 'invalid_response', 'TMDB 返回非 JSON 内容')
  }
}
