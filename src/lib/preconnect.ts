// 详情页一打开就把片源域名预热掉：DNS + TCP + TLS 在用户读简介那一两秒里完成，
// 点「一起看」进房时少一到两个往返。只预热用户已经选定的那几条，不发任何探测请求。
const warmed = new Set<string>()
// 全局上限：链接不是越多越好，head 里堆十几个反而挤占连接池。4 个域名足够覆盖常用采集站。
const MAX_HOSTS = 4

export function warmSourceHosts(urls: Array<string | null | undefined>): void {
  if (typeof document === 'undefined') return
  if (warmed.size >= MAX_HOSTS) return
  let count = 0
  for (const raw of urls) {
    if (count >= 3 || warmed.size >= MAX_HOSTS) break
    if (!raw) continue
    let origin = ''
    try {
      const u = new URL(raw, window.location.href)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
      if (u.host === window.location.host) continue
      origin = u.origin
    } catch {
      continue
    }
    if (warmed.has(origin)) continue
    warmed.add(origin)
    count += 1

    const preconnect = document.createElement('link')
    preconnect.rel = 'preconnect'
    preconnect.href = origin
    preconnect.crossOrigin = 'anonymous'
    document.head.append(preconnect)

    const dns = document.createElement('link')
    dns.rel = 'dns-prefetch'
    dns.href = origin
    document.head.append(dns)
  }
}
