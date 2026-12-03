import type {
  CmsEpisode,
  CmsFilm,
  CmsLine,
  CmsSearchResponse,
  CmsSourceStatus,
} from '../../src/lib/cms'
import { createSigner, type HlsEnv, type HlsSigner } from './hls'
import type { RoomEnv } from './room'
import cmsSources from './cms-sources.json'

/**
 * 苹果CMS 采集站聚合（Pages Functions 侧）。
 *
 * 只请求各站 `ac=detail` 的 JSON 接口，取 vod_name / vod_year / vod_pic /
 * vod_play_from / vod_play_url；多源并行、单源超时隔离、保留来源标识、同名去重。
 */

export type CmsSourceConfig = {
  id: string
  name: string
  api: string
}

/** 采集站清单兜底种子：D1 不可用或为空时回退到打包的 cms-sources.json，绝不因后台挂而搜不了片。 */
export const CMS_SOURCES: CmsSourceConfig[] = cmsSources as CmsSourceConfig[]

const SOURCES_TTL_MS = 10_000
let sourcesCache: { at: number; rows: CmsSourceConfig[] } | null = null

/**
 * 运行时源站清单：优先读 D1（后台增删改启停即时生效），~10s isolate 内缓存省每次搜索一次读。
 * D1 异常 / 表为空 → 回退打包 JSON。只取 enabled=1，按 sort 排序。
 */
export async function loadSources(env: RoomEnv): Promise<CmsSourceConfig[]> {
  const now = Date.now()
  if (sourcesCache && now - sourcesCache.at < SOURCES_TTL_MS) return sourcesCache.rows
  try {
    if (env.ROOM_DB) {
      const { results } = await env.ROOM_DB
        .prepare('SELECT id, name, api FROM cms_sources WHERE enabled = 1 ORDER BY sort, id')
        .all<CmsSourceConfig>()
      if (results && results.length > 0) {
        sourcesCache = { at: now, rows: results }
        return results
      }
    }
  } catch {
    // 落到兜底种子
  }
  return CMS_SOURCES
}

/** 后台连通性测试：复用 fetchSource 探一次，返回真实耗时与条数。 */
export async function probeCmsSource(
  source: CmsSourceConfig,
  query = '电影',
): Promise<{ ok: boolean; count: number; ms: number; error?: string }> {
  const start = Date.now()
  const { status } = await fetchSource(source, query)
  return { ok: status.ok, count: status.count, ms: Date.now() - start, error: status.error }
}

const SOURCE_TIMEOUT_MS = 4500
const MAX_FILMS = 12
const M3U8_RE = /\.m3u8(?:[?#]|$)/i

type RawVod = {
  vod_name?: unknown
  vod_year?: unknown
  type_name?: unknown
  vod_remarks?: unknown
  vod_pic?: unknown
  vod_play_from?: unknown
  vod_play_url?: unknown
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim()
}

/** 匹配用的标题归一化：忽略空格、标点与全半角差异。 */
function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）[\]【】_/|]+/g, '')
}

/** 同一部片的判定键：归一化标题 + 年份。 */
export function filmKey(name: string, year: string): string {
  const raw = `${normalizeName(name)}|${year}`
  let hash = 5381
  for (let index = 0; index < raw.length; index += 1) {
    hash = ((hash * 33) ^ raw.charCodeAt(index)) >>> 0
  }
  return hash.toString(36)
}

function m3u8Url(raw: string): string | null {
  const value = raw.trim()
  return /^https?:\/\//i.test(value) && M3U8_RE.test(value) ? value : null
}

/**
 * 解析 vod_play_from + vod_play_url。
 * $$$ 分线路、# 分剧集、$ 分集名和地址；只保留 http(s) 的 .m3u8，线路内按 URL 去重。
 */
