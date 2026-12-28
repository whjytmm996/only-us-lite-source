/**
 * 后台控制台 API 客户端。令牌只经 x-admin-token 头发送，存 sessionStorage，关页即清。
 * 无 cookie 鉴权，天然免疫 CSRF。
 */

const API_BASE = (import.meta.env.VITE_CATALOG_API_BASE as string | undefined)?.replace(/\/$/, '') ?? '/api'
const TOKEN_KEY = 'only-us-admin-token'

function base(): string {
  return API_BASE.startsWith('http') ? API_BASE : `${window.location.origin}${API_BASE}`
}

export function getAdminToken(): string {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}
export function setAdminToken(token: string): void {
  try {
    sessionStorage.setItem(TOKEN_KEY, token)
  } catch {
    /* 隐私模式忽略 */
  }
}
export function clearAdminToken(): void {
  try {
    sessionStorage.removeItem(TOKEN_KEY)
  } catch {
    /* ignore */
  }
}

export type AdminSource = {
  id: string
  name: string
  api: string
  enabled: number
  sort: number
  updated_at: number
  site?: string | null
  total?: number | null
  kind?: string | null
  origin?: string | null
  is_adult?: number | null
  last_ok?: number | null
  last_ms?: number | null
  last_checked?: number | null
  fail_count?: number | null
  last_error?: string | null
}
export type AdminConfig = Record<string, string>
export type AdminOverview = {
  ok: boolean
  roomDbConfigured: boolean
  sources: AdminSource[]
  enabledSources: number
  activeRooms: number
  blockedCount: number
  rateLimitEnabled: boolean
  config: AdminConfig
}
export type BlockRow = { ip: string; reason: string; created_at: number; expires_at: number }
export type VisitRow = {
  ip: string
  first_at: number
  last_at: number
  hits: number
  ua: string
  country: string
  region: string
  city: string
  last_path: string
}
export type WhoAmI = { ip: string; country: string; region: string; city: string }
export type TrafficDay = { day: string; hits: number; ips: number }
export type GeoBucket = { country: string; region: string; city: string; hits: number; ips: number }
export type SecurityEvent = {
  id: number
  at: number
  kind: string
  ip: string
  country: string
  region: string
  city: string
  path: string
  detail: string
}
export type AdminHint = { level: 'ok' | 'info' | 'warn' | 'danger'; title: string; detail: string; tab?: string }
export type AdminInsights = {
  generatedAt: number
  days: number
  status: 'ok' | 'warn' | 'danger'
  traffic: { days: TrafficDay[]; totalHits: number; totalIps: number; todayHits: number; todayIps: number; yesterdayHits: number }
  geo: GeoBucket[]
  security: {
    events24h: number
    byKind: Record<string, number>
    blockedCount: number
    autoBlockEnabled: boolean
    rateLimitEnabled: boolean
    recent: SecurityEvent[]
  }
  sources: { total: number; enabled: number; disabled: number }
  playback: {
    total: number
    failingLines: number
    worst: { lineId: string; sourceId: string; runs: number; startupRate: number | null; p90Ms: number | null } | null
    unavailable?: string
  }
  hints: AdminHint[]
}
export type AdminRoom = {
  code: string
  peers: number | null
  title: string | null
  paused: boolean | null
  time: number | null
  by: string | null
  updatedAt: number
  ageSec: number
}
export type ProbeLogRow = { id: number; source_id: string; ok: number; ms: number; count: number; error: string | null; at: number }
export type ProbeStatRow = { source_id: string; runs: number; ok_runs: number; avg_ms: number; last_at: number; last_ok: number; last_error: string | null }
export type PlaybackLineStat = {
  lineId: string
  sourceId: string
  runs: number
  okRuns: number
  startupFailures: number
  startupRate: number | null
  p50Ms: number | null
  p90Ms: number | null
  proxyRuns: number
  directRuns: number
  rebuffers: number
  rebufferMs: number
  fatalCount: number
  lastAt: number
  lastFailAt: number | null
  lastFailReason: string | null
}
export type PlaybackStats = {
  days: number
  since: number
  total: number
  lines: PlaybackLineStat[]
  unavailable?: string
}
export type AuditReport = {
  at?: string
  base?: string
  commit?: string
  passed?: number
  total?: number
  failed?: number | Array<{ id?: string; name?: string; detail?: string }>
  fatal?: string | null
  results?: Array<{ id?: string; name?: string; ok?: boolean; detail?: string }>
}
export type SourceTestResult = { ok: boolean; count: number; ms: number; error?: string }
export type SourceProbeRow = SourceTestResult & { id: string; name: string }
export type ProbeAllResult = { testedAt: number; rows: SourceProbeRow[] }
export type SourceCheckRow = SourceProbeRow & { enabled: number; site?: string | null; total?: number | null }
export type SourceCheckResult = { testedAt: number; rows: SourceCheckRow[]; disabled: number; pending: number }
export type SourceImportResult = { added: number; updated: number; skipped: number; total: number; errors: string[] }
export type HealthInfo = {
  ok: boolean
  tmdbConfigured: boolean
  mock: boolean
  region: string
  roomRelayConfigured: boolean
  roomSocketConfigured: boolean
  cloudLibraryConfigured: boolean
  hlsSigned: boolean
}

