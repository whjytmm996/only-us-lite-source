import type {
  CmsBrowseFilm,
  CmsBrowseResponse,
  CmsHomeResponse,
  CmsEpisode,
  CmsFilm,
  CmsLine,
  CmsSearchResponse,
  CmsSourceStatus,
} from '../../src/lib/cms'
import { createSigner, type HlsEnv, type HlsSigner } from './hls'
import { readRatedPool, type CmsEnrichment, type RatedPoolEntry } from './cms-enrich'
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
  /** 对应 D1 cms_sources.is_adult；种子 JSON 没有该字段时按普通片源处理。 */
  isAdult?: boolean
}

type SourceDbRow = {
  id: string
  name: string
  api: string
  is_adult?: number | string | null
}

function sourceIsAdult(source: CmsSourceConfig): boolean {
  return source.isAdult === true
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
      let rawRows: SourceDbRow[] = []
      try {
        const { results } = await env.ROOM_DB
          .prepare('SELECT id, name, api, is_adult FROM cms_sources WHERE enabled = 1 ORDER BY sort, id')
          .all<SourceDbRow>()
        rawRows = results ?? []
      } catch {
        // 老库还没加 is_adult 列时退回基础列：不因缺列把整个片源表退回种子。
        const { results } = await env.ROOM_DB
          .prepare('SELECT id, name, api FROM cms_sources WHERE enabled = 1 ORDER BY sort, id')
          .all<SourceDbRow>()
        rawRows = results ?? []
      }
      if (rawRows.length > 0) {
        const rows: CmsSourceConfig[] = rawRows.map(row => ({
          id: row.id,
          name: row.name,
          api: row.api,
          isAdult: Number(row.is_adult) === 1,
        }))
        sourcesCache = { at: now, rows }
        return rows
      }
    }
  } catch {
    // 落到兜底种子
  }
  return CMS_SOURCES
}

/** 后台连通性测试：复用 fetchSource 探一次，返回真实耗时与条数。后台可放宽超时，避免慢站被误杀。 */
export async function probeCmsSource(
  source: CmsSourceConfig,
  query = '电影',
  timeoutMs = SOURCE_TIMEOUT_MS,
): Promise<{ ok: boolean; count: number; ms: number; error?: string }> {
  const start = Date.now()
  const { status } = await fetchSource(source, query, timeoutMs)
  return { ok: status.ok, count: status.count, ms: Date.now() - start, error: status.error }
}

const SOURCE_TIMEOUT_MS = 3500
const MAX_FILMS = 12
const MAX_BROWSE_FILMS = 30
const M3U8_RE = /\.m3u8(?:[?#]|$)/i

type RawVod = {
  vod_name?: unknown
  vod_year?: unknown
  type_name?: unknown
  vod_remarks?: unknown
  vod_pic?: unknown
  vod_play_from?: unknown
  vod_play_url?: unknown
  vod_score?: unknown
  vod_time?: unknown
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim()
}

/** 匹配用的标题归一化：忽略空格、标点与全半角差异。 */
function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）[\]【】_/|]+/g, '')
}

/**
 * 合并用的主标题：去掉季/部后缀和常见版本前缀，让「庆余年 / 庆余年 第一季」
 * 「后宫·甄嬛传 / 甄嬛传」这类同一年份的别名归到同一部片；年份仍参与判定，第二季不会并进第一季。
 */
/**
 * 长片名查询压缩：采集站对超过 40 字的简体长标题几乎不命中原条，
 * 但标题里的强资源编码（FC2PPV3024763 / SSIS-123）命中稳定。
 * 只在超过 40 字时提取编码，短查询保持原样；没有可靠编码就退回原查询。
 */
export function cmsSearchQuery(rawQuery: string): string {
  const query = rawQuery.trim()
  if (query.length <= 40) return query
  const tokens = query.match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g) ?? []
  const code = tokens
    .map(token => token.replace(/^-+|-+$/g, ''))
    .filter(token => {
      if (token.length < 6 || token.length > 40) return false
      if (/^(?:web|dl|webdl|web-dl|hdtv|bluray|bdrip|remux|hdr|hdr10|hevc|avc|x264|x265|h264|h265|aac|ac3|dts|1080p|720p|2160p|4k)/i.test(token)) return false
      const letters = token.match(/[A-Za-z]/g)?.length ?? 0
      const digits = token.match(/\d/g)?.length ?? 0
      if (letters < 3 || digits < 2) return false
      return /^[A-Za-z]{2,8}-?\d{2,8}$/.test(token) || /\d{4,}/.test(token)
    })
    .sort((a, b) => b.length - a.length)[0]
  return code || query
}

