import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './design-system.css'
import App from './App.tsx'
import { APP_VERSION } from './version'
import { initMotion } from './lib/motion'

document.documentElement.dataset.appVersion = APP_VERSION
// 必须在首帧渲染前挂上 html.motion：滚动显现的初始隐藏态由它启用，避免内容先闪一下再消失。
initMotion()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// 首帧已经落进 DOM，让开机占位淡出后再撤掉，别让它盖住真内容。
requestAnimationFrame(() => {
  const boot = document.getElementById('boot')
  if (!boot) return
  boot.classList.add('is-out')
  window.setTimeout(() => boot.remove(), 360)
})

// 仅生产构建注册 Service Worker（可安装 + 离线壳）；vite dev 不注册，避免干扰热更新。
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  })

  // 新代际的 SW 接管后，页面手里还是旧 index.html：它引用的旧 hash 资产在新部署里已经不存在，
  // 表现就是「白屏 / 点了没反应，清缓存才好」。接管即自动刷新一次，每个会话只来一次。
  // 首次访问没有旧 SW（controller 为空），接管时不需要刷；只有「旧壳被新 SW 换掉」才刷。
  const hadController = Boolean(navigator.serviceWorker.controller)
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return
    if (sessionStorage.getItem('onlyus.swReloaded') === '1') return
    // 正在放片就别打断；等这一轮播完或用户下次打开再刷。
    const video = document.querySelector('video')
    if (video && !video.paused) return
    sessionStorage.setItem('onlyus.swReloaded', '1')
    window.location.reload()
  })

  // 兜底：分包加载 404（旧壳引用了新部署里没有的 hash）时也一样刷新一次。
  window.addEventListener('vite:preloadError', (event) => {
    if (sessionStorage.getItem('onlyus.swReloaded') === '1') return
    event.preventDefault()
    sessionStorage.setItem('onlyus.swReloaded', '1')
    window.location.reload()
  })
}