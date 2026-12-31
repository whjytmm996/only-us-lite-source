/**
 * 片源线路干净度（A 批）。
 *
 * 关键口径：前台「已验证干净」只能来自后台线路级抽检（cleanLines），
 * 不再信任源站级白名单，也不使用任何内置 verified 默认值。
 * unknown 线路照样可播、可默认推荐（排序在 clean 之后），绝不会因为没抽检就把线路藏光。
 *
 * 两层来源：
 * 1) 服务端 /api/cms/cleanliness：cleanLines / dirtyLines / blockedLines + 已知脏源 tokens；
 * 2) 本机用户点「有水印」后记下的源站（localStorage），只做补充降权。
 */

import { LINE_TRUST_LABELS, type LineTrustState } from '../../shared/line-vocabulary'

const REMOTE_KEY = 'only-us-dirty-sources-v3'
const CLEAN_LINES_KEY = 'only-us-clean-lines-v1'
const DIRTY_LINES_KEY = 'only-us-dirty-lines-v1'
const BLOCKED_LINES_KEY = 'only-us-blocked-lines-v2'
const LOCAL_KEY = 'only-us-dirty-sources-local-v1'
const FETCH_AT_KEY = 'only-us-cleanliness-fetched-at-v3'
const DEFAULT_TOKENS = ['smxk5u7xq9gpl', '艾旦资源站', 'smx70m6s64qei', '豪华资源', 'smxk5u7xqz4m2', '豪华资源站']
const REFRESH_TTL = 60 * 1000

type LocalMark = { name?: string; at: number }

let remoteTokens: string[] | null = null
let remoteCleanLines: string[] = []
let remoteDirtyLines: string[] = []
let remoteBlockedLines: string[] = []
let localMarks: Record<string, LocalMark> = {}
let fetchedAt = 0
let loaded = false
let inflight: Promise<void> | null = null
const lineSourceNames = new Map<string, string>()
const sourceIdNames = new Map<string, string>()

function safeStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

function normalizeSourceName(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, '')
    .replace(/(资源站|资源)$/u, '')
    .toLowerCase()
}

export function parseDirtyTokens(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\n,，、;；]+/)
        .map(item => item.trim())
        .filter(item => item.length > 0 && item.length <= 80),
    ),
  ].slice(0, 80)
}

/** 片名归并键：与服务端 functions/lib/admin.ts 的 cleanScopeTitleKey 一致，用于按「片名 + 线路」匹配抽检记录。 */
export function cleanTitleKey(name?: string | null): string {
  return String(name || '')
    .toLowerCase()
    .replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）\[\]【】_/|]+/g, '')
    .replace(/^(.{2,}?)(?:国语|粤语|普通话|原声版?)$/u, '$1')
    .replace(/^(.{2,}?)(?:19|20)\d{2}$/u, '$1')
}

export function sourceKeyOfLineId(lineId: string): string {
  if (!lineId) return ''
  const cut = lineId.indexOf(':')
  return cut > 0 ? lineId.slice(0, cut) : lineId
}

function load(): void {
  if (loaded) return
  loaded = true
  const storage = safeStorage()
  if (!storage) return
  try {
    const rawRemote = storage.getItem(REMOTE_KEY)
    if (rawRemote) {
      const parsed = JSON.parse(rawRemote) as unknown
      if (Array.isArray(parsed)) remoteTokens = parsed.filter((item): item is string => typeof item === 'string')
    }
    const readList = (key: string) => {
      const raw = storage.getItem(key)
      if (!raw) return []
      try {
        const parsed = JSON.parse(raw) as unknown
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
      } catch {
        return []
      }
    }
    remoteCleanLines = readList(CLEAN_LINES_KEY)
    remoteDirtyLines = readList(DIRTY_LINES_KEY)
    remoteBlockedLines = readList(BLOCKED_LINES_KEY)
    const rawLocal = storage.getItem(LOCAL_KEY)
    if (rawLocal) {
      const parsed = JSON.parse(rawLocal) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        localMarks = parsed as Record<string, LocalMark>
      }
    }
    fetchedAt = Number(storage.getItem(FETCH_AT_KEY)) || 0
  } catch {
    remoteTokens = null
    remoteCleanLines = []
    remoteDirtyLines = []
    remoteBlockedLines = []
    localMarks = {}
    fetchedAt = 0
  }
}

