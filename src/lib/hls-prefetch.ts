type WarmSource = {
  url: string
  type?: string
}

let hlsModule: Promise<unknown> | null = null

function looksLikeHls(source: WarmSource): boolean {
  if (source.type === 'hls') return true
  try {
    return /\.m3u8(?:[?#&]|$)/i.test(decodeURIComponent(source.url))
  } catch {
    return /\.m3u8(?:[?#&]|$)/i.test(source.url)
  }
}

type NetworkInformation = {
  saveData?: boolean
  effectiveType?: string
}

function shouldPrefetch(): boolean {
  const connection = (navigator as Navigator & { connection?: NetworkInformation }).connection
  if (!connection) return true
  if (connection.saveData) return false
  return connection.effectiveType !== 'slow-2g' && connection.effectiveType !== '2g'
}

/**
 * 无条件预热 hls.js 模块：进房握手的 1–3 秒里先下 115KB 运行时，
 * 等房间快照带回片源地址时模块已就绪，起播不用再等下载和解码。
 */
export function prefetchHlsModule(): void {
  if (!shouldPrefetch()) return
  if (!hlsModule) {
    hlsModule = import('hls.js/light').catch(() => null)
  }
}

/**
 * 用户选中 HLS 片源时先把播放器模块预热掉。
 * 真正进入房间后 Player 里的 import('hls.js/light') 会直接命中模块缓存，
 * 省掉 115KB 运行时下载和解码的等待。
 *
 * 省流量模式 / 2G 下不抢带宽：进房同步优先，播放器模块等真正加载时再下。
 */
export function prefetchHls(source: WarmSource | undefined): void {
  if (!source || !looksLikeHls(source) || !shouldPrefetch()) return
  prefetchHlsModule()
}

const prefetchedManifests = new Set<string>()

/**
 * 拿到房间片源地址的一瞬间先把 manifest 拉一遍：只取几 KB 的清单，用来提前完成
 * DNS/TCP/TLS 并让源站/CDN 缓存热起来。分片不预取，避免和真实首片抢带宽。
 */
export function prefetchHlsManifest(source: WarmSource | undefined): void {
  if (!source || !source.url || !looksLikeHls(source) || !shouldPrefetch()) return
  if (prefetchedManifests.has(source.url)) return
  prefetchedManifests.add(source.url)
  if (prefetchedManifests.size > 12) prefetchedManifests.clear()
  void fetch(source.url, { cache: 'force-cache', credentials: 'omit' })
    .then(response => (response.ok ? response.text() : undefined))
    .catch(() => undefined)
}
