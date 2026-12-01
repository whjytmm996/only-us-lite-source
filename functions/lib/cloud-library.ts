import type { RoomDatabase } from './room'

/**
 * 云端片库只保存客户端加密后的快照。
 *
 * 设计取舍：
 * - 同步密码由客户端生成，只出现在配对链接的 fragment 与本机 localStorage；
 * - 服务器保存 auth_hash（SHA-256）用于鉴权，保存 AES-GCM 密文，不保存明文直链；
 * - 因此服务器即使被读取，也无法还原片名、直链和观看进度。
 */

export type CloudEnv = {
  ROOM_DB?: RoomDatabase
}

export class CloudError extends Error {
  status: number
  code: string

  constructor(message: string, status = 400, code = 'invalid_request') {
    super(message)
    this.status = status
    this.code = code
  }
}

type CloudRow = {
  auth_hash: string
  cipher_iv: string
  cipher_text: string
  version: number
  updated_at: number
}

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AUTH_RE = /^[0-9a-f]{64}$/
const IV_RE = /^[A-Za-z0-9_-]{16}$/
const CIPHER_RE = /^[A-Za-z0-9_-]{16,600000}$/
const SECRET_RE = /^[A-Za-z0-9_-]{20,100}$/
const MAX_BODY_CHARS = 900_000

function requireDb(env: CloudEnv): RoomDatabase {
  if (!env.ROOM_DB) throw new CloudError('云端片库未配置', 503, 'cloud_library_unavailable')
  return env.ROOM_DB
}

function readBearer(request: Request): string {
  const header = request.headers.get('authorization') ?? ''
  const match = header.match(/^Bearer\s+([A-Za-z0-9_-]+)$/i)
  if (!match || !SECRET_RE.test(match[1])) {
    throw new CloudError('同步码鉴权失败', 401, 'invalid_cloud_secret')
  }
  return match[1]
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text()
  if (!text) throw new CloudError('请求体不能为空', 400, 'empty_body')
  if (text.length > MAX_BODY_CHARS) throw new CloudError('片库快照过大', 413, 'payload_too_large')
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CloudError('请求体必须是 JSON 对象')
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    if (error instanceof CloudError) throw error
    throw new CloudError('请求体不是合法 JSON')
  }
}

function requireCipher(iv: unknown, ciphertext: unknown): { iv: string; ciphertext: string } {
  if (typeof iv !== 'string' || !IV_RE.test(iv)) throw new CloudError('密文 IV 无效')
  if (typeof ciphertext !== 'string' || !CIPHER_RE.test(ciphertext)) {
    throw new CloudError('加密片库格式无效')
  }
  return { iv, ciphertext }
}

function authError(): CloudError {
  return new CloudError('同步码不正确', 401, 'invalid_cloud_secret')
}

async function authenticate(db: RoomDatabase, id: string, authToken: string): Promise<CloudRow> {
  const row = await db
    .prepare('SELECT auth_hash, cipher_iv, cipher_text, version, updated_at FROM cloud_libraries WHERE id = ?')
    .bind(id)
    .first<CloudRow>()
  if (!row) throw new CloudError('云端片库不存在或已被删除', 404, 'cloud_library_not_found')
  if (row.auth_hash !== await sha256Hex(authToken)) throw authError()
  return row
}

export async function createCloudLibrary(
  request: Request,
  env: CloudEnv,
): Promise<{ id: string }> {
  if (request.method !== 'POST') {
    throw new CloudError('只支持 POST', 405, 'method_not_allowed')
  }
  const body = await readBody(request)
  const authHash = body.authHash
  if (typeof authHash !== 'string' || !AUTH_RE.test(authHash)) {
    throw new CloudError('同步密码指纹无效')
  }
  const { iv, ciphertext } = requireCipher(body.iv, body.ciphertext)
  const db = requireDb(env)
  const id = crypto.randomUUID()
  const now = Date.now()
  const statement = db
    .prepare(
      'INSERT INTO cloud_libraries (id, auth_hash, cipher_iv, cipher_text, version, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    )
    .bind(id, authHash.toLowerCase(), iv, ciphertext, now, now)
  await statement.run()
  return { id }
}

export async function handleCloudLibraryRequest(
  request: Request,
  env: CloudEnv,
  id: string,
): Promise<{ status: number; body: unknown }> {
  if (!ID_RE.test(id)) throw new CloudError('云端片库 ID 无效', 400, 'invalid_library_id')
  const db = requireDb(env)
  const authToken = readBearer(request)
  const row = await authenticate(db, id, authToken)

  if (request.method === 'GET' || request.method === 'HEAD') {
    return {
      status: 200,
      body: {
        iv: row.cipher_iv,
        ciphertext: row.cipher_text,
        version: Number(row.version) || 0,
        updatedAt: Number(row.updated_at) || 0,
      },
    }
  }

  if (request.method === 'PUT') {
    const body = await readBody(request)
    const { iv, ciphertext } = requireCipher(body.iv, body.ciphertext)
    const now = Date.now()
    const result = await db
      .prepare(
        'UPDATE cloud_libraries SET cipher_iv = ?, cipher_text = ?, version = version + 1, updated_at = ? WHERE id = ? AND auth_hash = ?',
      )
      .bind(iv, ciphertext, now, id, row.auth_hash)
      .run()
    if (!result.success) throw new CloudError('云端片库写入失败', 503, 'cloud_write_failed')
    return {
      status: 200,
      body: { version: Number(row.version) + 1, updatedAt: now },
    }
  }

  throw new CloudError('只支持 GET / PUT', 405, 'method_not_allowed')
}