function lineIdOfCleanKey(key: string): string {
  const idx = key.indexOf('::')
  return idx >= 0 ? key.slice(idx + 2) : key
}

function saveRemote(tokens: string[], cleanLines: string[], dirtyLines: string[], blockedLines: string[]): void {
  remoteTokens = [...new Set(tokens)]
  remoteDirtyLines = [...new Set(dirtyLines)]
  remoteBlockedLines = [...new Set(blockedLines)]
  remoteCleanLines = [...new Set(cleanLines)].filter(key => {
    const lineId = lineIdOfCleanKey(key)
    return !remoteBlockedLines.includes(lineId) && !remoteDirtyLines.includes(lineId) && !remoteDirtyLines.includes(key)
  })
  fetchedAt = Date.now()
  const storage = safeStorage()
  if (!storage) return
  try {
    storage.setItem(REMOTE_KEY, JSON.stringify(remoteTokens))
    storage.setItem(CLEAN_LINES_KEY, JSON.stringify(remoteCleanLines))
    storage.setItem(DIRTY_LINES_KEY, JSON.stringify(remoteDirtyLines))
    storage.setItem(BLOCKED_LINES_KEY, JSON.stringify(remoteBlockedLines))
    storage.setItem(FETCH_AT_KEY, String(fetchedAt))
  } catch {
    // 隐私模式/配额满：仅保留内存态
  }
}

function saveLocal(): void {
  const storage = safeStorage()
  if (!storage) return
  try {
    storage.setItem(LOCAL_KEY, JSON.stringify(localMarks))
  } catch {
    // ignore
  }
}

/** 记住线路 id → 源站名，供只有 lineId 的调用点判断源站是否在脏站名单里。 */
export function registerLineSource(lineId: string, sourceName?: string): void {
  if (!lineId || !sourceName) return
  lineSourceNames.set(lineId, sourceName)
  const sourceId = sourceKeyOfLineId(lineId)
  if (sourceId) sourceIdNames.set(sourceId, sourceName)
}

function matchesTokenList(tokens: string[], sourceId: string, sourceName?: string): boolean {
  const normalizedId = sourceId.trim().toLowerCase()
  const normalizedName = sourceName ? normalizeSourceName(sourceName) : ''
  for (const token of tokens) {
    if (!token) continue
    const normalizedToken = token.trim().toLowerCase()
    if (normalizedToken && normalizedId && normalizedToken === normalizedId) return true
    const normalizedTokenName = normalizeSourceName(token)
    if (normalizedTokenName && normalizedName && normalizedTokenName === normalizedName) return true
  }
  return false
}

function matchesDirty(sourceId: string, sourceName?: string): boolean {
  load()
  const tokenList = [...(remoteTokens ?? DEFAULT_TOKENS), ...Object.keys(localMarks), ...Object.values(localMarks).map(item => item.name ?? '')]
  return matchesTokenList(tokenList, sourceId, sourceName)
}

export type LineCleanliness = 'clean' | 'unknown' | 'dirty'

export function isLineBlocked(lineId: string): boolean {
  if (!lineId) return false
  load()
  return remoteBlockedLines.includes(lineId)
}

export function isSourceDirty(sourceId: string, sourceName?: string): boolean {
  if (!sourceId && !sourceName) return false
  const name = sourceName || (sourceId ? sourceIdNames.get(sourceId) : undefined)
  return matchesDirty(sourceId, name)
}

/** 兼容旧调用名：源站级 clean 不再产生任何 clean 结论。 */
export function isSourceVerifiedClean(): boolean {
  return false
}

export function isLineDirty(lineId: string, sourceName?: string, titleName?: string): boolean {
  if (!lineId) return false
  load()
  if (remoteBlockedLines.includes(lineId) || remoteDirtyLines.includes(lineId)) return true
  const titleKey = cleanTitleKey(titleName)
  if (titleKey && remoteDirtyLines.includes(`${titleKey}::${lineId}`)) return true
  const sourceId = sourceKeyOfLineId(lineId)
  const name = sourceName || lineSourceNames.get(lineId) || sourceIdNames.get(sourceId)
  return isSourceDirty(sourceId, name)
}

