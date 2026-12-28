import { useLayoutEffect, useRef } from 'react'

/**
 * 原生 <dialog> 模态生命周期：挂载即 showModal，卸载即 close。
 * 顶层渲染、焦点圈定、背景 inert、Esc 与手机返回手势关闭全部交给浏览器。
 * 浏览器在元素已从 React 树移除后才 close 时不会把焦点还给触发元素，这里只在该缺口补一次。
 */
export function useNativeDialog<T extends HTMLDialogElement>(active = true) {
  const ref = useRef<T>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!active || !dialog) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!dialog.open) dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
      const focusLost = () => {
        const activeEl = document.activeElement
        return !activeEl || activeEl === document.body
      }
      const restore = () => {
        if (!previousFocus?.isConnected || previousFocus === document.body) return
        if (focusLost()) previousFocus.focus({ preventScroll: true })
      }
      restore()
      // 详情页关闭时触发按钮所在 Hero 可能仍处于 inert，等这一帧 React 提交完再补一次。
      if (!previousFocus?.isConnected) return
      requestAnimationFrame(() => {
        if (previousFocus.isConnected && previousFocus.closest('[inert]') === null) restore()
      })
    }
  }, [active])
  return ref
}