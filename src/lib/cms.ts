import type {
  CmsEpisodeRef,
  CmsFilmRef,
  CmsLineRef,
  Film,
  PlaybackSource,
} from './library'
import type { LinePath } from './line-probe'
import { buildLineEpisodeMeta, parseEpisodeDate, seriesPlayableEpisodeCount } from './episodes'
import { canonicalRatingFrom } from '../../shared/playback-rules'

/**
 * 苹果CMS（MacCMS v10）采集接口共享模型。
 *
 * 数据只来自各站 `/provide/vod/` 的 `ac=detail` JSON：vod_name / vod_year / vod_pic /
 * vod_play_from / vod_play_url，不解析播放页 HTML。播放地址解析规则：
 *   $$$ 分线路，# 分剧集，$ 分「集名」和「地址」；只保留 .m3u8。
 */

export type CmsEpisode = CmsEpisodeRef
export type CmsLine = CmsLineRef
export type CmsFilm = CmsFilmRef

export type CmsSourceStatus = {
  id: string
  name: string
  ok: boolean
  count: number
  error?: string
}

export type CmsSearchResponse = {
  query: string
  sources: CmsSourceStatus[]
  films: CmsFilm[]
}

/** 首页搜索用的轻量摘要：不带线路与签名代理，几十部片也只有几 KB。 */
export type CmsBrowseFilm = {
  key: string
  name: string
  year: string
  type: string
  remarks: string
  poster: string
  lineCount: number
  siteCount: number
  episodeCount: number
  /** 所有线路都来自 is_adult=1 的成人片源时为 true；只用于独立分区与标识。 */
  isAdult?: boolean
  /** 采集站给的评分（0-10）；只作为原始线索，禁止在推荐位冒名 TMDB/豆瓣评分。 */
  score?: number
  /** 以下为 TMDB 补齐后的可信元数据（P0-3 / P1-1）；旧缓存或无匹配时可能没有。 */
  genres?: string[]
  category?: '电影' | '剧集' | '综艺' | '动漫'
  moods?: string[]
  backdrop?: string
  overview?: string
  runtime?: number
  voteAverage?: number
  voteSource?: 'tmdb' | 'douban' | 'cms' | 'none'
  /** 已通过 TMDB 或豆瓣档案核对（首页推荐位只消费有这个标记的条目）。 */
  verifiedBy?: 'tmdb' | 'douban'
  tmdbId?: number
  tmdbMediaType?: 'movie' | 'tv'
  doubanId?: string
  /** 地区（由 TMDB 原语言推断，用于影牛式卡片副标题）。 */
  region?: string
  /** 识别前采集站原始片名：详情页查线路仍按它搜。 */
  sourceTitle?: string
  posterHd?: boolean
}

/** 首页识别接口的入参：只传片名/年份/集数，不传线路。 */
export type CmsRecognitionInput = {
  key: string
  name: string
  year: string
  episodeCount: number
  type?: string
  lineCount?: number
  siteCount?: number
}

export type CmsRecognition = {
  source: 'tmdb' | 'douban'
  tmdbId?: number
  tmdbMediaType?: 'movie' | 'tv'
  doubanId?: string
  poster?: string
  backdrop?: string
  overview?: string
  year?: number
  voteAverage?: number
  voteCount?: number
  genres?: string[]
  runtime?: number
  title?: string
  originalTitle?: string
  region?: string
}

export type CmsRecognizeResponse = {
  matches: Record<string, CmsRecognition>
  /** 本轮因上游配额/超时还没结论的 key；客户端再发一轮，不能当未收录。 */
  pending: string[]
}

export type CmsBrowseResponse = {
  query: string
  sources: CmsSourceStatus[]
  films: CmsBrowseFilm[]
  /** 成人条目单独分桶，默认折叠不展示；普通 films 不混入成人条目。 */
  adultFilms?: CmsBrowseFilm[]
}