/** 只有后台抽检全部通过（三点 clean）才返回 true；优先匹配「片名 + 线路」，plain lineId 兼容旧数据/测试。 */
export function isLineVerifiedClean(lineId: string, titleName?: string): boolean {
  if (!lineId) return false
  load()
  if (isLineDirty(lineId, undefined, titleName)) return false
  if (remoteCleanLines.includes(lineId)) return true
  const titleKey = cleanTitleKey(titleName)
  return Boolean(titleKey) && remoteCleanLines.includes(`${titleKey}::${lineId}`)
}

/** 三态：dirty（已知脏/屏蔽）/ clean（后台三点抽检 clean）/ unknown（未实测，禁止标干净）。 */
export function lineCleanlinessOf(lineId: string, sourceName?: string, titleName?: string): LineCleanliness {
  if (isLineDirty(lineId, sourceName, titleName)) return 'dirty'
  if (isLineVerifiedClean(lineId, titleName)) return 'clean'
  return 'unknown'
}

export function lineCleanlinessLabel(lineId: string, sourceName?: string, titleName?: string): string {
  const state = lineCleanlinessOf(lineId, sourceName, titleName)
  return LINE_TRUST_LABELS[state]
}

/** 用户点「有水印」：把该站记进本机低干净度名单，后续同站线路也按脏线排序。 */
export function markLocalDirtySource(
  lineId: string,
  sourceName?: string,
): { sourceId: string; sourceName?: string } {
  load()
  const sourceId = sourceKeyOfLineId(lineId)
  if (!sourceId) return { sourceId: '', sourceName }
  const name = sourceName || lineSourceNames.get(lineId) || sourceIdNames.get(sourceId)
  localMarks[sourceId] = { ...(name ? { name } : {}), at: Date.now() }
  if (name) sourceIdNames.set(sourceId, name)
  if (lineId) lineSourceNames.set(lineId, name ?? lineSourceNames.get(lineId) ?? '')
  saveLocal()
  return { sourceId, sourceName: name }
}

export function unmarkLocalDirtySource(lineId: string): void {
  load()
  const sourceId = sourceKeyOfLineId(lineId)
  if (!sourceId) return
  delete localMarks[sourceId]
  saveLocal()
}

/** 拉服务端线路级干净度（60 秒节流）；失败保留上次缓存或内置脏源默认，不阻塞页面。 */
export async function refreshLineCleanliness(force = false): Promise<void> {
  load()
  if (typeof fetch !== 'function') return
  if (!force && fetchedAt > 0 && Date.now() - fetchedAt < REFRESH_TTL) return
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const response = await fetch('/api/cms/cleanliness', { headers: { accept: 'application/json' } })
      if (!response.ok) return
      const body = (await response.json()) as {
        sources?: unknown
        verifiedClean?: unknown
        cleanLines?: unknown
        dirtyLines?: unknown
        blockedLines?: unknown
      }
      if (Array.isArray(body?.sources)) {
        const sources = body.sources.filter((item): item is string => typeof item === 'string')
        const cleanLines = Array.isArray(body.cleanLines) ? body.cleanLines.filter((item): item is string => typeof item === 'string') : []
        const dirtyLines = Array.isArray(body.dirtyLines) ? body.dirtyLines.filter((item): item is string => typeof item === 'string') : []
        const blockedLines = Array.isArray(body.blockedLines) ? body.blockedLines.filter((item): item is string => typeof item === 'string') : []
        saveRemote(sources, cleanLines, dirtyLines, blockedLines)
      }
    } catch {
      // 环境问题不影响本地兜底
    } finally {
      inflight = null
    }
  })()
  return inflight
}

/** 仅测试/调试用：把当前内存与缓存状态重置，下一次重新读 localStorage。 */
export function resetLineCleanlinessForTest(): void {
  loaded = false
  remoteTokens = null
  remoteCleanLines = []
  remoteDirtyLines = []
  remoteBlockedLines = []
  localMarks = {}
  fetchedAt = 0
  lineSourceNames.clear()
  sourceIdNames.clear()
  inflight = null
}

/** 全站唯一线路信任标签：详情、房内顶部、右侧线路与错误卡都从这里取，禁止各写各的。 */
export function lineTrustLabel(lineId: string, sourceName?: string, titleName?: string): (typeof LINE_TRUST_LABELS)[LineTrustState] {
  const state = lineCleanlinessOf(lineId, sourceName, titleName)
  return LINE_TRUST_LABELS[state]
}
