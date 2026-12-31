import { lastLineOf } from './last-line'
import { cmsLineIdOf, isLineBad, isLineLocked, lineSpeedLabel, type LinePath } from './line-probe'
import { lineCleanlinessOf } from './line-cleanliness'

export type SourceKind = 'auto' | 'mp4' | 'hls'

export type SourceCheckStatus = 'unknown' | 'ok' | 'failed'

export type SourceProvider = 'manual' | 'm3u' | 'tmdb'

export type FilmExternalId = {
  provider: 'tmdb' | 'imdb' | 'tvdb'
  value: string
}

export type PlaybackSource = {
  id: string
  filmId: string
  name: string
  url: string
  /** 直连地址被源站拒绝时，播放器改走这个代理地址重试。 */
  proxyUrl?: string
  /** 当前 url 是代理地址时，这里存原始直连地址：代理被拒后回退直连用。 */
  directUrl?: string
  /** 当前 url 实际走的路径（直连 / 站内代理），用于测速对齐和遥测。 */
  route?: LinePath
  type: SourceKind
  priority: number
  favorite?: boolean
  createdAt: number
  updatedAt: number
  lastCheckedAt?: number
  lastCheckStatus?: SourceCheckStatus
  lastFailureStage?: string
  lastFailureReason?: string
  /** 来源适配器；manual 是用户直链。 */
  provider?: SourceProvider
  /** direct 直接媒体；external 是官方平台跳转，不进入播放器。 */
  kind?: 'direct' | 'external'
  quality?: string
  /** 仅记录片源自带的硬字幕/内嵌字幕；播放器当前不做外挂字幕切换。 */
  subtitle?: string
  requiresAuth?: boolean
  providerItemId?: string
  providerSourceId?: string
  season?: number
  episode?: number
}

export type FilmSource = PlaybackSource

/** 苹果CMS 聚合片源的一集：url 是采集站原始 m3u8，proxy 是站内签名代理地址。 */
export type CmsEpisodeRef = {
  name: string
  url: string
  proxy?: string
  /** 源站允许浏览器直连（带 CORS 头）时为 true，播放器直接用 url，不走代理。 */
  direct?: boolean
  /** 源站没有 CORS 或本身是 http 流，只能走站内代理。 */
  proxyOnly?: boolean
}

export type CmsLineRef = {
  id: string
  sourceId: string
  sourceName: string
  from: string
  /** 来自 is_adult=1 的成人采集站：用于把成人片源与普通片源在展示层彻底分开。 */
  isAdult?: boolean
  episodes: CmsEpisodeRef[]
}

/** 一部聚合片的完整线路/剧集索引，存进影片记录，房间页才有得切。 */
export type CmsFilmRef = {
  key: string
  name: string
  year: string
  type: string
  remarks: string
  poster: string
  /** 所有线路都来自 is_adult=1 的成人采集站。 */
  isAdult?: boolean
  lines: CmsLineRef[]
}

export type CmsEpisodeRefInfo = {
  lineId: string
  index: number
  name: string
}

export type Film = {
  id: string
  title: string
  subtitle: string
  url: string
  license: string
  note: string
  tone: [string, string]
  poster?: string
  sources?: PlaybackSource[]
  defaultSourceId?: string
  favorite?: boolean
  createdAt?: number
  updatedAt?: number
  tmdbId?: number
  mediaType?: 'movie' | 'tv'
  originalTitle?: string
  year?: number
  overview?: string
  backdrop?: string
  genres?: string[]
  runtime?: number
  /** TMDB 评分（0-10），只有目录导入的片有；采集站条目没有。 */
  voteAverage?: number
  externalIds?: FilmExternalId[]
  /** 苹果CMS 聚合片的完整索引；只有在线片源才有。 */
  cms?: CmsFilmRef
  /** 当前播放的是哪条线路的第几集（索引相对该线路）。 */
  cmsEpisode?: CmsEpisodeRefInfo
}

/**
 * 内置片库只放可公开分发/明确授权的片源：
 * - Big Buck Bunny / Sintel：Blender Foundation，CC BY 3.0
 * - test-videos.co.uk：公开测试素材（Big Buck Bunny，CC BY 3.0）
 * - Pexels：Pexels License（免费商用，无需署名）
 */
