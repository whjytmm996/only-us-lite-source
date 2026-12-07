import { getSetting, saveSetting } from './db'

/** 用户偏好。只放真正会影响本机体验的开关，不引入需要服务端参与的项。 */
export type Prefs = {
  /** 关掉全站过渡与入场动画（系统层 prefers-reduced-motion 之外的用户自选） */
  reduceMotion: boolean
}

export const DEFAULT_PREFS: Prefs = {
  reduceMotion: false,
}

const PREFS_KEY = 'prefs.v1'

export async function loadPrefs(): Promise<Prefs> {
  const saved = await getSetting<Partial<Prefs>>(PREFS_KEY)
  return { ...DEFAULT_PREFS, ...(saved ?? {}) }
}

export async function savePrefs(next: Prefs): Promise<void> {
  await saveSetting(PREFS_KEY, next)
}

/** 把偏好落到根节点，CSS 只认这个 class。 */
export function applyPrefs(next: Prefs): void {
  document.documentElement.classList.toggle('reduce-motion', next.reduceMotion)
}