export function parsePlayUrl(source: CmsSourceConfig, playFrom: unknown, playUrl: unknown): CmsLine[] {
  const groups = text(playUrl).split('$$$')
  const froms = text(playFrom).split('$$$')
  const lines: CmsLine[] = []

  groups.forEach((group, index) => {
    const seen = new Set<string>()
    const episodes: CmsEpisode[] = []

    for (const item of group.split('#')) {
      const entry = item.trim()
      if (!entry) continue
      const splitAt = entry.indexOf('$')
      const name = splitAt >= 0 ? entry.slice(0, splitAt).trim() : ''
      const url = m3u8Url(splitAt >= 0 ? entry.slice(splitAt + 1) : entry)
      if (!url || seen.has(url)) continue
      seen.add(url)
      episodes.push({ name: name || `第${episodes.length + 1}集`, url })
    }

    if (episodes.length === 0) return
    const from = froms[index]?.trim() || `line${index + 1}`
    lines.push({ id: `${source.id}:${index}:${from}`, sourceId: source.id, sourceName: source.name, from, episodes })
  })

  return lines
}

async function fetchSource(
  source: CmsSourceConfig,
  query: string,
): Promise<{ status: CmsSourceStatus; vods: RawVod[] }> {
  const api = new URL(source.api)
  api.searchParams.set('ac', 'detail')
  api.searchParams.set('wd', query)

  try {
    const response = await fetch(api.toString(), {
      headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
      signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
    })
    if (!response.ok) {
      return { status: { id: source.id, name: source.name, ok: false, count: 0, error: `HTTP ${response.status}` }, vods: [] }
    }
    const body = (await response.json()) as { list?: unknown }
    const vods = Array.isArray(body?.list) ? (body.list as RawVod[]) : []
    return { status: { id: source.id, name: source.name, ok: true, count: vods.length }, vods }
  } catch (error) {
    const reason =
      error instanceof Error && error.name === 'TimeoutError'
        ? `${SOURCE_TIMEOUT_MS / 1000} 秒超时`
        : error instanceof Error
          ? error.message
          : '请求失败'
    return { status: { id: source.id, name: source.name, ok: false, count: 0, error: reason }, vods: [] }
  }
}

const PROBE_TIMEOUT_MS = 1600
const PROBE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

type HostProbe = {
  reachable: boolean
  cors: boolean
}

type ProbeResult = {
  ok: boolean
  cors: boolean
}

async function fetchProbe(url: string, headers: Record<string, string>, origin?: string): Promise<ProbeResult> {
  try {
    const response = await fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    const allowOrigin = response.headers.get('access-control-allow-origin') ?? ''
    await response.body?.cancel()
    return {
      ok: response.ok,
      cors: allowOrigin === '*' || (Boolean(origin) && allowOrigin === origin),
    }
  } catch {
    return { ok: false, cors: false }
  }
}

/**
 * 每个源站只探一次，先按浏览器的方式探（带 Referer / Origin，因为不少 CDN 会按 Referer 拦），
 * 被拒后再用 Worker 自己的身份探一次：
 * - 浏览器能拿且带 CORS → 直连；
 * - 浏览器被拒但 Worker 能拿 → 走代理（代理带的是源站自己的 Referer）；
 * - 两边都拿不到 → 还是交给浏览器直连试（Cloudflare 出口可能被源站单独拦）。
 */
async function probeHost(url: string, origin?: string): Promise<HostProbe> {
  const browserHeaders: Record<string, string> = { 'user-agent': PROBE_UA, accept: '*/*' }
  if (origin) {
    browserHeaders.referer = `${origin}/`
    browserHeaders.origin = origin
  }
  const browserLike = await fetchProbe(url, browserHeaders, origin)
  if (browserLike.ok) return { reachable: true, cors: browserLike.cors }

  const workerLike = await fetchProbe(url, { 'user-agent': PROBE_UA, accept: '*/*' }, origin)
  if (workerLike.ok) return { reachable: true, cors: false }

  return { reachable: false, cors: false }
}