export function baseTitleName(name: string): string {
  return normalizeName(name)
    .replace(/(?:第[0-9一二三四五六七八九十百]+(?:季|部)|season[0-9]+|s[0-9]{1,2})$/i, '')
    // 同剧国语/粤语两版只留一条，避免同剧占首屏多格。
    .replace(/^(.{2,}?)(?:国语|粤语|普通话|原声版?)$/u, '$1')
    // 「家在澳门」与「家在澳门2026」这类把年份写进片名的近重复合并。
    .replace(/^(.{2,}?)(?:19|20)\d{2}$/u, '$1')
    .replace(/^(?:电视剧|电影|大电影|动画|剧场版|后宫|新)(?=.)/, '')
}

/** 年份归一：部分采集站写「2019–」「2019年」，统一取前四位年份，避免同一部剧被拆成两部。 */
function normalizeYear(year: string): string {
  const match = year.match(/\d{4}/)
  return match ? match[0] : year.trim()
}

/**
 * 条目级成人识别：除了片源的 is_adult=1，还给类型/标题兜底。
 * 混合采集站会把成人条目混在普通分类里，单靠片源标记会漏进首页与搜索。
 */
// 注意：前端 DiscoverPanel 的 HOME_ADULT_TEXT_RE 是第二道兜底，新增词根时两边同步，避免服务端放行、前端又过滤造成数量对不上。
const ADULT_TYPE_RE =
  /(情色|色情|伦理|福利|写真|萝莉|少女|国产视频|国产传媒|传媒|探花|素人|自拍|偷拍|主播|麻豆|91|成人|三级|理论|微拍|直播|网红|黑料|av|片商|人妻|制服|诱惑|cosplay|换脸|国产专区|抖音视频|抖音|网曝|泄密|流出|无码|有码|女优|中文字幕|精品|御姐|女同|同性|熟女|少妇|学生|空姐|护士|丝袜|美腿|巨乳|大奶|爆乳|童颜|嫩模|激情|偷情|出轨|约会|里番|辣妹|古装扮演|瑜伽裤|欧美系列|网爆黑料|绿帽|国产大制作|淫妻|自拍偷拍|主播女网红|深夜视频|强奸|乱伦|嫖娼|约啪|裸舞|SWAG|国模|私拍|无码|有码|自拍|偷拍|直播回放|调教|性虐|SM调教|BDSM)/i
const ADULT_TITLE_RE =
  /(探花|麻豆|无码|有码|无套|内射|中出|颜射|口交|足交|乳交|肛交|口活|口爆|吞精|射精|精液|后入|自慰|潮吹|约炮|约啪|嫖娼|卖淫|招嫖|爆操|猛插|被操|性交|做爱|性爱|乱伦|强奸|迷奸|嫩妹|少萝|少妇|嫩穴|小穴|骚穴|淫穴|骚逼|骚货|骚母狗|母狗|淫妻|淫水|调教|女优|成人|三级片|情色|色情|伦理片|流出|里番|人妻|制服|诱惑|cosplay|换脸|自拍|偷拍|网曝|泄密|屁眼|巨乳|爆乳|大奶|鸡巴|巨屌|裸舞|露点|下药|破处|处女|送炮|玩弄|挑逗|勾引|偷情|出轨|激情碰撞|灵与肉|高潮|痉挛|肛塞|做爱|下流|屁股|私拍|私处|轮奸|性虐|国模|AVSA|AV[- ]?\d{2,}|番号|学生妹|美女服务|丝袜美腿|嫩模)/i

function isAdultMeta(name: string, type: string): boolean {
  return ADULT_TYPE_RE.test(type) || ADULT_TITLE_RE.test(name)
}

