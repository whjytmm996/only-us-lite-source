import { clientIp, isBlocked, recordBlockedHit, recordVisit } from './lib/access'

/**
 * 页面级访问控制 + 访客记录：
 * - 黑名单 IP 在页面入口直接 403，不再先发整站壳子；/admin 例外，避免误封自己后无法解封；
 * - 只记录页面导航（GET + text/html），/api 与静态资源直接跳过；
 * - 先让响应返回，再 waitUntil 写 D1，不增加首屏延迟；
 * - 任何异常静默，记录失败不影响站点。
 */
type Ctx = {
  request: Request
  env: Parameters<typeof recordVisit>[0]
  next: () => Promise<Response>
  waitUntil: (promise: Promise<unknown>) => void
}

function blockedPage(): Response {
  return new Response(
    `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>访问受限 · 一起看</title>
<style>
  html{background:#07080c;color:#f5f5f7;font:15px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
  body{min-height:100vh;margin:0;display:grid;place-items:center;padding:24px}
  main{width:min(420px,100%);border:1px solid #ffffff1a;border-radius:24px;background:#111219;padding:32px;box-shadow:0 24px 80px #0008}
  h1{margin:0 0 10px;font-size:26px;letter-spacing:-.02em}
  p{margin:0;color:#9b9ba4}
  .mark{display:inline-flex;width:38px;height:38px;border-radius:12px;background:#ff453a1a;color:#ff6961;align-items:center;justify-content:center;font-size:19px;margin-bottom:18px}
</style>
</head>
<body>
<main>
  <div class="mark" aria-hidden="true">!</div>
  <h1>访问受限</h1>
  <p>这个网络地址已被站点限制访问。如果你认为这是误判，请联系站点维护者。</p>
</main>
</body>
</html>`,
    {
      status: 403,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'strict-origin-when-cross-origin',
        // 403 时清掉 Cache API，避免已装 SW 的旧壳继续把页面顶出来；不动 localStorage，保留本机设置。
        'clear-site-data': '"cache"',
      },
    },
  )
}

export const onRequest = async (ctx: Ctx): Promise<Response> => {
  const { request } = ctx
  const url = new URL(request.url)
  // 1.9.27：只让页面文档经过封禁检查与访客记录；带扩展名的静态资源（/assets、/fonts、/sw.js、图片、json 等）
  // 直接放行，避免每个资源请求都走一次 D1 黑名单查询，降低首屏资源延迟与 React 接管时间。
  const isStaticAsset = /\.[a-z0-9]{1,8}$/i.test(url.pathname) && url.pathname !== '/index.html'
  const navigation = request.method === 'GET' && !url.pathname.startsWith('/api/') && !isStaticAsset
  if (!navigation) return ctx.next()

  const adminPath = url.pathname === '/admin' || url.pathname === '/admin/'
  if (!adminPath && await isBlocked(ctx.env, clientIp(request))) {
    ctx.waitUntil(recordBlockedHit(ctx.env, request))
    return blockedPage()
  }

  const response = await ctx.next()
  ctx.waitUntil(recordVisit(ctx.env, request, response))
  return response
}
