import type {
  CmsEpisodeRef,
  CmsFilmRef,
  CmsLineRef,
  Film,
  PlaybackSource,
} from './library'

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

export async function searchCms(query: string, signal?: AbortSignal, options: { fresh?: boolean } = {}): Promise<CmsSearchResponse> {
  const wd = query.trim()
  if (!wd) throw new Error('请输入片名')

  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })

  try {
    const params = new URLSearchParams({ wd })
    if (options.fresh) params.set('fresh', '1')
    const response = await fetch(`${apiUrl('/cms/search')}?${params}`, {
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
    return body as CmsSearchResponse
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw new Error('片源接口超时')
    throw error instanceof Error ? error : new Error('片源接口请求失败')
  } finally {
    window.clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

/** 集名归一化：第01集 / 第1集 / 01 视为同一集；「第1-20集」不参与单集匹配。 */
export function episodeKey(name: string): string {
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
 */
export function buildCmsPlayable(film: CmsFilm, lineId: string, episodeIndex: number): CmsPlayable | null {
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
    sources.push({
      id: `cms-${line.id}-e${index + 1}`,
      filmId,
      // 名字给人看：站名 + 集名。`from` 是采集站内部标识，塞进来只会让播放器出现看不懂的串。
      name: `${line.sourceName} · ${episode.name}`,
      url: episodeProxyUrl(episode),
      proxyUrl: episode.proxy ? absolute(episode.proxy) : undefined,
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
      note: `${sources.length}/${film.lines.length} 条线路 · ${reference.episodes.length} 集`,
      tone: ['#8b7cff', '#5b8def'],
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
