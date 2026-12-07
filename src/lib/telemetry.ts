import { addDiagnostic, type DiagnosticRecord } from './db'
import { APP_VERSION } from '../version'

/**
 * 前端异常兜底采集。
 *
 * 原则：只记"能定位问题"的最小信息，不采 Cookie / token / 完整 URL 查询串，
 * 同一类错误按时间窗去重，避免一个死循环把 IndexedDB 刷满然后自己变成故障源。
 */

const DEDUPE_WINDOW = 60_000
const BURST_LIMIT = 8

const lastSeen = new Map<string, number>()
let burstCount = 0
let burstStart = 0
let installed = false

/** 只保留到 path，丢掉 query，避免把同步码、token 一类带进日志。 */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw, location.href)
    return `${u.host}${u.pathname}`.slice(0, 120)
  } catch {
    return raw.slice(0, 120)
  }
}

function normalizeMessage(message: string): string {
  // 行号列号会变，去掉后同类错误才能去重
  return message
    .replace(/:\d+:\d+/g, '')
    .replace(/https?:\/\/[^\s)]+/g, m => redactUrl(m))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

/** 第三方脚本 / 浏览器扩展 / 取关的 Promise，记了也没法修，直接丢。 */
function isNoise(message: string, source?: string): boolean {
  if (/^Script error\.?$/.test(message)) return true
  if (source && /^(chrome|moz|safari|webkit)-extension:\/\//.test(source)) return true
  if (/ResizeObserver loop (limit )?completed/.test(message)) return true
  if (/Failed to load module script/i.test(message)) return true
  return false
}

export function reportDiagnostic(
  input: Omit<DiagnosticRecord, 'id' | 'at'> & { at?: number },
): void {
  const reason = normalizeMessage(input.reason)
  if (!reason) return

  const now = Date.now()
  const key = `${input.scope ?? 'player'}|${input.stage}|${reason}`
  const seen = lastSeen.get(key)
  if (seen && now - seen < DEDUPE_WINDOW) return

  // 全局兜底才有总量闸：一场电影挂了 200 次不该写 200 条
  if (now - burstStart > 60_000) {
    burstStart = now
    burstCount = 0
  }
  if (burstCount >= BURST_LIMIT) return

  lastSeen.set(key, now)
  burstCount += 1
  if (lastSeen.size > 200) lastSeen.clear()

  // 版本和 UA 在这里统一补：不管谁调进来，日志拿出去都能对上"哪台机器、哪个版本"。
  void addDiagnostic({
    ...input,
    reason,
    at: input.at,
    version: input.version ?? APP_VERSION,
    ua: input.ua ?? navigator.userAgent.slice(0, 160),
  }).catch(() => undefined)
}

export function installGlobalDiagnostics(getContext: () => { roomCode?: string; version?: string }): void {
  if (installed) return
  installed = true

  window.addEventListener('error', event => {
    const message = event.message || event.error?.message || ''
    if (!message || isNoise(message, event.filename)) return
    reportDiagnostic({
      scope: 'app',
      stage: 'runtime',
      reason: message,
      detail: event.filename ? `${redactUrl(event.filename)}:${event.lineno ?? 0}` : undefined,
      ...getContext(),
    })
  })

  window.addEventListener('unhandledrejection', event => {
    const reason = event.reason
    const message =
      reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : String(reason ?? '')
    if (!message || isNoise(message)) return
    reportDiagnostic({
      scope: 'app',
      stage: 'runtime',
      reason: `未处理的 Promise：${message}`,
      ...getContext(),
    })
  })
}

/** 接口失败统一入口：谁 catch 到谁调，避免为了日志去劫持全局 fetch。 */
export function reportRequestFailure(what: string, status: number, url?: string): void {
  reportDiagnostic({
    scope: 'network',
    stage: 'request',
    reason: `${what} 失败${status ? `（${status}）` : ''}`,
    httpStatus: status || undefined,
    detail: url ? redactUrl(url) : undefined,
  })
}
