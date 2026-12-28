// 明确拒绝 CMS 采集/解析接口，只接受直接媒体地址。
const BLOCKED_CMS_HOSTS = ['jyzyapi.com', 'hd.iapijy.com']

export function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value.trim())
    return ['http:', 'https:'].includes(url.protocol) ? url : null
  } catch {
    return null
  }
}

export function isCmsApi(url: URL): boolean {
  if (BLOCKED_CMS_HOSTS.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    return true
  }
  // 苹果 CMS 常见的采集路径，例如 /provide/vod/...
  return /^\/provide\/vod\//i.test(url.pathname)
}

export function titleFromUrl(url: URL): string {
  const raw = decodeURIComponent(url.pathname.split('/').pop() ?? '')
  const title = raw.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim()
  return title || '自定义片源'
}

const SENSITIVE_QUERY_KEYS = /^(token|access_token|auth|authorization|key|secret|sign|signature|sig|expires|expire|password|passwd|pwd)$/i

/** 只用于展示，不改原 URL，也不删除任何参数。 */
export function maskSensitiveUrl(raw: string): string {
  try {
    const url = new URL(raw)
    for (const key of Array.from(url.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.test(key)) url.searchParams.set(key, '***')
    }
    return url.toString()
  } catch {
    return raw
  }
}
