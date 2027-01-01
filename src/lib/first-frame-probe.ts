import { episodeProxyUrl, type CmsEpisode } from './cms'

/**
 * 冷启动新片的主动首帧拨测：真实挂载一个 1px 隐藏 <video>，等 loadeddata（readyState >= 2 且有视频尺寸）
 * 才算拿到首帧。只用于把能出画的线路放行为默认线，不写「可播」账本，也不抢正在播放的带宽。
 */
export type FirstFrameProbeResult =
  | { ok: true; ms: number; path: 'direct' | 'proxy' }
  | { ok: false; reason: string; ms: number }

const inflight = new Map<string, AbortController>()

export function abortFirstFrameProbes(filmKey?: string): void {
  if (!filmKey) {
    for (const controller of inflight.values()) controller.abort()
    inflight.clear()
    return
  }
  for (const [key, controller] of inflight.entries()) {
    if (key.startsWith(`${filmKey}::`)) {
      controller.abort()
      inflight.delete(key)
    }
  }
}

export async function probeCmsFirstFrame(
  filmKey: string,
  lineId: string,
  episode: CmsEpisode,
  signal?: AbortSignal,
  timeoutMs = 7000,
): Promise<FirstFrameProbeResult> {
  const started = performance.now()
  const key = `${filmKey}::${lineId}`
  if (inflight.has(key)) return { ok: false, reason: '已有探测进行中', ms: 0 }
  if (!episode?.url || typeof document === 'undefined') return { ok: false, reason: '没有可探测的画源', ms: 0 }
  const controller = new AbortController()
  inflight.set(key, controller)
  const relayAbort = () => controller.abort()
  signal?.addEventListener('abort', relayAbort, { once: true })
  const probeState: { destroy?: () => void } = {}
  let video: HTMLVideoElement | null = null
  let timer = 0
  try {
    const el = document.createElement('video')
    video = el
    el.muted = true
    el.playsInline = true
    el.preload = 'auto'
    el.setAttribute('aria-hidden', 'true')
    el.tabIndex = -1
    el.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none'
    document.body.appendChild(el)
    const url = episodeProxyUrl(episode)
    const path: 'direct' | 'proxy' = /\/api\/hls\?/.test(url) ? 'proxy' : 'direct'
    return await new Promise<FirstFrameProbeResult>(resolve => {
      let settled = false
      const finish = (result: FirstFrameProbeResult) => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        controller.abort()
        resolve(result)
      }
      const onFrame = () => {
        if (el.readyState < 2 || !(el.videoWidth > 0 || el.videoHeight > 0)) return
        finish({ ok: true, ms: Math.round(performance.now() - started), path })
      }
      const onAbort = () => finish({ ok: false, reason: '已取消', ms: Math.round(performance.now() - started) })
      controller.signal.addEventListener('abort', onAbort, { once: true })
      el.addEventListener('loadeddata', onFrame)
      el.addEventListener('canplay', onFrame)
      el.addEventListener('playing', onFrame)
      el.addEventListener('error', () => {
        finish({ ok: false, reason: '解码失败', ms: Math.round(performance.now() - started) })
      })
      timer = window.setTimeout(() => {
        finish({ ok: false, reason: `${Math.max(1, Math.round(timeoutMs / 1000))} 秒未出首帧`, ms: Math.round(performance.now() - started) })
      }, timeoutMs)
      void (async () => {
        try {
          if (controller.signal.aborted) return onAbort()
          // 直链 mp4/webm 不走 HLS，直接挂原生 video 等首帧；硬塞给 hls.js 会把可播直链误判成失败。
          if (!/\.m3u8(?:\?|$)/i.test(url) && !url.includes('/api/hls?')) {
            el.src = url
            void el.play().catch(() => undefined)
            return
          }
          const HlsModule = await import('hls.js/light')
          const HlsClass = HlsModule.default
          if (controller.signal.aborted) return onAbort()
          if (HlsClass.isSupported()) {
            const instance = new HlsClass({
              enableWorker: false,
              lowLatencyMode: false,
              backBufferLength: 0,
              maxBufferLength: 2,
              maxMaxBufferLength: 4,
              manifestLoadingTimeOut: timeoutMs,
              manifestLoadingMaxRetry: 0,
              levelLoadingTimeOut: timeoutMs,
              levelLoadingMaxRetry: 0,
              fragLoadingTimeOut: timeoutMs,
              fragLoadingMaxRetry: 0,
            })
            probeState.destroy = () => instance.destroy()
            instance.on(HlsClass.Events.ERROR, (_event: unknown, data: { fatal?: boolean }) => {
              if (data?.fatal) finish({ ok: false, reason: '分片或清单错误', ms: Math.round(performance.now() - started) })
            })
            instance.attachMedia(el)
            instance.loadSource(url)
            // muted play 是为了让部分浏览器在 loadeddata 前就解码首帧；被自动播放策略拦住也不影响继续等 loadeddata。
            void el.play().catch(() => undefined)
            return
          }
          if (el.canPlayType('application/vnd.apple.mpegurl')) {
            el.src = url
            void el.play().catch(() => undefined)
            return
          }
          finish({ ok: false, reason: '浏览器不支持 HLS 解码', ms: Math.round(performance.now() - started) })
        } catch {
          finish({ ok: false, reason: '探测组件加载失败', ms: Math.round(performance.now() - started) })
        }
      })()
    })
  } finally {
    signal?.removeEventListener('abort', relayAbort)
    inflight.delete(key)
    try {
      probeState.destroy?.()
    } catch {
      // ignore
    }
    if (video) {
      try {
        video.pause()
        video.removeAttribute('src')
        video.load()
        video.remove()
      } catch {
        // ignore
      }
    }
  }
}
