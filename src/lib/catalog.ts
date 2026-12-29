import type { Film, FilmExternalId, PlaybackSource } from './library'
import { sourcesOf } from './library'

/**
 * 影视元数据目录（TMDB / 聚合 API）的前端共享模型。
 *
 * 说明：这里只放「元数据 + 本机可播源匹配」，不代理、不缓存第三方视频流。
 * 目录数据由 Cloudflare Pages Functions 的 /api/catalog/* 返回，见 functions/lib/tmdb.ts。
 */

export type CatalogMediaType = 'movie' | 'tv'

export type CatalogProvider = 'tmdb' | 'cms'

export type CatalogOfferType = 'flatrate' | 'free' | 'ads' | 'rent' | 'buy'

export type CatalogCastMember = {
  id: number
  name: string
  character?: string
  profile?: string
}

export type CatalogSeason = {
  id: number
  name: string
  seasonNumber: number
  episodeCount: number
  poster?: string
  airDate?: string
}

export type CatalogProviderOffer = {
  providerId: number
  providerName: string
  logo?: string
  offerType: CatalogOfferType
  region: string
  url?: string
}

export type CatalogFilm = {
  id: string
  provider: CatalogProvider
  tmdbId: number
  mediaType: CatalogMediaType
  title: string
  originalTitle?: string
  year?: number
  overview?: string
  poster?: string
  backdrop?: string
  genres?: string[]
  runtime?: number
  voteAverage?: number
  externalIds?: FilmExternalId[]
  /** 在线片源里属于 18+ 专区的条目：详情页用独立标识提示，不影响普通影视资料。 */
  isAdult?: boolean
  /** 由本机片库匹配出来的可播源，只在前端计算，不进入 API 响应。 */
  localSources?: PlaybackSource[]
  /** 采集站可播条目的分类与元数据来源（前端首页/分类用）。 */
  category?: '电影' | '剧集' | '综艺' | '动漫'
  moods?: string[]
  voteSource?: 'tmdb' | 'douban' | 'cms' | 'none'
  /** 首页 CMS 条目已通过 TMDB / 豆瓣核对的来源；未收录模板里的条目不设置。 */
  verifiedBy?: 'tmdb' | 'douban'
  /** 采集站原始类型名（影牛式副标题「年份 · 类型」用）。 */
  rawType?: string
  /** 采集站原始片名（识别后标题换成 TMDB/豆瓣名，查线路仍回原始片名）。 */
  sourceTitle?: string
  /** 地区（TMDB 原语言推断）。 */
  region?: string
  posterHd?: boolean
  lineCount?: number
  /** 采集站条目的总集数（首页卡片决策信息用）。 */
  episodeCount?: number
}

export type CatalogDetail = CatalogFilm & {
  tagline?: string
  region?: string
  releaseDate?: string
  cast?: CatalogCastMember[]
  director?: string
  seasons?: CatalogSeason[]
  availability?: CatalogProviderOffer[]
  sourceNote?: string
  recommendations?: CatalogFilm[]
}

export type CatalogSearchResponse = {
  provider: CatalogProvider
  query: string
  page: number
  totalPages: number
  totalResults: number
  results: CatalogFilm[]
}

export type CatalogTrendingResponse = {
  provider: CatalogProvider
  page: number
  totalPages: number
  results: CatalogFilm[]
}

export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p'

const TMDB_IMAGE_WIDTHS: Record<string, number> = {
  w185: 185,
  w342: 342,
  w500: 500,
  w780: 780,
}

/** 把 TMDB 的图片路径补成完整 URL；已经是完整 URL 时原样返回。 */
export function tmdbImage(path: string | undefined, size = 'w500'): string | undefined {
  if (!path) return undefined
  if (/^https?:\/\//i.test(path)) return path
  return `${TMDB_IMAGE_BASE}/${size}${path.startsWith('/') ? path : `/${path}`}`
}

/** 把 TMDB 图片 URL 换成一整套 `srcset`；非 TMDB 地址不生成 srcset。 */
export function tmdbImageSet(value: string | undefined, sizes: string[] = ['w342', 'w500', 'w780']): string | undefined {
  if (!value) return undefined
  const match = value.match(/^(https:\/\/image\.tmdb\.org\/t\/p\/)[^/]+(\/.+)$/)
  if (!match) return undefined
  return sizes
    .map(size => `${match[1]}${size}${match[2]} ${TMDB_IMAGE_WIDTHS[size] ?? size}w`)
    .join(', ')
}

export function catalogFilmId(tmdbId: number, mediaType: CatalogMediaType): string {
  return `tmdb-${mediaType}-${tmdbId}`
}

const TONES: Array<[string, string]> = [
  ['var(--accent-violet)', 'var(--info)'],
  ['var(--accent-2)', 'var(--info)'],
  ['var(--gold)', 'var(--primary)'],
  ['var(--ok)', 'var(--accent-2)'],
  ['var(--danger)', 'var(--accent-violet)'],
]

function toneForId(id: string): [string, string] {
  let hash = 0
  for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0
  return TONES[hash % TONES.length]
}

/** 标题归一化：忽略空格、标点、全半角差异，用于「本机片库」和目录的模糊匹配。 */
function normalizeTitle(value: string): string {
  return value.toLocaleLowerCase().replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）[\]【】]/g, '')
}

