import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { APP_VERSION } from './version'

document.documentElement.dataset.appVersion = APP_VERSION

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
}