/** 同一部片的判定键：合并主标题 + 年份。 */
export function filmKey(name: string, year: string): string {
  const raw = `${baseTitleName(name)}|${normalizeYear(year)}`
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

/** 集号之后紧邻的分 P 标记；只认上/中/下/终/前篇/后篇/partN，不推断加更、会员版等异名。 */
function parsePartAfter(rest: string): string | null {
  const match = /^\s*[（(]?\s*(前篇|后篇|前编|后编|上|中|下|终|part\s*0*(\d+)|p\s*0*(\d+))/i.exec(rest)
  if (!match) return null
  if (match[1]) {
    const word = match[1]
    if (word === '前编') return '前篇'
    if (word === '后编') return '后篇'
    return word
  }
  const n = match[2] ?? match[3]
  return n ? `part${Number(n)}` : null
}

function parseEpisodeRef(name: string): { number: number; part: string | null } | null {
  const numbered = /第\s*0*(\d+)\s*[集期话回]/u.exec(name)
  let number = 0
  let rest = ''
  if (numbered) {
    number = Number(numbered[1])
    rest = name.slice(numbered.index + numbered[0].length)
  } else {
    const english = /(?:^|[^A-Za-z])(?:EP?|Episode)\s*0*(\d+)\b/i.exec(name)
    const tail = /^0*(\d+)\s*[集期话回]?$/u.exec(name)
    const match = english ?? tail
    if (match) {
      number = Number(match[1])
      rest = name.slice(match.index + match[0].length)
    }
  }
  if (!Number.isInteger(number) || number < 1 || number > 5000) return null
  return { number, part: parsePartAfter(rest) }
}

function episodeNumber(name: string): number | null {
  return parseEpisodeRef(name)?.number ?? null
}

function canonicalEpisodeStats(episodes: CmsEpisode[]): { mainCount: number; maxNumber: number } {
  // 分段按「期号#分P」去重；期数 mainCount 再按纯期号去重，同一期的上/下只算一期。
  const seenKeys = new Set<string>()
  const periodNumbers = new Set<number>()
  const explicit: number[] = []
  let unnumbered = 0
  for (const episode of episodes) {
    const name = episode.name || ''
    if (/(预告|花絮|特辑|彩蛋|解说|片段|幕后|抢先看)/.test(name)) continue
    const ref = parseEpisodeRef(name)
    if (ref === null) {
      unnumbered += 1
      continue
    }
    const key = `${ref.number}#${ref.part ?? ''}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    periodNumbers.add(ref.number)
    explicit.push(ref.number)
  }
  const mainCount = periodNumbers.size + unnumbered
  const maxNumber = explicit.length ? Math.max(...explicit) : mainCount
  return { mainCount, maxNumber }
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
    const seenKeys = new Set<string>()
    const episodes: CmsEpisode[] = []

    for (const item of group.split('#')) {
      const entry = item.trim()
      if (!entry) continue
      const splitAt = entry.indexOf('$')
      const name = splitAt >= 0 ? entry.slice(0, splitAt).trim() : ''
      const url = m3u8Url(splitAt >= 0 ? entry.slice(splitAt + 1) : entry)
      if (!url || seen.has(url)) continue
      const episodeName = name || `第${episodes.length + 1}集`
      // 同「期号+分P」的重复镜像只留第一条；同一期的上/下是独立 URL，必须保留。
      const derived = /(预告|花絮|特辑|彩蛋|解说|片段|幕后|抢先看)/.test(episodeName)
      const ref = derived ? null : parseEpisodeRef(episodeName)
      if (ref !== null) {
        const key = `${ref.number}#${ref.part ?? ''}`
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
      }
      seen.add(url)
      episodes.push({ name: episodeName, url })
    }

    if (episodes.length === 0) return
    const from = froms[index]?.trim() || `line${index + 1}`
    lines.push({
      id: `${source.id}:${index}:${from}`,
      sourceId: source.id,
      sourceName: source.name,
      from,
      ...(sourceIsAdult(source) ? { isAdult: true } : {}),
      episodes,
    })
  })

  return lines
}

