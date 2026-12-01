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
 * 用户选中 HLS 片源时先把播放器模块预热掉。
 * 真正进入房间后 Player 里的 import('hls.js/light') 会直接命中模块缓存，
 * 省掉 115KB 运行时下载和解码的等待。
 *
 * 省流量模式 / 2G 下不抢带宽：进房同步优先，播放器模块等真正加载时再下。
 */
export function prefetchHls(source: WarmSource | undefined): void {
  if (!source || !looksLikeHls(source) || !shouldPrefetch()) return
  if (!hlsModule) {
    hlsModule = import('hls.js/light').catch(() => null)
  }
}
