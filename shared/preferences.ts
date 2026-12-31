/** 前台设置页与后台只读口径共用的默认偏好：禁止两边各写一份。 */
export type AppPreferences = {
  /** 画质偏好：开启时优先最高清晰度（HLS 自动档仍可手动覆盖）。 */
  preferHighQuality: boolean
  /** 起播失败自动按测速/可用顺序换线；关闭后只停下给原因，由用户手动选线。 */
  autoFailover: boolean
  /** 房间换线/同步提示；关闭后不弹非必要的同步提示条。 */
  syncNotice: boolean
}

export const DEFAULT_PREFERENCES: AppPreferences = {
  preferHighQuality: true,
  autoFailover: true,
  syncNotice: true,
}

export const PREFERENCE_LABELS: Record<keyof AppPreferences, string> = {
  preferHighQuality: '画质偏好',
  autoFailover: '自动换线',
  syncNotice: '同步提示',
}
