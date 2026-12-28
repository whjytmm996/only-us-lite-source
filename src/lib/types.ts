export type SyncEvent =
  | 'load'
  | 'play'
  | 'pause'
  | 'seek'
  | 'playbackRate'
  | 'sourceChange'
  | 'lineIssue'
  | 'countdown'
  | 'ready'
  | 'leave'
  | 'tick'
  | 'idle'

export type ReactionKind = 'laugh' | 'scared' | 'heart'

export type ReactionPayload = {
  id: string
  kind: ReactionKind
  emoji: string
  at: number
}

/** 房间共享的线路摘要：加入者本机没有采集站索引时，靠它还原在线片源身份并换线。 */
export type RoomSourceRef = {
  id: string
  name: string
  url: string
  /** 站内代理地址：直连被源站拒时切换用。 */
  proxyUrl?: string
  /** 原始直连地址：代理出口被源站风控时回退用。 */
  directUrl?: string
}

/** 非房主在房主离线宽限期满后接管换线的审计标记，随房间状态持久化并写入服务端安全事件。 */
export type RoomTakeover = {
  peerId: string
  at: number
  baseVersion: number
  reason: string
}

export type RoomState = {
  filmId: string
  sourceId: string
  url: string
  title: string
  paused: boolean
  time: number
  playbackRate: number
  ts: number
  /** 来源适配器类型，只用于接收端恢复真实来源身份，不含凭据。 */
  sourceProvider?: 'manual' | 'm3u' | 'tmdb'
  /** 当前影片的全部线路（A 端进房/换线时随状态带上），最多 12 条。 */
  sourceList?: RoomSourceRef[]
  /** 本次房间被任一端反馈「有水印」的线路（lineId），双端默认收进更多线路并避开。 */
  dirtyLines?: string[]
  /** 单端播放失败时上报给房间，由房主统一决定换到哪条线；禁止两端各自偷偷换线。 */
  lineIssue?: { lineId: string; reason: string; at: number; by: string } | null
  /** 非房主端在房主离线宽限期满后接管的标记；普通操作不携带。 */
  takeover?: RoomTakeover | null
  /** Lamport clock：显式操作 +1，与 seq 独立。 */
  clock: number
  /** 同一 actor 的事件序号，只用于重放检测。 */
  seq: number
  /** 本机客户端 ID，作为冲突裁决 actorId。 */
  by: string
  event: SyncEvent
}

export const EMPTY_STATE: RoomState = {
  filmId: '',
  sourceId: '',
  url: '',
  title: '',
  paused: true,
  time: 0,
  playbackRate: 1,
  ts: 0,
  clock: 0,
  seq: 0,
  by: '',
  event: 'idle',
}

export type RoomStatus = 'connecting' | 'waiting' | 'connected' | 'error'