const DEMO_BASE: Array<Omit<Film, 'sources'>> = [
  {
    id: 'big-buck-bunny',
    title: 'Big Buck Bunny',
    subtitle: 'Blender 开源动画 · 三个可用片源',
    url: 'https://cdn.jsdelivr.net/gh/mediaelement/mediaelement-files@master/big_buck_bunny.mp4',
    license: 'CC BY 3.0',
    note: '动画 / 喜剧',
    tone: ['var(--gold)', 'var(--primary)'],
    poster: 'https://cdn.jsdelivr.net/gh/mediaelement/mediaelement-files@master/big_buck_bunny.jpg',
  },
  {
    id: 'sintel-trailer',
    title: 'Sintel',
    subtitle: 'Blender 开源动画 · 官方预告',
    url: 'https://media.w3.org/2010/05/sintel/trailer.mp4',
    license: 'CC BY 3.0',
    note: '奇幻 / 短片',
    tone: ['var(--info)', 'var(--accent-violet)'],
    poster: 'https://media.w3.org/2010/05/sintel/poster.png',
  },
  {
    id: 'pexels-3571264',
    title: 'Pexels 影像素材',
    subtitle: '免费实拍素材 · 可直接播放',
    url: 'https://videos.pexels.com/video-files/3571264/3571264-hd_1920_1080_30fps.mp4',
    license: 'Pexels License',
    note: '实拍 / 氛围',
    tone: ['var(--accent-2)', 'var(--info)'],
    poster: 'https://images.pexels.com/videos/3571264/free-video-3571264.jpg',
  },
  {
    id: 'tears-of-steel-hls',
    title: 'Tears of Steel',
    subtitle: 'Blender 开源电影 · 完整版 12 分钟 · HLS',
    url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8',
    license: 'CC BY 3.0',
    note: '科幻 / 完整短片',
    tone: ['var(--danger)', 'var(--accent-violet)'],
    poster: 'https://media.w3.org/2010/05/sintel/poster.png',
  },
  {
    id: 'blender-channel-live',
    title: 'Blender 开源电影频道',
    subtitle: '24 小时轮播 · HLS 直播',
    url: 'https://ireplay.tv/test/hd_blender.m3u8',
    license: 'CC BY 3.0',
    note: '直播 / 轮播',
    tone: ['var(--info)', 'var(--accent-2)'],
    poster: 'https://media.w3.org/2010/05/bunny/poster.png',
  },
]

const DEMO_EXTRA_SOURCES: Record<string, Array<{ name: string; url: string }>> = {
  'big-buck-bunny': [
    {
      name: '1080p 10 秒 MP4',
      url: 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/1080/Big_Buck_Bunny_1080_10s_1MB.mp4',
    },
    {
      name: '多码率 HLS',
      url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    },
  ],
}

export function inferSourceKind(url: string): SourceKind {
  if (/\.m3u8(?:[?#]|$)/i.test(url)) return 'hls'
  if (/\.mp4(?:[?#]|$)/i.test(url)) return 'mp4'
  return 'auto'
}

function builtinSources(film: Omit<Film, 'sources'>): FilmSource[] {
  const now = Date.UTC(2026, 0, 1)
  const rows = [
    { name: '默认源', url: film.url },
    ...(DEMO_EXTRA_SOURCES[film.id] ?? []),
  ]
  return rows.map((row, index) => ({
    id: index === 0 ? `builtin-${film.id}` : `builtin-${film.id}-${index}`,
    filmId: film.id,
    name: row.name,
    url: row.url,
    type: inferSourceKind(row.url),
    priority: index,
    createdAt: now,
    updatedAt: now,
    lastCheckStatus: 'ok',
  }))
}

export const DEMO_FILMS: Film[] = DEMO_BASE.map(film => ({
  ...film,
  sources: builtinSources(film),
  defaultSourceId: `builtin-${film.id}`,
  createdAt: Date.UTC(2026, 0, 1),
  updatedAt: Date.UTC(2026, 0, 1),
}))

export function sourcesOf(film: Film): FilmSource[] {
  if (film.sources?.length) return film.sources.toSorted((a, b) => a.priority - b.priority)
  const now = film.createdAt ?? Date.now()
  return [
    {
      id: `default-${film.id}`,
      filmId: film.id,
      name: '默认源',
      url: film.url,
      type: inferSourceKind(film.url),
      priority: 0,
      createdAt: now,
      updatedAt: now,
      lastCheckStatus: 'unknown',
    },
  ]
}

export function sourceUsableOnThisDevice(source: PlaybackSource): boolean {
  if (source.lastCheckStatus === 'failed') return false
  const lineId = cmsLineIdOf(source.id)
  if (!lineId) return true
  if (isLineLocked(lineId) || isLineBad(lineId)) return false
  const label = lineSpeedLabel(lineId)
  return label?.tone !== 'bad' && label?.tone !== 'locked'
}

function isCleanDefaultSource(source: PlaybackSource, titleName?: string): boolean {
  const lineId = cmsLineIdOf(source.id)
  if (!lineId) return true
  return lineCleanlinessOf(lineId, source.name.split(' · ')[0], titleName) === 'clean'
}

export function defaultSource(film: Film): FilmSource | undefined {
  const list = sourcesOf(film)
  // 默认线路优先「已验证·画面干净」且本机健康（未锁定/未判坏）；没有已验证干净的线时才退回可用线，
  // 由开播前线路确认弹窗让用户选「换线 / 继续」，绝不静默把未抽检/水印线当默认。
  const usable = list.filter(sourceUsableOnThisDevice)
  const cleanUsable = usable.filter(source => isCleanDefaultSource(source, film.title))
  const preferredPool = cleanUsable.length > 0 ? cleanUsable : usable
  // 上次在这台设备真出过帧的线路优先，但必须先过健康/锁定检查：
  // 记住的线后来被源站拒过，就不能每次都从死线开始赌。
  const remembered = lastLineOf(film.id)
  const hit = remembered ? preferredPool.find(source => source.id === remembered) : undefined
  if (hit) return hit
  const configured = preferredPool.find(source => source.id === film.defaultSourceId)
  if (configured) return configured
  return preferredPool[0] ?? list.find(source => source.id === film.defaultSourceId) ?? list[0]
}

export function filmUrl(film: Film): string {
  return defaultSource(film)?.url ?? film.url
}
