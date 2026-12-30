import { useEffect, useState } from 'react'

/**
 * 动效偏好跟随系统「减弱动态效果」，不再提供站内开关。
 * CSS 只认根节点的 .reduce-motion 类名；用户改了系统设置也即时生效。
 */
export function applySystemMotionPreference(): () => void {
  const query = window.matchMedia('(prefers-reduced-motion: reduce)')
  const apply = () => {
    document.documentElement.classList.toggle('reduce-motion', query.matches)
  }
  apply()
  query.addEventListener('change', apply)
  return () => query.removeEventListener('change', apply)
}

/** 站内偏好：全部只存本机，改完立即生效，跨刷新保留。 */
export type AppPreferences = {
  /** 画质偏好：开启时优先最高清晰度（HLS 自动档仍可手动覆盖）。 */
  preferHighQuality: boolean
  /** 起播失败自动按测速/可用顺序换线；关闭后只停下给原因，由用户手动选线。 */
  autoFailover: boolean
  /** 房间换线/同步提示；关闭后不弹非必要的同步提示条。 */
  syncNotice: boolean
}

const PREF_KEY = 'only-us-preferences-v1'
const PREF_EVENT = 'only-us-preferences-change'
const DEFAULT_PREFS: AppPreferences = { preferHighQuality: true, autoFailover: true, syncNotice: true }

export function readPreferences(): AppPreferences {
  try {
    const raw = window.localStorage.getItem(PREF_KEY)
    if (!raw) return { ...DEFAULT_PREFS }
    const parsed = JSON.parse(raw) as Partial<AppPreferences>
    return {
      preferHighQuality: typeof parsed.preferHighQuality === 'boolean' ? parsed.preferHighQuality : DEFAULT_PREFS.preferHighQuality,
      autoFailover: typeof parsed.autoFailover === 'boolean' ? parsed.autoFailover : DEFAULT_PREFS.autoFailover,
      syncNotice: typeof parsed.syncNotice === 'boolean' ? parsed.syncNotice : DEFAULT_PREFS.syncNotice,
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

export function writePreferences(patch: Partial<AppPreferences>): AppPreferences {
  const next = { ...readPreferences(), ...patch }
  try {
    window.localStorage.setItem(PREF_KEY, JSON.stringify(next))
  } catch {
    /* 隐私模式写不进去：本次会话仍生效 */
  }
  window.dispatchEvent(new CustomEvent(PREF_EVENT, { detail: next }))
  return next
}

export function subscribePreferences(listener: (prefs: AppPreferences) => void): () => void {
  const onCustom = (event: Event) => listener((event as CustomEvent<AppPreferences>).detail ?? readPreferences())
  const onStorage = (event: StorageEvent) => {
    if (event.key === PREF_KEY) listener(readPreferences())
  }
  window.addEventListener(PREF_EVENT, onCustom)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(PREF_EVENT, onCustom)
    window.removeEventListener('storage', onStorage)
  }
}

export function usePreferences() {
  const [prefs, setPrefs] = useState<AppPreferences>(() => readPreferences())
  useEffect(() => subscribePreferences(setPrefs), [])
  return [prefs, writePreferences] as const
}
