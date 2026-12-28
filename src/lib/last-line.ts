/**
 * 记住每部片上次真正出过帧的线路。
 *
 * 不做并行探测：采集站经不起并发拉流，触发限流反而会把能看的线路拖死。
 * 这里只把「已经验证成功」的结果记下来，同一部片下次默认还用它——
 * 少一次手动挑线路，也不增加任何网络请求。
 */
const KEY = 'only-us-last-line-v1'
const LIMIT = 60

type Entry = { id: string; at: number }
type Store = { v: 1; items: Record<string, Entry> }

function read(): Store {
  try {
    const raw = window.localStorage.getItem(KEY)
    if (!raw) return { v: 1, items: {} }
    const parsed = JSON.parse(raw) as Store
    if (!parsed || parsed.v !== 1 || !parsed.items || typeof parsed.items !== 'object') return { v: 1, items: {} }
    return parsed
  } catch {
    // 隐私模式禁用存储：读不到就当没记过，不影响播放
    return { v: 1, items: {} }
  }
}

export function lastLineOf(filmId: string): string | null {
  if (!filmId) return null
  const store = read()
  return store.items[filmId]?.id ?? null
}

export function rememberLine(filmId: string, sourceId: string): void {
  if (!filmId || !sourceId) return
  try {
    const store = read()
    const existing = store.items[filmId]
    if (existing?.id === sourceId && Date.now() - existing.at < 60_000) return
    store.items[filmId] = { id: sourceId, at: Date.now() }
    // 只留最近 60 部：超过就丢最久没用过的，别让 localStorage 无限长。
    const kept = Object.entries(store.items)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, LIMIT)
    store.items = Object.fromEntries(kept)
    window.localStorage.setItem(KEY, JSON.stringify(store))
  } catch {
    // 存不下就算了，本次播放不受影响
  }
}