export type AdminApiError = Error & { status?: number; code?: string }

async function call<T>(path: string, method: string, body?: unknown, token?: string): Promise<T> {
  const response = await fetch(`${base()}/admin${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-admin-token': token ?? getAdminToken(),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    throw new Error('后台返回了非 JSON 内容')
  }
  if (!response.ok) {
    const error = new Error((data as { error?: string } | null)?.error || `后台请求失败（HTTP ${response.status}）`) as AdminApiError
    error.status = response.status
    error.code = (data as { code?: string } | null)?.code
    throw error
  }
  return data as T
}

export const adminApi = {
  overview: (token?: string) => call<AdminOverview>('/overview', 'GET', undefined, token),
  insights: (days = 7) => call<AdminInsights>(`/insights?days=${days}`, 'GET'),
  listSources: () => call<{ sources: AdminSource[] }>('/sources', 'GET'),
  addSource: (payload: { name: string; api: string; id?: string }) => call<AdminSource>('/sources', 'POST', payload),
  updateSource: (id: string, payload: Partial<{ name: string; api: string; enabled: number; sort: number }>) =>
    call<AdminSource>(`/sources/${id}`, 'PUT', payload),
  deleteSource: (id: string) => call<{ deleted: string }>(`/sources/${id}`, 'DELETE'),
  testSource: (payload: { id?: string; api?: string; name?: string }) => call<SourceTestResult>('/sources/test', 'POST', payload),
  testAllSources: () => call<ProbeAllResult>('/sources/test-all', 'POST', {}),
  importSources: (items: unknown[]) => call<SourceImportResult>('/sources/import', 'POST', { items }),
  checkSources: () => call<SourceCheckResult>('/sources/check', 'POST', {}),
  getConfig: () => call<{ config: AdminConfig }>('/config', 'GET'),
  setConfig: (key: string, value: string) => call<{ config: AdminConfig }>('/config', 'PUT', { key, value }),
  listVisits: () => call<{ visits: VisitRow[] }>('/visits', 'GET'),
  clearVisits: () => call<{ cleared: number }>('/visits', 'DELETE'),
  whoami: () => call<WhoAmI>('/whoami', 'GET'),
  listBlocked: () => call<{ blocked: BlockRow[] }>('/blocklist', 'GET'),
  addBlocked: (payload: { ip: string; reason?: string; ttlMinutes?: number }) => call<BlockRow>('/blocklist', 'POST', payload),
  removeBlocked: (ip: string) => call<{ removed: string }>(`/blocklist?ip=${encodeURIComponent(ip)}`, 'DELETE'),
  listRooms: () => call<{ rooms: AdminRoom[]; activeWindowSec: number }>('/rooms', 'GET'),
  closeRoom: (code: string) => call<{ closed: string; existed: boolean }>(`/rooms/${code}`, 'DELETE'),
  listProbes: (limit = 30) => call<{ rows: ProbeLogRow[]; stats: ProbeStatRow[] }>(`/probes?limit=${limit}`, 'GET'),
  playbackStats: (days = 7) => call<PlaybackStats>(`/playback?days=${days}`, 'GET'),
  getAudit: () => call<{ report: AuditReport | null; at: number | null }>('/audit', 'GET'),
  saveAudit: (report: AuditReport) => call<{ saved: boolean; at: number; total: number }>('/audit', 'PUT', { report }),
}

export async function fetchHealth(): Promise<HealthInfo> {
  const response = await fetch(`${base()}/health`, { headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error('健康检查失败')
  return (await response.json()) as HealthInfo
}