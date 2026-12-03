/**
 * Google Cast（Chromecast / Android TV）HLS 投屏。
 *
 * 原生 RemotePlayback 只认当前 <video> 的媒体源；hls.js 把 HLS 解成 blob 后，
 * 电视端拿到的是本机的 MSE blob，必然播不了。这里改用 Google Cast 默认接收器
 * （CC1AD845，无需注册接收器），把原始 m3u8 URL 交给电视，让电视自己拉流。
 *
 * 只在用户点「投屏」时加载官方 cast_sender.js；MP4 / 原生 HLS 仍走原来的
 * RemotePlayback / AirPlay，不额外依赖 Google 服务。
 */

const CAST_SCRIPT_ID = 'onlyus-google-cast-sdk'
const CAST_SCRIPT_SRC = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1'
const HLS_MIME = 'application/x-mpegURL'

type CastMediaInfo = {
  metadata?: unknown
  hlsSegmentFormat?: string
  hlsVideoSegmentFormat?: string
}

type CastLoadRequest = {
  autoplay?: boolean
  currentTime?: number
  media?: CastMediaInfo
}

type CastSession = {
  loadMedia: (request: CastLoadRequest) => Promise<void>
}

type CastContextEvent = {
  sessionState?: string
}

type CastContext = {
  setOptions: (options: Record<string, unknown>) => void
  requestSession: () => Promise<CastSession>
  addEventListener: (type: string, listener: (event: CastContextEvent) => void) => void
  removeEventListener: (type: string, listener: (event: CastContextEvent) => void) => void
}

type ChromeCast = {
  media: {
    DEFAULT_MEDIA_RECEIVER_APP_ID: string
    MediaInfo: new (url: string, contentType: string) => CastMediaInfo
    GenericMediaMetadata: new () => Record<string, unknown>
    LoadRequest: new (media: CastMediaInfo) => CastLoadRequest
  }
  AutoJoinPolicy: {
    ORIGIN_SCOPED: string
  }
}

type CastFramework = {
  CastContext: {
    getInstance: () => CastContext
  }
  CastContextEventType: Record<string, string>
  SessionState: Record<string, string>
}

type CastWindow = Window & {
  __onGCastApiAvailable?: (available: boolean) => void
  cast?: { framework?: CastFramework }
  chrome?: { cast?: ChromeCast }
}

type CastApi = {
  framework: CastFramework
  chrome: ChromeCast
}

type CastStatus = 'idle' | 'connecting' | 'connected'

const castWindow = () => window as CastWindow

let castSdkPromise: Promise<CastApi> | null = null

function removeCastScript() {
  document.getElementById(CAST_SCRIPT_ID)?.remove()
}

function readCastApi(): CastApi | null {
  const framework = castWindow().cast?.framework
  const chrome = castWindow().chrome?.cast
  if (!framework?.CastContext || !chrome?.media) return null
  return { framework, chrome }
}

/** 只加载官方 sender SDK；失败后允许下一次点击重试。 */
export function ensureGoogleCast(): Promise<CastApi> {
  const existing = readCastApi()
  if (existing) return Promise.resolve(existing)
  if (castSdkPromise) return castSdkPromise

  castSdkPromise = new Promise<CastApi>((resolve, reject) => {
    const target = castWindow()
    const previous = target.__onGCastApiAvailable

    target.__onGCastApiAvailable = (available: boolean) => {
      previous?.(available)
      if (!available) {
        castSdkPromise = null
        removeCastScript()
        reject(new Error('cast-sdk-unavailable'))
        return
      }
      const api = readCastApi()
      if (!api) {
        castSdkPromise = null
        removeCastScript()
        reject(new Error('cast-api-unavailable'))
        return
      }
      resolve(api)
    }

    if (document.getElementById(CAST_SCRIPT_ID)) return

    const script = document.createElement('script')
    script.id = CAST_SCRIPT_ID
    script.src = CAST_SCRIPT_SRC
    script.async = true
    script.onerror = () => {
      castSdkPromise = null
      removeCastScript()
      reject(new Error('cast-sdk-load-failed'))
    }
    document.head.appendChild(script)
  })

  return castSdkPromise
}

function castContext(api: CastApi): CastContext {
  const context = api.framework.CastContext.getInstance()
  context.setOptions({
    receiverApplicationId: api.chrome.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
    autoJoinPolicy: api.chrome.AutoJoinPolicy.ORIGIN_SCOPED,
  })
  return context
}

/**
 * 监听 Cast 会话结束 / 失败，用于把本机播放器和静音状态恢复回来。
 * 必须在 ensureGoogleCast() 之后调用。
 */
export function watchCastState(listener: (state: CastStatus) => void): () => void {
  const api = readCastApi()
  if (!api) return () => undefined
  const context = castContext(api)
  const eventName = api.framework.CastContextEventType.SESSION_STATE_CHANGED
  if (!eventName) return () => undefined
  const states = api.framework.SessionState
  const handler = (event: CastContextEvent) => {
    const state = event.sessionState
    if (state === states.SESSION_STARTED || state === states.SESSION_RESUMED) {
      listener('connected')
      return
    }
    if (state === states.SESSION_STARTING) {
      listener('connecting')
      return
    }
    listener('idle')
  }
  context.addEventListener(eventName, handler)
  return () => context.removeEventListener(eventName, handler)
}

/**
 * 把 HLS 地址交给默认接收器。电视端直接拉 m3u8，不经过浏览器 MSE。
 * 传入的必须是可公网访问的 HLS 地址（站内 /api/hls 代理最好，CORS 已处理）。
 */
export async function castHls(
  url: string,
  options: { title?: string; currentTime?: number; autoplay?: boolean } = {},
): Promise<void> {
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) {
    throw new Error('cast-source-local')
  }
  const api = await ensureGoogleCast()
  const context = castContext(api)
  const session = await context.requestSession()
  const mediaInfo = new api.chrome.media.MediaInfo(url, HLS_MIME)
  const metadata = new api.chrome.media.GenericMediaMetadata()
  metadata.title = options.title || 'Only Us'
  metadata.subtitle = '一起看 · 双人同步放映室'
  mediaInfo.metadata = metadata
  const request = new api.chrome.media.LoadRequest(mediaInfo)
  request.autoplay = options.autoplay ?? true
  request.currentTime = Math.max(0, options.currentTime ?? 0)
  await session.loadMedia(request)
}
