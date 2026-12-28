/**
 * 片源站干净度名单（P0-1）。
 *
 * 两层来源：
 * 1) 服务端运行时配置 `cms_dirty_sources`（后台可增删，不用改代码）；
 * 2) 本机用户点「有水印」后记下的源站（localStorage）。
 * 行级水印标记继续由 line-probe 维护；这里只负责「源站 → 已知脏站」，
 * 这样同站的新线路第一次出现时也能自动排到干净线之后，不用等用户再踩一次坑。
 */

const REMOTE_KEY = 'only-us-dirty-sources-v1'
const LOCAL_KEY = 'only-us-dirty-sources-local-v1'
const FETCH_AT_KEY = 'only-us-dirty-sources-fetched-at'
const DEFAULT_TOKENS = ['smxk5u7xq9gpl', '艾旦资源站']
const REFRESH_TTL = 60 * 1000

type LocalMark = { name?: string; at: number }

let remoteTokens: string[] | null = null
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
  ].slice(0, 40)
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
    localMarks = {}
    fetchedAt = 0
  }
}

function saveRemote(tokens: string[]): void {
  remoteTokens = [...new Set(tokens)]
  fetchedAt = Date.now()
  const storage = safeStorage()
  if (!storage) return
  try {
    storage.setItem(REMOTE_KEY, JSON.stringify(remoteTokens))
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

function matchesTokens(sourceId: string, sourceName?: string): boolean {
  load()
  const tokenList = remoteTokens ?? DEFAULT_TOKENS
  if (tokenList.length === 0 && Object.keys(localMarks).length === 0) return false
  const normalizedId = sourceId.trim().toLowerCase()
  const normalizedName = sourceName ? normalizeSourceName(sourceName) : ''
  const allTokens = [...tokenList, ...Object.keys(localMarks), ...Object.values(localMarks).map(item => item.name ?? '')]
  for (const token of allTokens) {
    if (!token) continue
    const normalizedToken = token.trim().toLowerCase()
    if (normalizedToken && normalizedId && normalizedToken === normalizedId) return true
    const normalizedTokenName = normalizeSourceName(token)
    if (normalizedTokenName && normalizedName && normalizedTokenName === normalizedName) return true
  }
  return false
}

export function isSourceDirty(sourceId: string, sourceName?: string): boolean {
  if (!sourceId && !sourceName) return false
  const name = sourceName || (sourceId ? sourceIdNames.get(sourceId) : undefined)
  return matchesTokens(sourceId, name)
}

export function isLineDirty(lineId: string, sourceName?: string): boolean {
  if (!lineId) return false
  const sourceId = sourceKeyOfLineId(lineId)
  const name = sourceName || lineSourceNames.get(lineId) || sourceIdNames.get(sourceId)
  return isSourceDirty(sourceId, name)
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

/** 拉服务端名单（60 秒节流）；失败保留上次缓存或内置默认，不阻塞页面。 */
export async function refreshLineCleanliness(force = false): Promise<void> {
  load()
  if (typeof fetch !== 'function') return
  if (!force && fetchedAt > 0 && Date.now() - fetchedAt < REFRESH_TTL) return
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const response = await fetch('/api/cms/cleanliness', { headers: { accept: 'application/json' } })
      if (!response.ok) return
      const body = (await response.json()) as { sources?: unknown }
      if (Array.isArray(body?.sources)) {
        saveRemote(body.sources.filter((item): item is string => typeof item === 'string'))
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
  localMarks = {}
  fetchedAt = 0
  lineSourceNames.clear()
  sourceIdNames.clear()
  inflight = null
}