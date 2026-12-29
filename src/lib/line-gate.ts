import type { PlaybackSource } from './library'
import { parseCmsSourceId } from './cms'
import { lineCleanlinessOf } from './line-cleanliness'

const ACK_KEY = 'only-us-line-gate-ack-v1'
const MAX_ACKS = 40

export type LinePlayRisk = {
  lineId: string
  sourceName: string
  cleanliness: 'unknown' | 'dirty'
  ackKey: string
}

function readAcks(): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.sessionStorage.getItem(ACK_KEY)
    if (!raw) return []
    const list = JSON.parse(raw) as unknown
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/**
 * 开播前的线路风险判定：
 * - 已验证·画面干净：直接放行；
 * - 未抽检 / 已标水印：需要先确认一次，不静默起播；
 * - 非采集站线路（手动直链、本机片源）：不拦。
 */
export function cmsLinePlayRisk(source: Pick<PlaybackSource, 'id' | 'name'> & { filmId?: string }, titleName?: string): LinePlayRisk | null {
  const parsed = parseCmsSourceId(source.id)
  if (!parsed) return null
  const sourceName = source.name.split(' · ')[0]?.trim() || source.name
  const cleanliness = lineCleanlinessOf(parsed.lineId, sourceName, titleName)
  if (cleanliness === 'clean') return null
  return {
    lineId: parsed.lineId,
    sourceName,
    cleanliness,
    // 确认按「线路 + 影片」记，不跨片免提示：同一线路换一部片仍需重新确认。
    ackKey: `${parsed.lineId}::${source.filmId ?? titleName ?? ''}::${cleanliness}`,
  }
}

export function isLinePlayAcked(ackKey: string): boolean {
  return readAcks().includes(ackKey)
}

export function ackLinePlay(ackKey: string): void {
  if (typeof window === 'undefined' || !ackKey) return
  try {
    const next = [ackKey, ...readAcks().filter(item => item !== ackKey)].slice(0, MAX_ACKS)
    window.sessionStorage.setItem(ACK_KEY, JSON.stringify(next))
  } catch {
    // 隐私模式或存储受限时只放弃本次会话免提示，不影响继续播放。
  }
}
