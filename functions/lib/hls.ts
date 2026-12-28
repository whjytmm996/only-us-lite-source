/**
 * m3u8 / 分片同源代理（Pages Functions 侧）。
 *
 * 解决两个必现问题：
 * 1. 采集站的 m3u8 与 TS 分片没有 CORS 头，浏览器直连读不到；
 * 2. HTTPS 页面不能播 HTTP 流（混合内容），由服务端取流再以 HTTPS 返回。
 *
 * 授权：配置了 HLS_SIGN_KEY（或 SESSION_SECRET）时，代理地址必须带按「主机名」签发的能力签名，
 * 没有签名或主机不符一律 403。签名按主机授权、不设过期，所以同一集在两端算出来完全一致，
 * 也不会因为播放列表里有几百个分片而把 CPU 花在逐个签名上。
 */

const PROXY_PATH = '/api/hls'
const UPSTREAM_TIMEOUT_MS = 15000
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const PRIVATE_HOST_RE =
  /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\])$|\.local$/i
// 上游「就是不给你看」的状态：换一条线比原地重试有用。
const BLOCKED_UPSTREAM = new Set([401, 403, 404, 410, 444])

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'content-length, content-range, accept-ranges',
}

const KEY_CACHE = new Map<string, CryptoKey>()

export type HlsEnv = {
  HLS_SIGN_KEY?: string
  SESSION_SECRET?: string
}

export type HlsSigner = {
  enabled: boolean
  /** 给一个绝对地址生成代理路径（带签名，未配置密钥时就是普通代理路径）。 */
  path(target: string): Promise<string>
}

function jsonError(message: string, status: number, extra?: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ error: message, code: 'hls_proxy_error', ...extra }), {
    status,
    headers: { ...CORS_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function toBase64Url(bytes: ArrayBuffer): string {
  let binary = ''
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
    const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4))
    return Uint8Array.from(binary, char => char.charCodeAt(0))
  } catch {
    return null
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  const cached = KEY_CACHE.get(secret)
  if (cached) return cached
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
  KEY_CACHE.set(secret, key)
  return key
}

export function hlsSecret(env: HlsEnv): string {
  return (env.HLS_SIGN_KEY || env.SESSION_SECRET || '').trim()
}

/** 一次请求内复用同一个签名器：主机名相同的地址只算一次 HMAC。 */
export async function createSigner(env: HlsEnv): Promise<HlsSigner> {
  const secret = hlsSecret(env)
  if (!secret) {
    return {
      enabled: false,
      path: async target => `${PROXY_PATH}?url=${encodeURIComponent(target)}`,
    }
  }

  const key = await hmacKey(secret)
  const cache = new Map<string, string>()

  return {
    enabled: true,
    async path(target: string) {
      const host = new URL(target).hostname
      let signature = cache.get(host)
      if (!signature) {
        signature = toBase64Url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(host)))
        cache.set(host, signature)
      }
      return `${PROXY_PATH}?h=${encodeURIComponent(host)}&sig=${signature}&url=${encodeURIComponent(target)}`
    },
  }
}

async function verifySignature(target: URL, requestedHost: string, signature: string, secret: string): Promise<boolean> {
  if (target.hostname !== requestedHost) return false
  const bytes = fromBase64Url(signature)
  if (!bytes) return false
  try {
    return await crypto.subtle.verify(
      'HMAC',
      await hmacKey(secret),
      bytes,
      new TextEncoder().encode(requestedHost),
    )
  } catch {
    return false
  }
}

/** 把播放列表里的相对地址、绝对地址和 URI="..." 全部换成站内代理地址（异步签名，主机名有缓存）。 */
export async function rewritePlaylist(
  playlist: string,
  base: string,
  sign: (target: string) => Promise<string>,
): Promise<string> {
  const rewrite = async (value: string): Promise<string | null> => {
    try {
      return await sign(new URL(value, base).toString())
    } catch {
      return null
    }
  }

  const output: string[] = []
  for (const line of playlist.split('\n')) {
    const entry = line.trim()
    if (!entry) {
      output.push(line)
      continue
    }

    if (entry.startsWith('#')) {
      // #EXT-X-KEY / #EXT-X-MAP / #EXT-X-MEDIA 里的 URI
      let rebuilt = ''
      let cursor = 0
      for (const match of entry.matchAll(/URI="([^"]*)"/g)) {
        const start = match.index ?? 0
        rebuilt += entry.slice(cursor, start)
        const next = await rewrite(match[1])
        rebuilt += next ? `URI="${next}"` : match[0]
        cursor = start + match[0].length
      }
      output.push(rebuilt + entry.slice(cursor))
      continue
    }

    output.push((await rewrite(entry)) ?? line)
  }

  return output.join('\n')
}

export async function proxyHls(request: Request, url: URL, env: HlsEnv): Promise<Response> {
  const raw = url.searchParams.get('url') ?? ''
  let target: URL
  try {
    target = new URL(raw)
  } catch {
    return jsonError('url 参数不是合法地址', 400)
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return jsonError('只代理 http / https 地址', 400)
  }
  if (PRIVATE_HOST_RE.test(target.hostname)) {
    return jsonError('该地址不在允许代理的范围', 403)
  }

  const secret = hlsSecret(env)
  if (secret) {
    const host = url.searchParams.get('h') ?? ''
    const signature = url.searchParams.get('sig') ?? ''
    if (!host || !signature || !(await verifySignature(target, host, signature, secret))) {
      return jsonError('代理地址缺少有效签名', 403)
    }
  }

  const headers = new Headers({ 'user-agent': UA, accept: '*/*', referer: `${target.origin}/` })
  const range = request.headers.get('range')
  if (range) headers.set('range', range)

  let upstream: Response
  try {
    upstream = await fetch(target.toString(), {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
  } catch (error) {
    const timeout = error instanceof Error && error.name === 'TimeoutError'
    return jsonError(timeout ? '上游拉流超时' : '上游拉流失败', timeout ? 504 : 502)
  }

  if (!upstream.ok && upstream.status !== 206) {
    await upstream.body?.cancel()
    // 源站硬拒绝（防盗链/风控 444、404 之类）不是「网络抖一下」：把 4xx 映射成 403，
    // 前端才会一次就换线；继续用 502 会被当成可重试，白等三轮还停在死线上。
    const blocked = BLOCKED_UPSTREAM.has(upstream.status)
    return jsonError(`上游返回 HTTP ${upstream.status}`, blocked ? 403 : 502, {
      upstream: upstream.status,
      blocked,
    })
  }

  const finalUrl = upstream.url || target.toString()
  const contentType = upstream.headers.get('content-type') ?? ''
  const isPlaylist = /mpegurl/i.test(contentType) || /\.m3u8(?:[?#]|$)/i.test(finalUrl)

  if (isPlaylist) {
    const playlist = await upstream.text()
    if (!playlist.includes('#EXTM3U')) {
      return new Response(playlist, {
        status: 502,
        headers: { ...CORS_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    const signer = await createSigner(env)
    const rewritten = await rewritePlaylist(playlist, finalUrl, target_ => signer.path(target_))
    return new Response(rewritten, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }

  const passthrough = new Headers(CORS_HEADERS)
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const value = upstream.headers.get(name)
    if (value) passthrough.set(name, value)
  }
  if (!passthrough.has('content-type')) passthrough.set('content-type', 'application/octet-stream')
  passthrough.set('cache-control', 'public, max-age=600')

  return new Response(upstream.body, { status: upstream.status, headers: passthrough })
}
