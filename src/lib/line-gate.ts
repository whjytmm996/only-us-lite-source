import type { PlaybackSource } from './library'
import { parseCmsSourceId } from './cms'
import { lineCleanlinessOf } from './line-cleanliness'

// v2：按「线路 + 干净度」全站记住，不再按每部片重复弹；localStorage 跨会话生效。
const ACK_KEY = 'only-us-line-gate-ack-v2'
const MAX_ACKS = 200

export type LinePlayRisk = {
  lineId: string
  sourceName: string
  cleanliness: 'unknown' | 'dirty'
  ackKey: string
}

function readAcks(): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(ACK_KEY)
    if (!raw) return []
    const list = JSON.parse(raw) as unknown
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/**
 * 开播前的线路风险判定：
 * - 已验证：直接放行；
 * - 未抽检 / 已标水印：同一线路只确认一次；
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
    ackKey: `${parsed.lineId}::${cleanliness}`,
  }
}

export function isLinePlayAcked(ackKey: string): boolean {
  return readAcks().includes(ackKey)
}

export function ackLinePlay(ackKey: string): void {
  if (typeof window === 'undefined' || !ackKey) return
  try {
    const next = [ackKey, ...readAcks().filter(item => item !== ackKey)].slice(0, MAX_ACKS)
    window.localStorage.setItem(ACK_KEY, JSON.stringify(next))
  } catch {
    // 隐私模式或存储受限时只放弃本机记住，不影响继续播放。
  }
}
