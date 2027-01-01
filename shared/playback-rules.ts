/**
 * 起播与可播标签的唯一硬口径（客户端、服务端、审计共用）。
 *
 * 真实播放成功 = 客户端已解码首帧，且连续播放 >= 5 秒没有致命错误。
 * 只有满足这个定义的成功才写「可播」；可播标签 72 小时后过期降级为「待验证」。
 */
export const PLAYBACK_SUCCESS_CONFIRM_MS = 5000
export const PLAYABLE_TAG_TTL_MS = 72 * 60 * 60 * 1000
export const FIRST_FRAME_TAG_TTL_MS = 24 * 60 * 60 * 1000
export const PLAYBACK_HEALTH_WINDOW_MS = 24 * 60 * 60 * 1000
export const LINE_CIRCUIT_FAIL_THRESHOLD = 2
export const LINE_CIRCUIT_COOLDOWN_MS = 30 * 60 * 1000
export const LINE_CIRCUIT_PROBE_WINDOW_MS = 90 * 1000
export const STARTUP_FIRST_FRAME_DEADLINE_MS = 8000
export const MAX_STARTUP_LINES = 3

export type CanonicalRatingSource = 'tmdb' | 'douban'
export type CanonicalRating = {
  source: CanonicalRatingSource
  label: 'TMDB' | '豆瓣'
  value: number
}

 /** 满分/接近满分但票数不够：不把 9.9/10.0 当权威分展示。 */
export function isReliableRating(value: unknown, voteCount?: unknown): boolean {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return false
  if (n < 9.9) return true
  const votes = Number(voteCount)
  return Number.isFinite(votes) && votes >= 5000
}

/**
 * 固定主源规则：TMDB 为主档，TMDB 没有可靠评分时才使用豆瓣回退分。
 * 实体只保存一个权威分；页面不得再用另一个数据源覆盖它。
 */
export function canonicalRatingFrom(item: {
  voteAverage?: unknown
  voteSource?: unknown
  verifiedBy?: unknown
  provider?: unknown
  voteCount?: unknown
}): CanonicalRating | null {
  const value = Number(item.voteAverage)
  if (!Number.isFinite(value) || value <= 0) return null
  const sourceRaw = typeof item.voteSource === 'string' && item.voteSource !== 'none'
    ? item.voteSource
    : typeof item.verifiedBy === 'string' && item.verifiedBy !== 'none'
      ? item.verifiedBy
      : item.provider === 'tmdb'
        ? 'tmdb'
        : ''
  const source: CanonicalRatingSource | null = sourceRaw === 'douban' ? 'douban' : sourceRaw === 'tmdb' ? 'tmdb' : null
  if (!source) return null
  if (!isReliableRating(value, item.voteCount)) return null
  return { source, label: source === 'douban' ? '豆瓣' : 'TMDB', value: Math.round(value * 10) / 10 }
}
