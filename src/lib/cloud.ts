import type { Film, PlaybackSource } from './library'
import type { PlaybackProgress } from './db'
import { isCmsApi, parseHttpUrl } from './sources'

/**
 * 云端片库是“端到端加密快照”：
 * - 同步码中的鉴权令牌只存在本机 localStorage 和配对链接 fragment；解密密钥只留客户端；
 * - 上传前用 AES-GCM 加密，服务器只拿到 iv + 密文 + 鉴权令牌的 SHA-256 指纹；
 * - 换设备用同步码/配对链接拉回，不经过服务器明文。
 */

export type CloudSession = {
  id: string
  /** 只发给服务器的鉴权令牌；服务器用它做 SHA-256 比对。 */
  authToken: string
  /** 只留在客户端和配对链接 fragment 中的解密密钥；不进入请求头或请求体。 */
  encKey: string
}

export type CloudSnapshot = {
  version: 1
  savedAt: number
  films: Film[]
  progress: PlaybackProgress[]
}

export class CloudError extends Error {
  status: number
  code: string

  constructor(message: string, status = 400, code = 'cloud_error') {
    super(message)
    this.status = status
    this.code = code
  }
}

const STORAGE_KEY = 'onlyus.cloud.v1'
const LAST_SYNC_PREFIX = 'onlyus.cloud.lastSync.'
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SECRET_RE = /^[A-Za-z0-9_-]{20,100}$/
const MAX_FILMS = 1000
const MAX_PROGRESS = 5000

function requireCrypto(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) {
    throw new CloudError('当前环境不支持加密，云端同步需要 HTTPS', 0, 'crypto_unavailable')
  }
  return globalThis.crypto.subtle
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await requireCrypto().digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function deriveKey(encKey: string): Promise<CryptoKey> {
  const digest = await requireCrypto().digest(
    'SHA-256',
    new TextEncoder().encode(`onlyus-cloud-v1:${encKey}`),
  )
  return requireCrypto().importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

async function seal(snapshot: CloudSnapshot, encKey: string): Promise<{ iv: string; ciphertext: string }> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(encKey)
  const ciphertext = await requireCrypto().encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    new TextEncoder().encode(JSON.stringify(snapshot)),
  )
  return {
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
  }
}

async function openSealed(ivText: string, ciphertextText: string, encKey: string): Promise<unknown> {
  let plaintext: ArrayBuffer
  try {
    const key = await deriveKey(encKey)
    plaintext = await requireCrypto().decrypt(
      { name: 'AES-GCM', iv: base64UrlToBytes(ivText) as unknown as BufferSource },
      key,
      base64UrlToBytes(ciphertextText) as unknown as BufferSource,
    )
  } catch {
    throw new CloudError('云端片库无法解密，同步码可能不正确', 401, 'cloud_decrypt_failed')
  }
  try {
    return JSON.parse(new TextDecoder().decode(plaintext))
  } catch {
    throw new CloudError('云端片库内容损坏', 500, 'cloud_payload_invalid')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeSnapshot(value: unknown): CloudSnapshot {
  if (!isRecord(value) || !Array.isArray(value.films) || !Array.isArray(value.progress)) {
    throw new CloudError('云端片库格式无效', 500, 'cloud_payload_invalid')
  }

  const films = value.films.slice(0, MAX_FILMS).flatMap(item => {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.title !== 'string' || !Array.isArray(item.sources)) {
      return []
    }
    const sources = item.sources.flatMap(source => {
      if (!isRecord(source) || typeof source.id !== 'string' || typeof source.url !== 'string') return []
      const url = parseHttpUrl(source.url)
      if (!url || isCmsApi(url)) return []
      return [{ ...(source as unknown as PlaybackSource), url: url.toString() }]
    })
    if (!sources.length) return []
    const defaultSource = sources.find(source => source.id === item.defaultSourceId) ?? sources[0]
    return [{
      ...(item as unknown as Film),
      url: defaultSource.url,
      sources: sources.map((source, index) => ({ ...source, filmId: item.id as string, priority: index })),
      defaultSourceId: defaultSource.id,
    } as Film]
  })

  const progress = value.progress.slice(0, MAX_PROGRESS).flatMap(item => {
    if (!isRecord(item) || typeof item.filmId !== 'string') return []
    if (typeof item.time !== 'number' || !Number.isFinite(item.time) || item.time < 0) return []
    if (typeof item.duration !== 'number' || !Number.isFinite(item.duration) || item.duration < 0) return []
    return [{
      filmId: item.filmId as string,
      sourceId: typeof item.sourceId === 'string' ? item.sourceId : undefined,
      time: item.time as number,
      duration: item.duration as number,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt as number : Date.now(),
      completed: Boolean(item.completed),
    } as PlaybackProgress]
  })

  return {
    version: 1,
    savedAt: typeof value.savedAt === 'number' ? value.savedAt as number : 0,
    films,
    progress,
  }
}

export function makeCloudSnapshot(films: Film[], progress: PlaybackProgress[], savedAt = Date.now()): CloudSnapshot {
  return { version: 1, savedAt, films, progress }
}

export function parseCloudCode(raw: string): CloudSession | null {
  const value = raw.trim()
  const parts = value.split('.')
  if (parts.length < 2 || parts.length > 3) return null
  const [id, authToken, encKey = authToken] = parts
  if (!ID_RE.test(id) || !SECRET_RE.test(authToken) || !SECRET_RE.test(encKey)) return null
  return { id, authToken, encKey }
}

export function cloudCode(session: CloudSession): string {
  return `${session.id}.${session.authToken}.${session.encKey}`
}

export function cloudPairLink(session: CloudSession): string {
  return `${window.location.origin}${window.location.pathname}#sync=${cloudCode(session)}`
}

export function getCloudSession(): CloudSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    return parseCloudCode(raw)
  } catch {
    return null
  }
}

