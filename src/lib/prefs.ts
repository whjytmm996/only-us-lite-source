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