/** 首页片单：films 是待 TMDB/豆瓣核对的候选，fallbackFilms 是未收录模板的原始池。 */
export type CmsHomeResponse = {
  updatedAt: number
  sources: CmsSourceStatus[]
  films: CmsBrowseFilm[]
  /** 已核对评分池（TMDB / 豆瓣真实评分 ≥ 7.0），不随采集站最新列表漂移消失。 */
  verifiedFilms?: CmsBrowseFilm[]
  fallbackFilms?: CmsBrowseFilm[]
  /** 前端完成识别后写入缓存的时间戳；服务端不返回，仅用于判断本地缓存可直接展示。 */
  recognizedAt?: number
  /** 成人条目单独分桶，默认折叠不展示；普通 films 不混入成人条目。 */
  adultFilms?: CmsBrowseFilm[]
}

export type CmsPlayable = {
  film: Film
  source: PlaybackSource
}

const API_BASE = (import.meta.env.VITE_CATALOG_API_BASE as string | undefined)?.replace(/\/$/, '') ?? '/api'
const SEARCH_TIMEOUT_MS = 20000

function apiUrl(path: string): string {
  return API_BASE.startsWith('http') ? `${API_BASE}${path}` : `${window.location.origin}${API_BASE}${path}`
}

/** 服务端给的相对代理地址补成绝对地址；已经是绝对地址就原样返回。 */
function absolute(path: string): string {
  if (/^https?:\/\//i.test(path)) return path
  const base = API_BASE.startsWith('http') ? new URL(API_BASE).origin : window.location.origin
  return `${base}${path}`
}

/** 站内 m3u8 代理地址：跨域、响应头、HTTPS 页面播 HTTP 流都由它兜住。 */
export function hlsProxyUrl(raw: string): string {
  return `${apiUrl('/hls')}?url=${encodeURIComponent(raw)}`
}

/**
 * 决定这一集怎么播：
 * - direct：先按原始地址直连；被源站拒（403 / 无 CORS）时播放器会改走代理重试一次；
 * - proxyOnly：http 流（页面是 https，必须走站内代理）；
 * - 老数据没有标记：https 一律先直连，http 走代理。
 */
export function episodeProxyUrl(episode: CmsEpisode): string {
  if (episode.direct) return episode.url
  if (episode.proxyOnly) return episode.proxy ? absolute(episode.proxy) : hlsProxyUrl(episode.url)
  if (episode.url.startsWith('https://')) return episode.url
  return episode.proxy ? absolute(episode.proxy) : hlsProxyUrl(episode.url)
}

async function requestCms<T>(params: URLSearchParams, signal?: AbortSignal, path = '/cms/search'): Promise<T> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })

  try {
    const query = params.toString()
    const response = await fetch(`${apiUrl(path)}${query ? `?${query}` : ''}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    })
    const text = await response.text()
    let body: unknown = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      throw new Error('片源接口返回了非 JSON 内容')
    }
    if (!response.ok) {
      const message = (body as { error?: string } | null)?.error
      throw new Error(message || `片源接口请求失败（HTTP ${response.status}）`)
    }
    return body as T
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw new Error('片源接口超时')
    throw error instanceof Error ? error : new Error('片源接口请求失败')
  } finally {
    window.clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

export async function searchCms(query: string, signal?: AbortSignal, options: { fresh?: boolean } = {}): Promise<CmsSearchResponse> {
  const wd = query.trim()
  if (!wd) throw new Error('请输入片名')
  const params = new URLSearchParams({ wd })
  if (options.fresh) params.set('fresh', '1')
  return requestCms<CmsSearchResponse>(params, signal)
}

/** 首页搜索走摘要模式：一次搜索几十部片，响应只有几 KB，点进详情再按片名拉完整线路。 */
export async function browseCms(query: string, signal?: AbortSignal): Promise<CmsBrowseResponse> {
  const wd = query.trim()
  if (!wd) throw new Error('请输入片名')
  return requestCms<CmsBrowseResponse>(new URLSearchParams({ wd, compact: '1' }), signal)
}

/** 首页可播片单缓存：按上海自然日固定一份快照，刷新不重拉、不覆盖当天已识别的片单。 */
const HOME_CACHE_KEY = 'only-us-cms-home-v12'
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
function shanghaiDayKey(now = Date.now()): string {
  return new Date(now + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}
let homeMemoryCache: { day: string; value: CmsHomeResponse } | null = null

export function readCachedCmsHome(): CmsHomeResponse | null {
  const today = shanghaiDayKey()
  if (homeMemoryCache && homeMemoryCache.day === today) return homeMemoryCache.value
  try {
    const raw = window.localStorage.getItem(HOME_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { at?: number; value?: CmsHomeResponse }
    if (!parsed?.at || !parsed.value || !Array.isArray(parsed.value.films) || typeof parsed.value.recognizedAt !== 'number') return null
    if (shanghaiDayKey(parsed.at) !== today) return null
    homeMemoryCache = { day: today, value: parsed.value }
    return parsed.value
  } catch {
    return null
  }
}

export function writeCachedCmsHome(value: CmsHomeResponse): void {
  const at = Date.now()
  homeMemoryCache = { day: shanghaiDayKey(at), value }
  try {
    window.localStorage.setItem(HOME_CACHE_KEY, JSON.stringify({ at, value }))
  } catch {
    // 隐私模式/配额满：只留内存缓存
  }
}

/**
 * 1.9.26 首包快照：index.html 内联的首页快照（生产构建注入）。
 * 首次访问/当天无本地缓存时先用它立即出卡片，后台再刷新 /cms/home + 识别并覆盖为当日结果。
 */
export function readFirstPacketCmsHome(): CmsHomeResponse | null {
  if (typeof document === 'undefined') return null
  try {
    const el = document.getElementById('only-us-home-snapshot')
    if (!el?.textContent) return null
    const value = JSON.parse(el.textContent) as CmsHomeResponse | null
    if (!value || !Array.isArray(value.films) || value.films.length === 0) return null
    return {
      ...value,
      recognizedAt: typeof value.recognizedAt === 'number' ? value.recognizedAt : 0,
    }
  } catch {
    return null
  }
}

/** 首页候选片单：服务端返回待识别的影视剧候选和未收录兜底池，不写缓存（等识别完再写最终结果）。 */
export async function browseCmsHome(signal?: AbortSignal): Promise<CmsHomeResponse> {
  return requestCms<CmsHomeResponse>(new URLSearchParams(), signal, '/cms/home')
}

/** 批量用 TMDB / 豆瓣核对候选片身份；单次最多 48 部，返回命中与未查完的 pending。 */
export async function recognizeCmsFilms(items: CmsRecognitionInput[], signal?: AbortSignal): Promise<CmsRecognizeResponse> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), 30000)
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const response = await fetch(apiUrl('/cms/recognize'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ items }),
      signal: controller.signal,
    })
    const text = await response.text()
    let body: unknown = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      throw new Error('识别接口返回了非 JSON 内容')
    }
    if (!response.ok) {
      const message = (body as { error?: string } | null)?.error
      throw new Error(message || `识别接口请求失败（HTTP ${response.status}）`)
    }
    const parsed = body as CmsRecognizeResponse | null
    return {
      matches: parsed?.matches && typeof parsed.matches === 'object' ? parsed.matches : {},
      pending: Array.isArray(parsed?.pending) ? parsed.pending : [],
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw new Error('识别接口超时')
    throw error instanceof Error ? error : new Error('识别接口请求失败')
  } finally {
    window.clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

const STANDARD_CMS_GENRES = new Set(['动作', '喜剧', '科幻', '剧情', '爱情', '悬疑', '动画', '奇幻', '冒险', '犯罪', '惊悚', '恐怖', '战争', '家庭', '历史', '音乐', '纪录片'])

function splitGenre(raw: string): string[] {
  if (raw === '动作冒险') return ['动作', '冒险']
  if (raw === '科幻奇幻') return ['科幻', '奇幻']
  return STANDARD_CMS_GENRES.has(raw) ? [raw] : []
}

/** 把 `/api/cms/recognize` 的命中资料合进采集条目；只信 TMDB/豆瓣评分，不保留采集站 score。 */
export function applyCmsRecognition(film: CmsBrowseFilm, match: CmsRecognition): CmsBrowseFilm {
  const genres = Array.from(new Set([...(match.genres ?? []).flatMap(splitGenre), ...(match.genres ?? []).filter(name => STANDARD_CMS_GENRES.has(name))]))
  const mediaType = match.tmdbMediaType ?? (film.episodeCount > 1 ? 'tv' : 'movie')
  const category: CmsBrowseFilm['category'] =
    genres.some(name => ['真人秀', '脱口秀', '新闻'].includes(name))
      ? '综艺'
      : genres.includes('动画') || /动漫|动画|番剧|漫剧/.test(film.type)
        ? '动漫'
        : mediaType === 'movie'
          ? '电影'
          : '剧集'
  const { score: _rawScore, ...rest } = film
  void _rawScore
  const rating = canonicalRatingFrom({
    voteAverage: match.voteAverage,
    voteSource: match.source,
    voteCount: match.voteCount,
  })
  return {
    ...rest,
    sourceTitle: film.sourceTitle || film.name,
    name: match.title || film.name,
    year: match.year ? String(match.year) : film.year,
    poster: match.poster || film.poster,
    ...(match.backdrop ? { backdrop: match.backdrop } : {}),
    ...(match.overview ? { overview: match.overview } : {}),
    genres: genres.length > 0 ? genres : film.genres,
    category,
    ...(match.runtime ? { runtime: match.runtime } : {}),
    ...(rating
      ? { voteAverage: rating.value, voteSource: rating.source }
      : { voteSource: 'none' as const }),
    verifiedBy: match.source,
    ...(match.tmdbId ? { tmdbId: match.tmdbId } : {}),
    ...(match.tmdbMediaType ? { tmdbMediaType: match.tmdbMediaType } : {}),
    ...(match.doubanId ? { doubanId: match.doubanId } : {}),
    ...(match.region ? { region: match.region } : {}),
    posterHd: Boolean(match.poster),
  }
}

/** 集名归一化：第01集 / 第1集 / 01 视为同一集；「第1-20集」不参与单集匹配。 */
export function episodeKey(name: string): string {
  const date = parseEpisodeDate(name)
  if (date) return `date:${date.dateKey}`
  const digits = name.match(/\d+/g)
  if (digits?.length) return digits.map(item => String(Number(item))).join('-')
  return name.replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）[\]【】_/|]+/g, '').toLowerCase()
}

/** 进 ID 用的集标识：有数字用数字，没有就哈希，保证两端算出来一致。 */
export function episodeId(name: string): string {
  const digits = name.match(/\d+/g)
  if (digits?.length) return digits.map(item => String(Number(item))).join('-')
  const text = episodeKey(name)
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0
  return `x${hash.toString(36)}`
}

/** 影片 ID 带集标识，换集不会串进度，也不怕线路顺序变化。 */
export function cmsFilmId(filmKey: string, episodeName: string): string {
  return `cms-${filmKey}-${episodeId(episodeName)}`
}

export function parseCmsFilmId(id: string): { key: string; episode: string } | null {
  const match = /^cms-([a-z0-9]+)-(.+)$/.exec(id)
  return match ? { key: match[1], episode: match[2] } : null
}

/** 片源 ID 里带着线路名和线路内序号，房间页据此知道现在播的是哪条线。 */
export function parseCmsSourceId(id: string): { lineId: string; index: number } | null {
  const match = /^cms-(.+)-e(\d+)$/.exec(id)
  return match ? { lineId: match[1], index: Number(match[2]) - 1 } : null
}

/**
 * 跨线路找同一集：先按归一的集名，再按完全同名，最后只在两条线集数一致时按序号兜底。
 * 返回 -1 表示这条线没有这一集（打包方式不同），调用方直接把整条线下掉。
 */
export function alignLineIndex(line: CmsLine, reference: CmsLine, referenceIndex: number): number {
  const target = reference.episodes[referenceIndex]
  if (!target) return -1

  const key = episodeKey(target.name)
  const byKey = line.episodes.findIndex(item => episodeKey(item.name) === key)
  if (byKey >= 0) return byKey

  const exact = line.episodes.findIndex(item => item.name.trim() === target.name.trim())
  if (exact >= 0) return exact

  if (line.episodes.length > 0 && line.episodes.length === reference.episodes.length) return referenceIndex
  return -1
}

export type CmsLineOption = {
  line: CmsLine
  index: number
}

/** 某一条线里所有能对齐到「reference 第 referenceIndex 集」的线路，用于线路下拉。同名线路只留第一条，避免重复镜像占满 chips。 */
export function cmsLineOptions(film: CmsFilm, reference: CmsLine, referenceIndex: number): CmsLineOption[] {
  const seenNames = new Set<string>()
  return film.lines
    .map(line => ({ line, index: alignLineIndex(line, reference, referenceIndex) }))
    .filter(option => option.index >= 0)
    .filter(option => {
      const name = option.line.sourceName
      if (seenNames.has(name)) return false
      seenNames.add(name)
      return true
    })
}

/** 在整部片的索引里按集标识找一条能播的线路。 */
export function findCmsEpisode(film: CmsFilm, id: string): CmsLineOption | null {
  for (const line of film.lines) {
    const index = line.episodes.findIndex(item => episodeId(item.name) === id)
    if (index >= 0) return { line, index }
  }
  return null
}

/**
 * 把「一部片 + 一条线路 + 一集」变成可播放的 Film。
 *
 * 同一集在每条对齐得上的线上各生成一个源：默认源是选中的线路，其余线路按原顺序排在后面。
 * 对不上的线路（例如别的站把 20 集打成一个文件）整体跳过，不会把不同剧情当成同一集。
 *
 * preferProxy：本机测速已确认这条线直连被拦、必须走站内代理时，首播直接走代理，
 * 省掉一次注定失败的直连请求；直连仍保留在 directUrl 里作为回退。
 */
export function buildCmsPlayable(
  film: CmsFilm,
  lineId: string,
  episodeIndex: number,
  options: { preferProxy?: boolean } = {},
): CmsPlayable | null {
  const reference = film.lines.find(line => line.id === lineId) ?? film.lines[0]
  const target = reference?.episodes[episodeIndex]
  if (!reference || !target) return null

  const now = Date.now()
  const filmId = cmsFilmId(film.key, target.name)
  const ordered = [reference, ...film.lines.filter(line => line.id !== reference.id)]
  const sources: PlaybackSource[] = []

  for (const line of ordered) {
    const index = line.id === reference.id ? episodeIndex : alignLineIndex(line, reference, episodeIndex)
    if (index < 0) continue
    const episode = line.episodes[index]
    if (!episode) continue
    const proxyUrl = episode.proxy ? absolute(episode.proxy) : undefined
    // 只让用户选中的那条线直接走代理（测速已确认它直连被拦）；换线候选保持直连优先，各自测过再说。
    const startOnProxy = Boolean(options.preferProxy && line.id === reference.id && proxyUrl && !episode.proxyOnly)
    const url = startOnProxy ? proxyUrl ?? episodeProxyUrl(episode) : episodeProxyUrl(episode)
    const route: LinePath = /\/api\/hls(?:\?|$)/.test(url) ? 'proxy' : 'direct'
    sources.push({
      id: `cms-${line.id}-e${index + 1}`,
      filmId,
      // 名字给人看：站名 + 集名。`from` 是采集站内部标识，塞进来只会让播放器出现看不懂的串。
      name: `${line.sourceName} · ${episode.name}`,
      url,
      proxyUrl,
      // 当前就在代理上时记下原始直连地址：站内代理的出口 IP 更容易被源站风控，
      // 代理被拒时播放器可以回退直连。
      directUrl: route === 'proxy' && episode.url !== url ? episode.url : undefined,
      route,
      type: 'hls',
      priority: sources.length,
      createdAt: now,
      updatedAt: now,
      lastCheckStatus: 'unknown',
    })
  }

  const source = sources[0]
  if (!source) return null

  return {
    film: {
      id: filmId,
      title: film.name,
      // 集名、类型、备注经常是同一个词（如「预告片 · 2026 · 预告片 · 预告片」），去重后再拼。
      subtitle: [...new Set([target.name, film.year, film.type, film.remarks].filter(Boolean))].join(' · '),
      url: source.url,
      license: '苹果CMS 聚合',
      note: `${sources.length}/${film.lines.length} 条线路 · 本线 ${buildLineEpisodeMeta(reference).mainCount} 集 / 全剧 ${seriesPlayableEpisodeCount(film.lines)} 集`,
      tone: ['var(--accent-violet)', 'var(--info)'],
      poster: film.poster || undefined,
      sources,
      defaultSourceId: source.id,
      createdAt: now,
      updatedAt: now,
      cms: film,
      cmsEpisode: { lineId: reference.id, index: episodeIndex, name: target.name },
    },
    source,
  }
}