/**
 * 决定每一集怎么播：
 * - http 流：页面是 https，必须走站内代理；
 * - 源站带 CORS：浏览器直连（省带宽，也不怕源站拦云机房）；
 * - 源站没 CORS：走代理；
 * - Worker 拉不到（多为云机房被拦）：交给浏览器直连试，失败时播放器会切下一条线路。
 *
 * 探测分两步：先把整个搜索的所有主机注册进同一张表并一次性并发探完，
 * 再逐集套用结果。旧实现按条目串行 await 探测，十几个条目能把搜索拖到 20 秒以上。
 */
function registerProbes(lines: CmsLine[], probes: Map<string, Promise<HostProbe>>, origin?: string): void {
  for (const line of lines) {
    for (const episode of line.episodes) {
      if (!episode.url.startsWith('https://')) continue
      const host = new URL(episode.url).hostname
      if (!probes.has(host)) probes.set(host, probeHost(episode.url, origin))
    }
  }
}

async function applyProbes(
  lines: CmsLine[],
  signer: HlsSigner,
  resolved: Map<string, HostProbe>,
): Promise<CmsLine[]> {
  return Promise.all(
    lines.map(async line => ({
      ...line,
      episodes: await Promise.all(
        line.episodes.map(async (episode: CmsEpisode) => {
          // 代理地址永远备一份：直连被源站拒时，播放器会本地改走代理重试。
          const proxy = await signer.path(episode.url)
          if (episode.url.startsWith('http://')) return { ...episode, proxy, proxyOnly: true }
          const probe = resolved.get(new URL(episode.url).hostname)
          if (probe?.reachable && probe.cors) return { ...episode, proxy, direct: true }
          if (probe?.reachable) return { ...episode, proxy, proxyOnly: true }
          return { ...episode, proxy, direct: true }
        }),
      ),
    })),
  )
}

export async function searchCms(rawQuery: string, env: HlsEnv & RoomEnv, origin?: string): Promise<CmsSearchResponse> {
  const query = rawQuery.trim()
  const signer = await createSigner(env)
  const sources = await loadSources(env)
  const results = await Promise.all(sources.map(source => fetchSource(source, query)))
  const byKey = new Map<string, CmsFilm>()
  const probes = new Map<string, Promise<HostProbe>>()

  // 第一遍：只解析，不探测；把所有条目的主机一次性注册。
  const parsed: Array<{ name: string; year: string; type: string; remarks: string; poster: string; lines: CmsLine[] }> = []
  for (let index = 0; index < results.length; index += 1) {
    const source = sources[index]
    for (const vod of results[index].vods) {
      const name = text(vod.vod_name)
      if (!name) continue
      const lines = parsePlayUrl(source, vod.vod_play_from, vod.vod_play_url)
      if (lines.length === 0) continue
      registerProbes(lines, probes, origin)
      parsed.push({
        name,
        year: text(vod.vod_year),
        type: text(vod.type_name),
        remarks: text(vod.vod_remarks),
        poster: text(vod.vod_pic),
        lines,
      })
    }
  }

  // 全部主机并发探一次；同一主机只探一次。
  const resolved = new Map<string, HostProbe>()
  await Promise.all([...probes.entries()].map(async ([host, task]) => resolved.set(host, await task)))

  for (const item of parsed) {
    const lines = await applyProbes(item.lines, signer, resolved)
    const key = filmKey(item.name, item.year)
    const existing = byKey.get(key)

    if (!existing) {
      byKey.set(key, {
        key,
        name: item.name,
        year: item.year,
        type: item.type,
        remarks: item.remarks,
        poster: item.poster,
        lines,
      })
      continue
    }

    for (const line of lines) {
      const head = line.episodes[0]?.url
      const duplicated = existing.lines.some(item => item.sourceId === line.sourceId && item.episodes[0]?.url === head)
      if (!duplicated) existing.lines.push(line)
    }
    if (!existing.poster && item.poster) existing.poster = item.poster
  }

  const normalized = normalizeName(query)
  const films = [...byKey.values()]
    .sort((a, b) => {
      const exact = Number(normalizeName(b.name) === normalized) - Number(normalizeName(a.name) === normalized)
      return exact || b.lines.length - a.lines.length
    })
    .slice(0, MAX_FILMS)

  return { query, sources: results.map(result => result.status), films }
}
