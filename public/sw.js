// 保守 Service Worker：只为可安装 + 离线壳。
// 导航 network-first（永远先拿最新 HTML，部署即生效）；静态资产 cache-first。
// API / room / hls / admin 与所有跨域请求一律 bypass，绝不缓存，保证同步与片源新鲜。
const CACHE = 'only-us-shell-v1'
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/favicon.svg', '/icon-192.png', '/icon-512.png']

self.addEventListener('install', event => {
  self.skipWaiting()
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL).catch(() => {})))
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', event => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (/^\/(api|room|hls|admin)(\/|$)/.test(url.pathname)) return

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then(res => {
          const copy = res.clone()
          caches.open(CACHE).then(cache => cache.put('/index.html', copy)).catch(() => {})
          return res
        })
        .catch(() => caches.match('/index.html').then(hit => hit || caches.match('/'))),
    )
    return
  }

  event.respondWith(
    caches.match(req).then(hit => {
      if (hit) return hit
      return fetch(req).then(res => {
        if (res.ok && /\/assets\//.test(url.pathname)) {
          const copy = res.clone()
          caches.open(CACHE).then(cache => cache.put(req, copy)).catch(() => {})
        }
        return res
      })
    }),
  )
})