export function saveCloudSession(session: CloudSession): void {
  try {
    localStorage.setItem(STORAGE_KEY, cloudCode(session))
  } catch {
    // localStorage 被禁用时，只在当前页面会话内使用。
  }
}

export function clearCloudSession(): void {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore
  }
}

export function getCloudLastSync(session: CloudSession): number {
  try {
    return Number(localStorage.getItem(`${LAST_SYNC_PREFIX}${session.id}`)) || 0
  } catch {
    return 0
  }
}

export function markCloudSynced(session: CloudSession, at = Date.now()): void {
  try {
    localStorage.setItem(`${LAST_SYNC_PREFIX}${session.id}`, String(at))
  } catch {
    // ignore
  }
}

export function clearCloudLastSync(session: CloudSession): void {
  try {
    localStorage.removeItem(`${LAST_SYNC_PREFIX}${session.id}`)
  } catch {
    // ignore
  }
}

/**
 * 配对链接的鉴权令牌与解密密钥放在 URL fragment，浏览器不会把它们发给服务器。
 * 读取后立刻从地址栏抹掉，避免留在历史记录里。
 */
export function consumeCloudSessionFromHash(): CloudSession | null {
  if (typeof window === 'undefined') return null
  if (!window.location.hash) return null
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const raw = params.get('sync')
  if (!raw) return null
  const session = parseCloudCode(raw)
  const cleanUrl = `${window.location.pathname}${window.location.search}`
  window.history.replaceState({}, '', cleanUrl)
  return session
}

async function requestJson(url: string, init: RequestInit): Promise<{ response: Response; body: unknown }> {
  let response: Response
  try {
    response = await fetch(url, { cache: 'no-store', ...init })
  } catch {
    throw new CloudError('无法连接云端，请稍后重试', 0, 'network_error')
  }
  let body: unknown = null
  try {
    const text = await response.text()
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  return { response, body }
}

function errorFromResponse(response: Response, body: unknown): CloudError {
  const record = isRecord(body) ? body : {}
  return new CloudError(
    typeof record.error === 'string' ? record.error : `云端请求失败（${response.status}）`,
    response.status,
    typeof record.code === 'string' ? record.code : 'cloud_request_failed',
  )
}

export async function createCloudLibrary(films: Film[], progress: PlaybackProgress[]): Promise<CloudSession> {
  const authBytes = globalThis.crypto.getRandomValues(new Uint8Array(32))
  const keyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32))
  const authToken = bytesToBase64Url(authBytes)
  const encKey = bytesToBase64Url(keyBytes)
  const snapshot = makeCloudSnapshot(films, progress)
  const authHash = await sha256Hex(authToken)
  const sealed = await seal(snapshot, encKey)
  const { response, body } = await requestJson('/api/library', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ authHash, ...sealed }),
  })
  if (!response.ok) throw errorFromResponse(response, body)
  const id = isRecord(body) && typeof body.id === 'string' ? body.id : ''
  if (!ID_RE.test(id)) throw new CloudError('云端没有返回有效片库 ID', 500, 'cloud_payload_invalid')
  const session = { id, authToken, encKey }
  saveCloudSession(session)
  return session
}

export async function pullCloudLibrary(session: CloudSession): Promise<CloudSnapshot> {
  const { response, body } = await requestJson(`/api/library/${encodeURIComponent(session.id)}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${session.authToken}` },
  })
  if (!response.ok) throw errorFromResponse(response, body)
  if (!isRecord(body) || typeof body.iv !== 'string' || typeof body.ciphertext !== 'string') {
    throw new CloudError('云端片库响应无效', 500, 'cloud_payload_invalid')
  }
  const parsed = await openSealed(body.iv, body.ciphertext, session.encKey)
  return sanitizeSnapshot(parsed)
}

export async function pushCloudLibrary(session: CloudSession, films: Film[], progress: PlaybackProgress[]): Promise<void> {
  const snapshot = makeCloudSnapshot(films, progress)
  const sealed = await seal(snapshot, session.encKey)
  const { response, body } = await requestJson(`/api/library/${encodeURIComponent(session.id)}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${session.authToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(sealed),
  })
  if (!response.ok) throw errorFromResponse(response, body)
}
