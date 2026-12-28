/**
 * 双人房「非房主端」接管决策：
 * - 房主在场：guest 只上报 lineIssue，等房主统一换线。
 * - 房主刚离线：保留 30 秒宽限期，避免房主 10 秒内重连回来时 guest 已切线造成双头决策。
 * - 房主离线超过宽限期：允许 guest 接管；接管必须带 room version CAS 与 takeover 元数据（后端写审计）。
 * - 从未观察到房主（例如冷房/测试种子房）：视为已经过宽限期，允许接管；CAS + 房主回来后的权威状态对齐兜底。
 * - solo 房间不参与：没有房主/访客概念，本端直接控线。
 */
export const HOST_OFFLINE_GRACE_MS = 30_000

export type GuestTakeoverReason =
  | 'solo'
  | 'host'
  | 'partner-present'
  | 'host-offline-grace'
  | 'grace-expired'
  | 'host-never-seen'

export type GuestTakeoverDecision = {
  allowed: boolean
  reason: GuestTakeoverReason
  remainingMs: number
}

export function guestTakeoverDecision(input: {
  solo: boolean
  isHost: boolean
  peerCount: number
  hostLastSeenAt: number | null
  now: number
  graceMs?: number
}): GuestTakeoverDecision {
  const graceMs = input.graceMs ?? HOST_OFFLINE_GRACE_MS
  if (input.solo) return { allowed: true, reason: 'solo', remainingMs: 0 }
  if (input.isHost) return { allowed: true, reason: 'host', remainingMs: 0 }
  if (input.peerCount > 0) return { allowed: false, reason: 'partner-present', remainingMs: 0 }
  if (input.hostLastSeenAt == null) return { allowed: true, reason: 'host-never-seen', remainingMs: 0 }
  const elapsed = Math.max(0, input.now - input.hostLastSeenAt)
  if (elapsed < graceMs) {
    return { allowed: false, reason: 'host-offline-grace', remainingMs: graceMs - elapsed }
  }
  return { allowed: true, reason: 'grace-expired', remainingMs: 0 }
}

export function takeoverNoticeText(reason: GuestTakeoverReason): string {
  if (reason === 'grace-expired') return '房主离线已超过 30 秒，已自动换线并同步到房间；房主回来后会跟随房间状态（已写入接管审计）'
  if (reason === 'host-never-seen') return '房主不在场，已自动换线并同步到房间（已写入接管审计）'
  return '本端接管换线并已同步到房间'
}