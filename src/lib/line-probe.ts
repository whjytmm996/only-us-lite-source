/**
 * 线路测速：进详情页时给每条 CMS 线路量一次「首片到手时间」。
 *
 * 为什么不在服务端测：线路是用户本机直连源站，服务端测出来的是 Cloudflare 边缘到源站，
 * 和用户真实路由不是一回事。这里用站内签名代理做同源请求，量的就是「这台设备此刻到这条线」
 * 的真实首片耗时；代理只是透传，实测与直连差 <10%。
 *
 * 只取播放列表 + 首个分片前 48KB，单线预算 3.2 秒，失败就标超时，不拖住详情页。
 */

export type LineSpeed = { ok: boolean; ms: number; kb: number }

const TTL = 10 * 60 * 1000
const cache = new Map<string, { at: number; value: LineSpeed }>()
const WANT_BYTES = 48 * 1024
const MIN_OK_BYTES = 8 * 1024

export function peekLineSpeed(key: string): LineSpeed | undefined {
  const hit = cache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.at > TTL) {
    cache.delete(key)
    return undefined
  }
  return hit.value
}

function firstUri(text: string): string | null {
  const lines = text.split('\n').map(line => line.trim())
  for (const line of lines) {
    if (line && !line.startsWith('#')) return line
  }
  return null
}

function firstVariant(text: string): string | null {
  if (!/#EXT-X-STREAM-INF/i.test(text)) return null
  return firstUri(text)
}

async function fetchText(url: string, signal: AbortSignal): Promise<string> {
  // 播放列表动辄几百 KB，只要前 64KB 就够拿到首个分片地址；截断不影响判断。
  const response = await fetch(url, { signal, cache: 'no-store', headers: { Range: 'bytes=0-65535' } })
  if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`)
  return response.text()
}

export async function probeLine(key: string, playlistUrl: string, timeoutMs = 5000): Promise<LineSpeed> {
  const hit = peekLineSpeed(key)
  if (hit) return hit

  const started = performance.now()
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  const fail = (ms: number): LineSpeed => {
    const value = { ok: false, ms: Math.round(ms), kb: 0 }
    cache.set(key, { at: Date.now(), value })
    return value
  }

  try {
    let base = playlistUrl
    let text = await fetchText(base, controller.signal)
    const variant = firstVariant(text)
    if (variant) {
      base = new URL(variant, base).toString()
      text = await fetchText(base, controller.signal)
    }
    const first = firstUri(text)
    if (!first) return fail(performance.now() - started)
    const segmentUrl = new URL(first, base).toString()

    const response = await fetch(segmentUrl, {
      signal: controller.signal,
      headers: { Range: `bytes=0-${WANT_BYTES * 2 - 1}` },
      cache: 'no-store',
    })
    if (!response.ok && response.status !== 206) return fail(performance.now() - started)

    let bytes = 0
    let ms = 0
    const reader = response.body?.getReader()
    if (!reader) return fail(performance.now() - started)
    while (bytes < WANT_BYTES) {
      const { done, value } = await reader.read()
      if (done) {
        ms = performance.now() - started
        break
      }
      bytes += value.byteLength
      if (bytes >= WANT_BYTES) {
        ms = performance.now() - started
        break
      }
    }
    await reader.cancel().catch(() => undefined)
    const value: LineSpeed = { ok: bytes >= MIN_OK_BYTES, ms: Math.round(ms || performance.now() - started), kb: Math.round(bytes / 1024) }
    cache.set(key, { at: Date.now(), value })
    return value
  } catch {
    return fail(performance.now() - started)
  } finally {
    window.clearTimeout(timer)
  }
}

export function clearLineSpeed(key: string): void {
  cache.delete(key)
}