/** 同一部片有多个本机副本时，M3U > 有 TMDB id > 其他。 */
function sourceRank(film: Film): number {
  if (film.sources?.some(source => source.provider === 'm3u')) return 2
  return Number(Boolean(film.tmdbId))
}

function matchingFilms(item: CatalogFilm, films: Film[]): Film[] {
  const sameType = (film: Film) => !film.mediaType || film.mediaType === item.mediaType

  const byId = films.filter(film =>
    sameType(film)
      ? film.tmdbId === item.tmdbId ||
        film.externalIds?.some(external => external.provider === 'tmdb' && external.value === String(item.tmdbId))
      : false,
  )

  const title = normalizeTitle(item.title)
  const originalTitle = item.originalTitle ? normalizeTitle(item.originalTitle) : ''

  const byTitle = films.filter(film => {
    if (!sameType(film)) return false
    if (film.year && item.year && film.year !== item.year) return false
    const filmTitle = normalizeTitle(film.title)
    const filmOriginal = film.originalTitle ? normalizeTitle(film.originalTitle) : ''
    return filmTitle === title || Boolean(originalTitle && (filmTitle === originalTitle || filmOriginal === originalTitle))
  })

  const unique = new Map<string, Film>()
  for (const film of [...byId, ...byTitle]) unique.set(film.id, film)
  return [...unique.values()].sort((a, b) => sourceRank(b) - sourceRank(a))
}

/** 目录条目对应的本机影片（第一个匹配项），用于「播放」按钮。 */
export function findLocalFilm(item: CatalogFilm, films: Film[]): Film | undefined {
  return matchingFilms(item, films)[0]
}

/** 把匹配到的本机影片的播放源去重合并到目录条目上，供详情页「本机片源」列表使用。 */
export function attachLocalSources<T extends CatalogFilm>(item: T, films: Film[]): T & { localSources?: PlaybackSource[] } {
  const matches = matchingFilms(item, films)
  if (matches.length === 0) return item

  const seen = new Set<string>()
  const localSources: PlaybackSource[] = []
  for (const film of matches) {
    for (const source of sourcesOf(film)) {
      const key = `${source.id}:${source.url}`
      if (seen.has(key)) continue
      seen.add(key)
      localSources.push(source)
    }
  }

  localSources.sort((a, b) => {
    const rank = (source: PlaybackSource) => (source.provider === 'm3u' ? 2 : 1)
    return rank(b) - rank(a) || a.priority - b.priority
  })

  return { ...item, localSources }
}

export function catalogSourceLabel(item: CatalogFilm): string {
  const count = item.localSources?.length ?? 0
  return count > 0 ? `${count} 个片源` : '暂无播放源'
}

/** 目录条目 → 本机 Film 模型；没有播放源时不生成可播放的 source。 */
export function catalogToFilm(item: CatalogFilm, source?: PlaybackSource): Film {
  const year = item.year ? String(item.year) : ''
  const kind = item.mediaType === 'tv' ? '剧集' : '电影'
  const externalIds: FilmExternalId[] = item.externalIds ?? [{ provider: 'tmdb', value: String(item.tmdbId) }]

  return {
    id: item.id,
    title: item.title,
    subtitle: [year, kind].filter(Boolean).join(' · ') || 'TMDB 影片',
    url: source?.url ?? '',
    license: source ? '媒体库' : 'TMDB 元数据',
    note: source ? '已匹配播放源' : '尚未添加播放源',
    tone: toneForId(item.id),
    poster: item.poster,
    sources: source ? [source] : [],
    defaultSourceId: source?.id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    tmdbId: item.tmdbId,
    mediaType: item.mediaType,
    originalTitle: item.originalTitle,
    year: item.year,
    overview: item.overview,
    backdrop: item.backdrop,
    genres: item.genres,
    runtime: item.runtime,
    voteAverage: item.voteAverage,
    externalIds,
  }
}
