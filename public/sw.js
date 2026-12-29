// 保守 Service Worker：只为可安装 + 秒开 + 离线壳。
// 应用页面导航：5 分钟内重复打开直接用缓存的壳（立刻显示），超过 5 分钟先拿最新 HTML（部署后最迟 5 分钟生效），网络失败回退到缓存。
// 只有真正的应用页面（/、/index.html、/m/*）才走导航壳；/build.json、/version.json、/sw.js 等非页面文件一律直连网络，绝不写进 HTML 壳缓存。
// 静态资产 cache-first；API / room / hls / admin 与所有跨域请求一律 bypass，绝不缓存，保证同步与片源新鲜。
// 占位由 scripts/stamp-sw.mjs 在构建后替换为产物内容指纹，改包必换代际，无需手工递增版本号。
const CACHE = 'only-us-shell-__REV__'
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/favicon.svg', '/icon-192.png', '/icon-512.png']
const NAV_FRESH_MS = 5 * 60 * 1000
const NAV_KEY = '/index.html'

function isAppNavigation(pathname) {
  return pathname === '/' || pathname === '/index.html' || pathname.startsWith('/m/')
}

function isHtmlResponse(res) {
  return Boolean(res && res.ok && /^text\/html\b/i.test(res.headers.get('content-type') ?? ''))
}

self.addEventListener('install', event => {
  self.skipWaiting()
  event.waitUntil(
    caches.open(CACHE)
      .then(async cache => {
        await cache.addAll(SHELL).catch(() => {})
        // 安装时缓存的页面框架记上时间：刚装好就算「新鲜」，第二次打开直接用缓存。
        const shell = await cache.match(NAV_KEY, { ignoreSearch: true })
        if (!shell) return
        const headers = new Headers(shell.headers)
        headers.set('x-sw-cached-at', String(Date.now()))
        await cache.put(NAV_KEY, new Response(shell.body, { status: shell.status, statusText: shell.statusText, headers }))
      })
      .catch(() => {}),
  )
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

const OFFLINE_HTML =
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>离线</title>' +
  '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0c12;color:#e6e8f0;font:16px/1.6 system-ui,-apple-system,sans-serif">' +
  '<p style="opacity:.8">现在连不上网络，这台设备还没缓存过页面。<br>联网后再打开一次，之后就能离线秒开。</p></body>'

async function handleNavigate(req) {
  const cache = await caches.open(CACHE)
  const hit = await cache.match(NAV_KEY, { ignoreSearch: true }).catch(() => undefined)
  const cachedAt = Number(hit?.headers.get('x-sw-cached-at') ?? 0)
  // 刚缓存过的壳直接用：从国内访问每个请求都要绕到海外节点，省掉这一次往返就是秒开。
  if (hit && Date.now() - cachedAt < NAV_FRESH_MS) return hit

  try {
    const res = await fetch(req)
    // 只有 HTML 响应才允许进 NAV_KEY 壳缓存；JSON/图片等即使因为异常路由落到这里，也绝不覆盖首页壳。
    if (isHtmlResponse(res)) {
      // 网络响应的响应头是只读的，改不了；要记「什么时候缓存的」，得另建一份带新头的副本存进去。
      const clone = res.clone()
      const headers = new Headers(clone.headers)
      headers.set('x-sw-cached-at', String(Date.now()))
      const copy = new Response(clone.body, { status: clone.status, statusText: clone.statusText, headers })
      await cache.put(NAV_KEY, copy).catch(() => {})
    }
    return res
  } catch {
    // 网络失败：有缓存就用缓存（哪怕旧一点），没有才给离线提示。
    if (hit) return hit
    return new Response(OFFLINE_HTML, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }
}

self.addEventListener('fetch', event => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (/^\/(api|room|hls|admin)(\/|$)/.test(url.pathname)) return
  // 发布指纹/版本/注册脚本必须永远直连网络；不能被 cache-first 或导航壳命中。
  if (/^\/(build\.json|version\.json|sw\.js)$/.test(url.pathname)) return

  if (req.mode === 'navigate') {
    // 只有应用页面走导航壳；直接打开 /build.json 之类的导航请求交给浏览器直连网络。
    if (isAppNavigation(url.pathname)) event.respondWith(handleNavigate(req))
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
