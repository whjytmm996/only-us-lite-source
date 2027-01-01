/**
 * 全站线路词表唯一真源（前台详情 / 房间 / 本机片源 / 后台共用）。
 * 抽检状态与速度/可用性是两个独立字段，禁止再拼成「未抽检·快」这类会互相覆盖的混合词。
 */
export const LINE_TRUST_LABELS = {
  clean: '已验证',
  unknown: '未抽检',
  dirty: '已标水印',
} as const

export type LineTrustState = keyof typeof LINE_TRUST_LABELS

export const LINE_HEALTH_LABELS = {
  fast: '快',
  ok: '可播',
  slow: '慢',
  pending: '待验证',
  locked: '已锁定',
  timeout: '超时',
  blocked: '源站拒',
  cors: '直连被拦',
  network: '连不上',
  empty: '无分片',
  unstable: '不稳',
} as const

export type LineHealthTone = 'fast' | 'ok' | 'slow' | 'bad' | 'locked' | 'checking'

/** 后台线路抽检字段（比前台多一个「已屏蔽」，前台不展示被屏蔽线路）。 */
export const SOURCE_CLEANLINESS_LABELS = {
  clean: LINE_TRUST_LABELS.clean,
  unknown: LINE_TRUST_LABELS.unknown,
  dirty: LINE_TRUST_LABELS.dirty,
  blocked: '已屏蔽',
} as const

/** 后台只读口径说明用：直接列同一套词，避免文档/面板各写各的。 */
export const LINE_VOCABULARY_LINES = [
  `抽检状态：${LINE_TRUST_LABELS.clean} / ${LINE_TRUST_LABELS.unknown} / ${LINE_TRUST_LABELS.dirty}（后台另有「${SOURCE_CLEANLINESS_LABELS.blocked}」）`,
  `速度/可用性：${LINE_HEALTH_LABELS.fast} / ${LINE_HEALTH_LABELS.ok} / ${LINE_HEALTH_LABELS.pending} / ${LINE_HEALTH_LABELS.slow} / ${LINE_HEALTH_LABELS.timeout} / ${LINE_HEALTH_LABELS.blocked} / ${LINE_HEALTH_LABELS.cors} / ${LINE_HEALTH_LABELS.network} / ${LINE_HEALTH_LABELS.empty} / ${LINE_HEALTH_LABELS.unstable} / ${LINE_HEALTH_LABELS.locked}`,
] as const