async function fetchSource(
  source: CmsSourceConfig,
  query: string,
  timeoutMs = SOURCE_TIMEOUT_MS,
  page?: number,
): Promise<{ status: CmsSourceStatus; vods: RawVod[] }> {
  const api = new URL(source.api)
  api.searchParams.set('ac', 'detail')
  api.searchParams.set('wd', query)
  if (page) api.searchParams.set('pg', String(page))

  try {
    const response = await fetch(api.toString(), {
      headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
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
        ? `${Math.round(timeoutMs / 100) / 10} 秒超时`
        : error instanceof Error
          ? error.message
          : '请求失败'
    return { status: { id: source.id, name: source.name, ok: false, count: 0, error: reason }, vods: [] }
  }
}

/**
 * 决定每一集怎么播。搜索时不再探测播放主机：一次探测最长 3.2 秒，占整次搜索的大半，
 * 而且探测结果只影响“直连还是走代理”这一个选择。
 * - http 流：页面是 https，必须走站内代理；
 * - https 流：先按直连给，直连被源站拒（403 / 无 CORS）时播放器会自动改走代理重试一次。
 * 代理地址在这里先签好备用，播放器切换时不用再请求接口。
 */
async function attachRoutes(lines: CmsLine[], signer: HlsSigner): Promise<CmsLine[]> {
  return Promise.all(
    lines.map(async line => ({
      ...line,
      episodes: await Promise.all(
        line.episodes.map(async (episode: CmsEpisode) => {
          const proxy = await signer.path(episode.url)
          if (episode.url.startsWith('http://')) return { ...episode, proxy, proxyOnly: true }
          return { ...episode, proxy, direct: true }
        }),
      ),
    })),
  )
}

type CollectedFilm = {
  key: string
  name: string
  year: string
  type: string
  remarks: string
  poster: string
  lines: CmsLine[]
  /** 所有贡献线路的源站都标记了 is_adult=1，才归入 18+ 专区。 */
  adultOnly: boolean
  /** 条目自身的类型或标题命中成人特征（混合源里漏标的条目靠它兜底）。 */
  adultMeta: boolean
  /** 采集站评分（0-10），首页可播片单用。 */
  score?: number
  /** TMDB 补齐的可信元数据；没有匹配时为空。 */
  enrich?: CmsEnrichment
}

type CollectedCms = {
  query: string
  sources: CmsSourceStatus[]
  films: CollectedFilm[]
}

/** 标题相关性：搜索页只保留片名命中查询词的条目，挡掉采集站模糊搜索塞进来的无关/垃圾结果。 */
function isRelevantTitle(name: string, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true
  const title = normalizeName(name)
  if (!title) return false
  if (title.includes(normalizedQuery)) return true
  return title.length >= 2 && normalizedQuery.includes(title)
}

/** 拉全站、解析并合并（不签代理）；完整搜索与首页摘要共用这一层。 */
async function collectCms(rawQuery: string, env: RoomEnv, relevantOnly = false): Promise<CollectedCms> {
  const query = rawQuery.trim()
  const sources = await loadSources(env)
  const results = await Promise.all(sources.map(source => fetchSource(source, query)))
  const byKey = new Map<string, CollectedFilm>()
  const ranks = new Map<string, number>()
  const normalizedQuery = normalizeName(query)

  for (let index = 0; index < results.length; index += 1) {
    const source = sources[index]
    const sourceAdult = sourceIsAdult(source)
    for (const vod of results[index].vods) {
      const name = text(vod.vod_name)
      if (!name) continue
      if (relevantOnly && !isRelevantTitle(name, normalizedQuery)) continue
      const lines = parsePlayUrl(source, vod.vod_play_from, vod.vod_play_url)
      if (lines.length === 0) continue
      const year = normalizeYear(text(vod.vod_year))
      const type = text(vod.type_name)
      const adultMeta = isAdultMeta(name, type)
      const key = filmKey(name, year)
      const existing = byKey.get(key)
      if (!existing) {
        ranks.set(key, index)
        byKey.set(key, {
          key,
          name,
          year,
          type,
          remarks: text(vod.vod_remarks),
          poster: text(vod.vod_pic),
          lines,
          adultOnly: sourceAdult,
          adultMeta,
        })
        continue
      }

      // 普通源也收录同名条目时，整部片留在普通区，并丢掉成人源线路，避免两边混在一起。
      existing.adultOnly = existing.adultOnly && sourceAdult
      existing.adultMeta = existing.adultMeta || adultMeta
      for (const line of lines) {
        const head = line.episodes[0]?.url
        const tail = line.episodes[line.episodes.length - 1]?.url
        const duplicated = existing.lines.some(
          item => item.episodes[0]?.url === head && item.episodes[item.episodes.length - 1]?.url === tail && item.episodes.length === line.episodes.length,
        )
        if (!duplicated) existing.lines.push(line)
      }
      if (!existing.poster && text(vod.vod_pic)) existing.poster = text(vod.vod_pic)
      if (!existing.year && year) existing.year = year
      if (!existing.type && text(vod.type_name)) existing.type = text(vod.type_name)
      if (!existing.remarks && text(vod.vod_remarks)) existing.remarks = text(vod.vod_remarks)
      // 用户搜的就是这个精确片名时，把展示名换回精确写法（季名别名仍共用同一份线路）。
      if (normalizeName(name) === normalizedQuery && normalizeName(existing.name) !== normalizedQuery) {
        existing.name = name
        existing.year = year || existing.year
        existing.type = text(vod.type_name) || existing.type
        existing.remarks = text(vod.vod_remarks) || existing.remarks
        // 改名不换海报：先到的源排序更靠前、海报通常更稳；只在原本没海报时补。
        if (!existing.poster && text(vod.vod_pic)) existing.poster = text(vod.vod_pic)
      }
    }
  }

  const queryBase = baseTitleName(query)
  const films = [...byKey.values()]
    .map(film =>
      // 普通区只保留普通源线路；成人区保留全部。
      film.adultOnly || film.adultMeta ? film : { ...film, lines: film.lines.filter(line => !line.isAdult) },
    )
    .sort((a, b) => {
    // 精确同名 > 去掉季名后的同名（如「庆余年 第一季」） > 其他结果。
    const aNameExact = normalizeName(a.name) === normalizedQuery
    const bNameExact = normalizeName(b.name) === normalizedQuery
    const aBaseExact = baseTitleName(a.name) === queryBase
    const bBaseExact = baseTitleName(b.name) === queryBase
    const exact = Number(bNameExact) - Number(aNameExact) || Number(bBaseExact) - Number(aBaseExact)
    // 同等匹配下，后台排在前面的源优先露出；只有同源时才比线路多少。
    return exact || (ranks.get(a.key) ?? 99) - (ranks.get(b.key) ?? 99) || b.lines.length - a.lines.length
  })

  return { query, sources: results.map(result => result.status), films }
}

export async function searchCms(rawQuery: string, env: HlsEnv & RoomEnv, origin?: string): Promise<CmsSearchResponse> {
  void origin
  const collected = await collectCms(rawQuery, env)
  const top = collected.films.slice(0, MAX_FILMS)
  if (top.length === 0) return { query: collected.query, sources: collected.sources, films: [] }
  // 只给最终保留的 12 部片签代理，不再为被截掉的条目和每一集白做签名。
  const signer = await createSigner(env)
  const films: CmsFilm[] = await Promise.all(
    top.map(async ({ adultOnly, adultMeta, ...film }) => ({
      ...film,
      ...(adultOnly || adultMeta ? { isAdult: true } : {}),
      lines: await attachRoutes(film.lines, signer),
    })),
  )
  return { query: collected.query, sources: collected.sources, films }
}

const STANDARD_GENRES = new Set(['动作', '喜剧', '科幻', '剧情', '爱情', '悬疑', '动画', '奇幻', '冒险', '犯罪', '惊悚', '恐怖', '战争', '家庭', '历史', '音乐', '纪录片'])

function genreKeywordInCmsType(type: string): string[] {
  const hits: string[] = []
  const map: Array<[RegExp, string]> = [
    [/动作/, '动作'], [/喜剧|搞笑/, '喜剧'], [/科幻/, '科幻'], [/爱情|恋爱/, '爱情'], [/悬疑|推理/, '悬疑'],
    [/动画|动漫/, '动画'], [/奇幻|魔幻/, '奇幻'], [/冒险/, '冒险'], [/犯罪/, '犯罪'], [/惊悚/, '惊悚'],
    [/恐怖/, '恐怖'], [/战争/, '战争'], [/剧情/, '剧情'], [/家庭/, '家庭'], [/历史/, '历史'], [/音乐|歌舞/, '音乐'], [/纪录/, '纪录片'],
  ]
  for (const [re, name] of map) if (re.test(type)) hits.push(name)
  return hits
}

function standardGenres(film: { type?: string; enrich?: CmsEnrichment }): string[] {
  const merged = new Set<string>()
  for (const genre of film.enrich?.genres ?? []) {
    if (STANDARD_GENRES.has(genre)) merged.add(genre)
    if (genre === '动作冒险') {
      merged.add('动作')
      merged.add('冒险')
    }
    if (genre === '科幻奇幻') {
      merged.add('科幻')
      merged.add('奇幻')
    }
  }
  for (const genre of genreKeywordInCmsType(film.type || '')) merged.add(genre)
  return [...merged]
}

function categoryOf(film: { type?: string; enrich?: CmsEnrichment }, genres: string[], episodes: number): CmsBrowseFilm['category'] {
  const type = film.type || ''
  if (/综艺|真人秀|脱口秀|晚会|相声|小品/.test(type) || (film.enrich?.genres ?? []).some(name => /真人秀|脱口秀|新闻/.test(name))) return '综艺'
  if (/动漫|动画|番剧|漫剧|日漫|国漫/.test(type) || genres.includes('动画')) return '动漫'
  // TMDB 说是电影就是电影：采集站同一部电影常被拆成上下两集，不能因为 episodeCount>1 误归剧集。
  if (film.enrich?.tmdbMediaType === 'movie') return '电影'
  if (film.enrich?.tmdbMediaType === 'tv' || /剧|短剧|电视剧/.test(type) || episodes > 1) return '剧集'
  return '电影'
}

function moodsOf(genres: string[]): string[] {
  const moods: string[] = []
  const heavy = genres.some(name => ['恐怖', '惊悚', '犯罪', '悬疑', '战争'].includes(name))
  // 与前台详情 moodTagsFor 同口径：不再给所有「剧情」贴催泪，也不给恐怖/犯罪片贴治愈和浪漫。
  if (!heavy && genres.some(name => ['家庭', '音乐', '成长', '日常'].includes(name))) moods.push('治愈')
  if (genres.includes('喜剧')) moods.push('好笑')
  if (genres.some(name => ['动作', '惊悚', '犯罪', '悬疑', '战争', '冒险', '恐怖', '科幻', '灾难', '武侠'].includes(name))) moods.push('刺激')
  if (!heavy && genres.some(name => ['爱情', '浪漫'].includes(name))) moods.push('浪漫')
  if (!genres.includes('恐怖') && genres.some(name => ['悲剧', '历史', '战争'].includes(name))) moods.push('催泪')
  return moods
}

function toBrowseFilm(film: CollectedFilm, options: { includeRawScore?: boolean } = {}): CmsBrowseFilm {
  const episodes = film.lines.reduce((max, line) => Math.max(max, canonicalEpisodeStats(line.episodes).maxNumber), 0)
  const enrich = film.enrich
  const genres = enrich ? standardGenres(film) : genreKeywordInCmsType(film.type)
  const category = enrich || genres.length > 0 ? categoryOf(film, genres, episodes) : undefined
  const runtime = enrich?.runtime
  const voteSource = enrich?.voteAverage ? enrich.source : 'none'
  return {
    key: film.key,
    name: film.name,
    year: film.year,
    type: film.type,
    remarks: film.remarks,
    poster: enrich?.poster || film.poster,
    lineCount: film.lines.length,
    siteCount: new Set(film.lines.map(line => normalizeName(line.sourceName))).size,
    episodeCount: episodes,
    ...(film.adultOnly || film.adultMeta ? { isAdult: true } : {}),
    ...(enrich
      ? {
          genres,
          ...(category ? { category } : {}),
          moods: moodsOf(genres),
          ...(enrich.backdrop ? { backdrop: enrich.backdrop } : {}),
          ...(enrich.overview ? { overview: enrich.overview } : {}),
          ...(runtime ? { runtime } : {}),
          ...(enrich.voteAverage ? { voteAverage: enrich.voteAverage } : {}),
          voteSource,
          ...(enrich.tmdbId ? { tmdbId: enrich.tmdbId } : {}),
          ...(enrich.tmdbMediaType ? { tmdbMediaType: enrich.tmdbMediaType } : {}),
          ...(enrich.doubanId ? { doubanId: enrich.doubanId } : {}),
          ...(enrich.region ? { region: enrich.region } : {}),
          verifiedBy: enrich.source,
          posterHd: Boolean(enrich.poster),
        }
      : { posterHd: false, voteSource: 'none' as const }),
    ...(options.includeRawScore !== false && film.score && !enrich?.voteAverage ? { score: film.score } : {}),
  }
}

/** 已核对评分池条目 → 首页卡片数据：只保留真实 TMDB / 豆瓣评分，不补采集站分。 */
function poolEntryToBrowseFilm(entry: RatedPoolEntry): CmsBrowseFilm | null {
  const enrich = entry.enrichment
  const voteAverage = Number(enrich.voteAverage) || 0
  if (voteAverage <= 0) return null
  const poster = enrich.poster || ''
  const name = (enrich.title || entry.name || '').trim()
  const sourceName = (entry.sourceName || entry.name || name).trim()
  const type = (entry.type || '').trim()
  if (!name || !sourceName || !poster) return null
  if (isAdultMeta(name, type) || isAdultMeta(sourceName, type)) return null
  if (isLiveEventFilm({ name: sourceName, type } as CollectedFilm)) return null
  const genres = standardGenres({ type, enrich })
  const episodes = Math.max(1, Number(entry.episodeCount) || 1)
  const category = categoryOf({ type, enrich }, genres, episodes)
  const runtime = enrich.runtime
  return {
    key: entry.key,
    name,
    year: String(enrich.year || entry.year || ''),
    type,
    remarks: '',
    poster,
    lineCount: Math.max(1, Number(entry.lineCount) || 1),
    siteCount: Math.max(1, Number(entry.siteCount) || 1),
    episodeCount: episodes,
    genres,
    category,
    moods: moodsOf(genres),
    ...(enrich.backdrop ? { backdrop: enrich.backdrop } : {}),
    ...(enrich.overview ? { overview: enrich.overview } : {}),
    ...(runtime ? { runtime } : {}),
    voteAverage,
    voteSource: enrich.source,
    ...(enrich.tmdbId ? { tmdbId: enrich.tmdbId } : {}),
    ...(enrich.tmdbMediaType ? { tmdbMediaType: enrich.tmdbMediaType } : {}),
    ...(enrich.doubanId ? { doubanId: enrich.doubanId } : {}),
    ...(enrich.region ? { region: enrich.region } : {}),
    verifiedBy: enrich.source,
    posterHd: true,
    sourceTitle: sourceName,
  }
}

/** 首页搜索用摘要：只保留海报/年份/类型/线路与站点数，不带任何剧集地址或签名，体积只有几 KB。 */
export async function browseCms(rawQuery: string, env: RoomEnv): Promise<CmsBrowseResponse> {
  const collected = await collectCms(rawQuery, env, true)
  const normal: CmsBrowseFilm[] = []
  const adult: CmsBrowseFilm[] = []
  // 普通区与 18+ 区各自最多 30 部：成人源再多也不会把普通在线片源挤出前 12 条。
  for (const film of collected.films) {
    const bucket = film.adultOnly || film.adultMeta ? adult : normal
    if (bucket.length >= MAX_BROWSE_FILMS) continue
    bucket.push(toBrowseFilm(film))
  }
  return {
    query: collected.query,
    sources: collected.sources,
    films: normal,
    adultFilms: adult,
  }
}

const HOME_CANDIDATE_LIMIT = 32
const HOME_FALLBACK_LIMIT = 60
const HOME_TRAILER_RE = /(预告|花絮|特辑|彩蛋|解说|片段|抢先看|幕后)/

/** 体育比赛/直播录像不是影视剧，不能占用 TMDB/豆瓣识别候选位。 */
const LIVE_TYPE_RE = /(足球|篮球|体育|赛事|直播|录像|集锦|回放|NBA|CBA|英超|西甲|意甲|德甲|法甲|欧冠|中超|世界杯|奥运|网球|羽毛球|乒乓球|排球|斯诺克|台球|赛车|F1|电竞|LPL|KPL)/i
const LIVE_TITLE_RE = /(?:vs\.?|V\.?S|对阵|赛季|联赛|总决赛|决赛|半决赛|1\/?4决赛|常规赛|季后赛|小组赛|第\d+轮|锦标赛|公开赛|大奖赛|冠军赛)/i
const STRONG_MOVIE_TYPE_RE = /(动作片|喜剧片|爱情片|科幻片|恐怖片|剧情片|战争片|纪录片|动画片|悬疑片|惊悚片|犯罪片|奇幻片|冒险片|音乐片|家庭片|历史片|灾难片|西部片|歌舞片|武侠片|古装片|传记片|短片)/
const STRONG_SERIES_TYPE_RE = /(大陆剧|国产剧|香港剧|台湾剧|港台剧|欧美剧|韩国剧|日本剧|海外剧|泰国剧|马泰剧|日剧|韩剧|美剧|英剧|电视剧|连续剧)/
const STRONG_ANIME_TYPE_RE = /(国产动漫|日本动漫|日韩动漫|欧美动漫|海外动漫|港台动漫|动漫|动画|番剧)/
const STRONG_VARIETY_TYPE_RE = /(大陆综艺|港台综艺|日韩综艺|欧美综艺|海外综艺|综艺|真人秀|脱口秀)/

function isLiveEventFilm(film: CollectedFilm): boolean {
  if (LIVE_TYPE_RE.test(film.type || '')) return true
  return /(月\d+日|\d{2}-\d{2}赛季|足球|篮球)/.test(film.name) && LIVE_TITLE_RE.test(film.name)
}

/** 2 = 明确的电影/剧集/动漫/综艺类型；1 = 其他非直播条目；0 = 直播、体育或成人条目。 */
function catalogCandidateTier(film: CollectedFilm): 0 | 1 | 2 {
  if (isLiveEventFilm(film) || film.adultOnly || film.adultMeta) return 0
  const type = film.type || ''
  if (
    STRONG_MOVIE_TYPE_RE.test(type) ||
    STRONG_SERIES_TYPE_RE.test(type) ||
    STRONG_ANIME_TYPE_RE.test(type) ||
    STRONG_VARIETY_TYPE_RE.test(type)
  ) {
    return 2
  }
  return 1
}

/**
 * 首页片单：所有启用采集站的最新列表各取第一页，合并同名后保留至少一条 .m3u8 线路的条目。
 *
 * 分成两桶返回：
 * - films：优先挑明确的电影/剧集/动漫/综艺类型（最多 32 部），交给前端 /api/cms/recognize
 *   用 TMDB + 豆瓣核对身份；只有核对命中的才进「今晚可看」「高分推荐」。
 * - fallbackFilms：其余条目（体育录像、成人、短剧等）最多 60 部，前端把它与未命中的候选合并，
 *   放进下方独立模板展示，不再冒充高分片。
 */
export async function browseCmsHome(env: RoomEnv): Promise<CmsHomeResponse> {
  const sources = await loadSources(env)
  const results = await Promise.all(sources.map(source => fetchSource(source, '', SOURCE_TIMEOUT_MS, 1)))
  const byKey = new Map<string, CollectedFilm & { sites: Set<string>; latest: string }>()

  for (let index = 0; index < results.length; index += 1) {
    const source = sources[index]
    const sourceAdult = sourceIsAdult(source)
    for (const vod of results[index].vods) {
      const name = text(vod.vod_name)
      if (!name || HOME_TRAILER_RE.test(name)) continue
      const lines = parsePlayUrl(source, vod.vod_play_from, vod.vod_play_url)
      if (lines.length === 0) continue
      const year = normalizeYear(text(vod.vod_year))
      const type = text(vod.type_name)
      const adultMeta = isAdultMeta(name, type)
      const key = filmKey(name, year)
      const score = Math.max(0, Math.min(10, Number.parseFloat(text(vod.vod_score)) || 0))
      const latest = text(vod.vod_time)
      const existing = byKey.get(key)
      if (!existing) {
        byKey.set(key, {
          key,
          name,
          year,
          type,
          remarks: text(vod.vod_remarks),
          poster: text(vod.vod_pic),
          lines,
          adultOnly: sourceAdult,
          adultMeta,
          score,
          sites: new Set([source.id]),
          latest,
        })
        continue
      }
      existing.sites.add(source.id)
      existing.adultOnly = existing.adultOnly && sourceAdult
      existing.adultMeta = existing.adultMeta || adultMeta
      existing.score = Math.max(existing.score ?? 0, score)
      if (latest > existing.latest) existing.latest = latest
      for (const line of lines) {
        const head = line.episodes[0]?.url
        const tail = line.episodes[line.episodes.length - 1]?.url
        const duplicated = existing.lines.some(
          item => item.episodes[0]?.url === head && item.episodes[item.episodes.length - 1]?.url === tail && item.episodes.length === line.episodes.length,
        )
        if (!duplicated) existing.lines.push(line)
      }
      if (!existing.poster && text(vod.vod_pic)) existing.poster = text(vod.vod_pic)
      if (!existing.year && year) existing.year = year
      if (!existing.type && type) existing.type = type
      if (!existing.remarks && text(vod.vod_remarks)) existing.remarks = text(vod.vod_remarks)
    }
  }

  // 普通条目只保留普通线路；成人条目的线路全部保留。
  const all = [...byKey.values()].map(film =>
    film.adultOnly || film.adultMeta ? film : { ...film, lines: film.lines.filter(line => !line.isAdult) },
  )
  const rankOf = (film: CollectedFilm & { sites: Set<string> }) => {
    const episodes = film.lines.reduce((max, line) => Math.max(max, line.episodes.length), 0)
    return (
      film.sites.size * 100 +
      Math.min(film.lines.length, 12) * 8 +
      (episodes === 1 ? 260 : 0) +
      (film.score ?? 0) * 3
    )
  }
  // 满分/接近满分但没海报或没年份的条目数据不可信，不进首页候选池（搜索仍可按名命中）。
  const reliableForHome = (film: CollectedFilm) => !((film.score ?? 0) >= 9.9 && (!film.poster || !film.year))
  const reliable = all.filter(reliableForHome)
  const orderByRank = (
    a: CollectedFilm & { sites: Set<string> },
    b: CollectedFilm & { sites: Set<string> },
  ) => rankOf(b) - rankOf(a) || (b.latest || '').localeCompare(a.latest || '')

  // 首页任何区块都不收成人、体育/直播、无海报占位；未收录区也不是垃圾桶。
  const homeEligible = reliable.filter(film => catalogCandidateTier(film) > 0 && Boolean(film.poster))
  // 候选池先看类型是否像正经电影/剧集，再按原综合权重排；保证短剧/体育不挤掉真正的影视剧。
  const candidates = homeEligible
    .filter(film => catalogCandidateTier(film) === 2)
    .concat(homeEligible.filter(film => catalogCandidateTier(film) === 1))
    .sort((a, b) => catalogCandidateTier(b) - catalogCandidateTier(a) || orderByRank(a, b))
    .slice(0, HOME_CANDIDATE_LIMIT)
  const candidateKeys = new Set(candidates.map(film => film.key))
  const fallback = homeEligible
    .filter(film => !candidateKeys.has(film.key))
    .sort(orderByRank)
    .slice(0, HOME_FALLBACK_LIMIT)

  // 评分池保底：所有真实评分（>0）都进已核对池；前端高分轨筛 ≥7.0，今晚可看轨可复用 <7.0 的真实评分。
  const verifiedFilms = (await readRatedPool(env, 0.1, 64))
    .map(poolEntryToBrowseFilm)
    .filter((film): film is CmsBrowseFilm => Boolean(film))

  return {
    updatedAt: Date.now(),
    sources: results.map(result => result.status),
    films: candidates.map(item => toBrowseFilm(item, { includeRawScore: false })),
    verifiedFilms,
    fallbackFilms: fallback.map(item => toBrowseFilm(item, { includeRawScore: false })),
    /** @deprecated since 1.9.2 — 兼容旧客户端字段，固定为空；新逻辑不要消费。 */
    adultFilms: [],
  }
}
