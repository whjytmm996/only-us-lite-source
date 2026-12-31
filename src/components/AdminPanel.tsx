import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react'
import { DiagnosticsPanel } from './DiagnosticsPanel'
import { AdminTitlesPanel } from './AdminTitlesPanel'
import { AdminTicketsPanel } from './AdminTicketsPanel'
import { APP_VERSION } from '../version'
import { fetchHomeRailSummary, type HomeRailSummary } from './DiscoverPanel'
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog'
import { SOURCE_CLEANLINESS_LABELS } from '../../shared/line-vocabulary'
import { lineLedger, unlockLine } from '../lib/line-probe'
import {
  adminApi,
  clearAdminToken,
  fetchHealth,
  getAdminToken,
  setAdminToken,
  type AdminInsights,
  type AdminLineCheck,
  type AdminOverview,
  type AdminRoom,
  type AdminReadout,
  type AdminSource,
  type AuditReport,
  type BlockRow,
  type GeoBucket,
  type HealthInfo,
  type PlaybackStats,
  type ProbeLogRow,
  type ProbeStatRow,
  type SourceDuplicateGroup,
  type SecurityEvent,
  type SourceTestResult,
  type VisitRow,
  type WhoAmI,
} from '../lib/admin-client'

type Tab = 'sources' | 'lines' | 'rooms' | 'release' | 'audit' | 'security' | 'access' | 'overview' | 'titles' | 'tickets' | 'diagnostics'
type TestState = SourceTestResult | 'loading'

function isRecordWithItems(value: unknown): value is { items: unknown[] } {
  return typeof value === 'object' && value !== null && Array.isArray((value as { items?: unknown }).items)
}
type ReleaseInfo = {
  json: { version?: string; app?: string } | null
  build: { version?: string; commit?: string; builtAt?: string } | null
  sw: string | null
  cached: string[]
  checkedAt: number
}

/** 测速分级：1.5s 内绿光（可用且快）、3s 内黄（偏慢）、更慢琥珀（仍可用）、失败红灯。 */
function gradeOf(result: TestState | undefined): 'idle' | 'loading' | 'good' | 'warn' | 'slow' | 'bad' {
  if (!result) return 'idle'
  if (result === 'loading') return 'loading'
  if (!result.ok) return 'bad'
  if (result.ms <= 1500) return 'good'
  if (result.ms <= 3000) return 'warn'
  return 'slow'
}

/** 秒 → m:ss */
function fmtClock(sec: number): string {
  const total = Math.max(0, Math.round(sec))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'overview', label: '总览' },
  { id: 'titles', label: '片目库' },
  { id: 'tickets', label: '反馈工单' },
  { id: 'rooms', label: '房间' },
  { id: 'sources', label: '片源' },
  { id: 'lines', label: '线路' },
  { id: 'security', label: '安全' },
  { id: 'release', label: '发布与体检' },
  { id: 'diagnostics', label: '日志' },
]

function Light({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`admin-light ${ok ? 'on' : 'off'}`}>
      <i aria-hidden="true" />
      {label}
    </span>
  )
}

/** 片源测速灯：绿=秒回、黄=偏慢、红=不可用、灰=还没测、闪=正在测。 */
function SourceLight({ grade }: { grade: ReturnType<typeof gradeOf> }) {
  return (
    <span className={`admin-light ${grade}`}>
      <i aria-hidden="true" />
    </span>
  )
}

/** 体检报告的 failed 在 latest.json 里是数组；空数组不能被当成「有失败」。 */
function auditFailCount(report: AuditReport): number {
  const failed = report.failed as unknown
  if (Array.isArray(failed)) return failed.length
  if (typeof failed === 'number') return failed
  return Math.max(0, (report.total ?? 0) - (report.passed ?? 0))
}

const SECURITY_KIND_LABEL: Record<string, string> = {
  auth_fail: '令牌错误',
  auth_locked: '令牌锁定',
  rate_limit: '触发限流',
  auto_block: '自动封禁',
  blocked_hit: '封禁拦截',
  admin_action: '后台操作',
}

function securityKindLabel(kind: string): string {
  return SECURITY_KIND_LABEL[kind] ?? kind
}

const GEO_ZH: Record<string, string> = {
  beijing: '北京', shanghai: '上海', tianjin: '天津', chongqing: '重庆', hebei: '河北', shanxi: '山西',
  'inner mongolia': '内蒙古', liaoning: '辽宁', jilin: '吉林', heilongjiang: '黑龙江', jiangsu: '江苏',
  zhejiang: '浙江', anhui: '安徽', fujian: '福建', jiangxi: '江西', shandong: '山东', henan: '河南',
  hubei: '湖北', hunan: '湖南', guangdong: '广东', guangxi: '广西', hainan: '海南', sichuan: '四川',
  guizhou: '贵州', yunnan: '云南', tibet: '西藏', shaanxi: '陕西', gansu: '甘肃', qinghai: '青海',
  ningxia: '宁夏', xinjiang: '新疆', 'hong kong': '香港', macau: '澳门', macao: '澳门', taiwan: '台湾',
  hangzhou: '杭州', nanjing: '南京', suzhou: '苏州', guangzhou: '广州', shenzhen: '深圳', chengdu: '成都',
  wuhan: '武汉', xian: '西安', "xi'an": '西安', changsha: '长沙', zhengzhou: '郑州', qingdao: '青岛',
  xiamen: '厦门', fuzhou: '福州', ningbo: '宁波', wuxi: '无锡', dongguan: '东莞', foshan: '佛山',
  'new york': '纽约', california: '加利福尼亚', 'los angeles': '洛杉矶', 'san francisco': '旧金山',
  'san jose': '圣何塞', washington: '华盛顿', virginia: '弗吉尼亚', ashburn: '阿什本',
  texas: '得克萨斯', seattle: '西雅图', chicago: '芝加哥', tokyo: '东京', osaka: '大阪', kyoto: '京都',
  shibuya: '涩谷', shinjuku: '新宿', 'central singapore': '新加坡中部', singapore: '新加坡',
  'kuala lumpur': '吉隆坡', bangkok: '曼谷', seoul: '首尔', busan: '釜山', london: '伦敦',
  manchester: '曼彻斯特', paris: '巴黎', berlin: '柏林', frankfurt: '法兰克福', hesse: '黑森',
  munich: '慕尼黑', amsterdam: '阿姆斯特丹', sydney: '悉尼', melbourne: '墨尔本', toronto: '多伦多',
  vancouver: '温哥华', dubai: '迪拜',
}

function localizeGeoName(name: string): string {
  const key = name.trim().toLowerCase()
  return GEO_ZH[key] ?? name.trim()
}

let countryDisplayNames: Intl.DisplayNames | null | undefined
function countryName(code: string): string {
  const clean = code.trim().toUpperCase()
  if (!clean) return ''
  if (clean === 'CN') return '中国'
  if (countryDisplayNames === undefined) {
    try {
      countryDisplayNames = new Intl.DisplayNames(['zh-CN'], { type: 'region' })
    } catch {
      countryDisplayNames = null
    }
  }
  try {
    return countryDisplayNames?.of(clean) || clean
  } catch {
    return clean
  }
}

/** 把国家代码 + 省/市拼成可读地区；去重同名省市（Shanghai / Shanghai）。 */
function fmtGeo(row: { country?: string | null; region?: string | null; city?: string | null } | null | undefined): string {
  if (!row) return ''
  const parts: string[] = []
  const country = countryName(row.country ?? '')
  const region = localizeGeoName(row.region ?? '')
  const city = localizeGeoName(row.city ?? '')
  if (country) parts.push(country)
  if (region && !parts.some(item => item.toLowerCase() === region.toLowerCase())) parts.push(region)
  if (city && !parts.some(item => item.toLowerCase() === city.toLowerCase())) parts.push(city)
  return parts.join(' · ')
}

function uaKind(ua: string): 'bot' | 'mobile' | 'desktop' {
  if (/headless|bot|crawler|spider|curl|python|wget|go-http|okhttp|axios|scrapy/i.test(ua)) return 'bot'
  if (/mobile|android|iphone|ipad/i.test(ua)) return 'mobile'
  return 'desktop'
}

function fmtWhen(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function GeoBars({ geo, limit = 6 }: { geo: GeoBucket[]; limit?: number }) {
  const rows = geo.slice(0, limit)
  const max = Math.max(1, ...rows.map(row => row.hits))
  if (rows.length === 0) {
    return <p className="admin-empty">升级后产生新的页面访问，这里会按「国家 · 省 · 市」显示分布。</p>
  }
  return (
    <div className="admin-geo-list">
      {rows.map((row, index) => (
        <div className="admin-geo-row" key={`${row.country}-${row.region}-${row.city}-${index}`}>
          <div className="admin-geo-top">
            <span>{fmtGeo(row) || '未知地区'}</span>
            <b>{row.hits} 次 · {row.ips} IP</b>
          </div>
          <div className="admin-geo-track">
            <i style={{ width: `${Math.max(4, Math.round((row.hits / max) * 100))}%` }} />
          </div>
        </div>
      ))}
    </div>
  )
}

function SecurityEventList({ events, limit = 8 }: { events: SecurityEvent[]; limit?: number }) {
  const rows = events.slice(0, limit)
  if (rows.length === 0) {
    return <p className="admin-empty">还没有安全事件。令牌错误、限流、封禁拦截与后台操作都会记在这里。</p>
  }
  return (
    <ul className="admin-event-list">
      {rows.map(event => (
        <li key={event.id}>
          <span className={`admin-event-tag is-${event.kind}`}>{securityKindLabel(event.kind)}</span>
          <div>
            <strong>{fmtGeo(event) || event.ip || '未知来源'}</strong>
            <p>{event.detail || event.path || '—'} · {fmtWhen(event.at)}</p>
          </div>
        </li>
      ))}
    </ul>
  )
}

export function AdminPanel() {
  const [phase, setPhase] = useState<'gate' | 'console'>('gate')
  const [tokenInput, setTokenInput] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<Tab>('overview')
  /** 本机线路账本：切到「线路」时读一次，解锁/刷新后重读 */
  const [ledger, setLedger] = useState<ReturnType<typeof lineLedger>>([])
  const [playback, setPlayback] = useState<PlaybackStats | null>(null)
  const [playbackLoading, setPlaybackLoading] = useState(false)
  const [data, setData] = useState<AdminOverview | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const [readout, setReadout] = useState<AdminReadout | null>(null)
  const [homeRails, setHomeRails] = useState<HomeRailSummary | null>(null)
  const [versionGate, setVersionGate] = useState<{ pageVersion: string; version: string; buildVersion: string; commit: string; sw: string; ok: boolean } | null>(null)
  const [health, setHealth] = useState<HealthInfo | null>(null)
  const [tests, setTests] = useState<Record<string, TestState>>({})
  const [probing, setProbing] = useState(false)
  const [form, setForm] = useState({ name: '', api: '' })
  const [bulkText, setBulkText] = useState('')
  const [editing, setEditing] = useState<AdminSource | null>(null)
  const [message, setMessage] = useState('')
  const [maxLen, setMaxLen] = useState('40')
  const [duplicates, setDuplicates] = useState<SourceDuplicateGroup[]>([])
  const [dupLoading, setDupLoading] = useState(false)
  const [blocked, setBlocked] = useState<BlockRow[]>([])
  const [visits, setVisits] = useState<VisitRow[]>([])
  const [visitsLoading, setVisitsLoading] = useState(false)
  const [visitQuery, setVisitQuery] = useState('')
  const [meIp, setMeIp] = useState('')
  const [blockForm, setBlockForm] = useState({ ip: '', reason: '', ttl: '1440' })
  const [rlContent, setRlContent] = useState('60')
  const [rlHls, setRlHls] = useState('600')
  const [rlRoom, setRlRoom] = useState('120')
  const [rooms, setRooms] = useState<AdminRoom[]>([])
  const [roomsAt, setRoomsAt] = useState(0)
  const [roomsLoading, setRoomsLoading] = useState(false)
  const [probeLog, setProbeLog] = useState<{ rows: ProbeLogRow[]; stats: ProbeStatRow[] }>({ rows: [], stats: [] })
  const [audit, setAudit] = useState<{ report: AuditReport | null; at: number | null }>({ report: null, at: null })
  const [lineChecks, setLineChecks] = useState<AdminLineCheck[]>([])
  const [checkBusy, setCheckBusy] = useState(false)
  const [checkForm, setCheckForm] = useState<{ titleName: string; lineId: string; sourceName: string; checkpoint: 'start' | 'mid' | 'end'; result: 'clean' | 'dirty'; note: string }>({ titleName: '', lineId: '', sourceName: '', checkpoint: 'start', result: 'clean', note: '' })

  useEffect(() => {
    const meta = document.createElement('meta')
    meta.name = 'robots'
    meta.content = 'noindex, nofollow'
    document.head.appendChild(meta)
    return () => { meta.remove() }
  }, [])
  const [release, setRelease] = useState<ReleaseInfo | null>(null)
  const [quick, setQuick] = useState<Array<{ name: string; ok: boolean; ms: number; note: string }>>([])
  const [quickBusy, setQuickBusy] = useState(false)
  const [insights, setInsights] = useState<AdminInsights | null>(null)
  const [insightsLoading, setInsightsLoading] = useState(false)
  const [me, setMe] = useState<WhoAmI | null>(null)
  const [visitMode, setVisitMode] = useState<'all' | 'today' | 'bot' | 'blocked'>('all')
  const [autoThreshold, setAutoThreshold] = useState('3')
  const [autoMinutes, setAutoMinutes] = useState('10')

  const loadRooms = useCallback(async () => {
    setRoomsLoading(true)
    try {
      const result = await adminApi.listRooms()
      setRooms(result.rooms)
      setRoomsAt(Date.now())
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取房间失败')
    } finally {
      setRoomsLoading(false)
    }
  }, [])

  const loadProbes = useCallback(async () => {
    try {
      setProbeLog(await adminApi.listProbes(30))
    } catch {
      setProbeLog({ rows: [], stats: [] })
    }
  }, [])

  const loadLineChecks = useCallback(async () => {
    try {
      const result = await adminApi.listLineChecks({ limit: '40' })
      setLineChecks(result.checks)
    } catch {
      setLineChecks([])
    }
  }, [])

  const submitLineCheck = async (event: FormEvent) => {
    event.preventDefault()
    if (!checkForm.lineId.trim()) return
    setCheckBusy(true)
    setError('')
    try {
      const result = await adminApi.recordLineCheck({
        titleName: checkForm.titleName.trim() || undefined,
        lineId: checkForm.lineId.trim(),
        sourceName: checkForm.sourceName.trim() || undefined,
        checkpoint: checkForm.checkpoint,
        result: checkForm.result,
        note: checkForm.note.trim() || undefined,
      })
      setNotice(`抽检已记录：${checkForm.lineId} → ${result.state}（该片干净线 ${result.clean_line_count} 条）`)
      await loadLineChecks()
    } catch (err) {
      setError(err instanceof Error ? err.message : '记录抽检失败')
    } finally {
      setCheckBusy(false)
    }
  }

  const loadPlayback = useCallback(async () => {
    setPlaybackLoading(true)
    try {
      setPlayback(await adminApi.playbackStats(7))
    } catch (err) {
      setPlayback({
        days: 7,
        since: 0,
        total: 0,
        lines: [],
        unavailable: err instanceof Error ? err.message : '读取播放遥测失败',
      })
    } finally {
      setPlaybackLoading(false)
    }
  }, [])

  const loadInsights = useCallback(async () => {
    setInsightsLoading(true)
    try {
      setInsights(await adminApi.insights(7))
    } catch {
      setInsights(null)
    } finally {
      setInsightsLoading(false)
    }
  }, [])

  const loadSecurity = useCallback(async () => {
    setVisitsLoading(true)
    void loadInsights()
    try {
      const [visitResult, blockResult, meResult] = await Promise.allSettled([
        adminApi.listVisits(),
        adminApi.listBlocked(),
        adminApi.whoami(),
      ])
      if (visitResult.status === 'fulfilled') setVisits(visitResult.value.visits)
      else setVisits([])
      if (blockResult.status === 'fulfilled') setBlocked(blockResult.value.blocked)
      else setBlocked([])
      if (meResult.status === 'fulfilled') {
        setMe(meResult.value)
        setMeIp(meResult.value.ip)
      } else {
        setMeIp('')
      }
    } finally {
      setVisitsLoading(false)
    }
  }, [loadInsights])

  const loadAudit = useCallback(async () => {
    try {
      setAudit(await adminApi.getAudit())
    } catch {
      setAudit({ report: null, at: null })
    }
  }, [])

  const loadRelease = useCallback(async () => {
    const grab = async (url: string) => {
      const res = await fetch(url, { cache: 'no-store' })
      if (!res.ok) throw new Error(String(res.status))
      return res
    }
    const [json, build, swText] = await Promise.all([
      grab('/version.json').then(res => res.json() as Promise<{ version?: string; app?: string }>).catch(() => null),
      grab('/build.json').then(res => res.json() as Promise<{ version?: string; commit?: string; builtAt?: string }>).catch(() => null),
      grab('/sw.js').then(res => res.text()).catch(() => ''),
    ])
    const sw = /only-us-shell-[a-f0-9]+/.exec(swText)?.[0] ?? null
    const cached = await caches.keys().catch(() => [] as string[])
    setRelease({
      json,
      build,
      sw,
      cached: cached.filter(key => key.startsWith('only-us-shell-')),
      checkedAt: Date.now(),
    })
  }, [])

  const runQuick = async () => {
    setQuickBusy(true)
    setQuick([])
    const items: Array<{ name: string; ok: boolean; ms: number; note: string }> = []
    const probe = async (name: string, url: string, noteOf?: (res: Response) => Promise<string>) => {
      const started = performance.now()
      try {
        const res = await fetch(url, { cache: 'no-store' })
        const ms = Math.round(performance.now() - started)
        let note = `HTTP ${res.status}`
        if (noteOf) note = await noteOf(res).catch(() => note)
        items.push({ name, ok: res.ok, ms, note })
      } catch (err) {
        items.push({ name, ok: false, ms: Math.round(performance.now() - started), note: err instanceof Error ? err.message : '失败' })
      }
      setQuick([...items])
    }
    await probe('首页可打开', '/')
    await probe('健康检查', '/api/health', async res => {
      const body = (await res.json()) as { ok?: boolean }
      return body.ok ? 'ok' : 'health 返回 not ok'
    })
    await probe('热门片库', '/api/catalog/trending?page=1', async res => {
      const body = (await res.json()) as { results?: unknown[] }
      return `${Array.isArray(body.results) ? body.results.length : 0} 部`
    })
    setQuickBusy(false)
  }

  const closeRoom = (code: string) => {
    setConfirm({
      title: '强制关闭房间',
      description: `强制关闭房间 ${code}？两端会立刻断开，房间状态清空。`,
      confirmLabel: '强制关闭',
      danger: true,
      onConfirm: () => run(async () => {
        await adminApi.closeRoom(code)
        await loadRooms()
      }, `已关闭 ${code}`),
    })
  }

  /** 云主机跑完体检后把 latest.json 拖进来即可，token 不出本机。 */
  const importAudit = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const report = JSON.parse(await file.text()) as AuditReport
      await run(async () => {
        await adminApi.saveAudit(report)
        await loadAudit()
      }, `已导入体检报告（${report.passed ?? 0}/${report.total ?? 0}）`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '报告不是合法 JSON')
    }
  }

  const refresh = useCallback(async () => {
    const overview = await adminApi.overview()
    setData(overview)
    setMessage(overview.config.maintenance_message ?? '')
    setMaxLen(overview.config.cms_max_query_len ?? '80')
    setRlContent(overview.config.rl_content_per_min ?? '60')
    setRlHls(overview.config.rl_hls_per_min ?? '600')
    setRlRoom(overview.config.rl_room_per_min ?? '120')
    setAutoThreshold(overview.config.auto_block_threshold ?? '3')
    setAutoMinutes(overview.config.auto_block_minutes ?? '10')
    fetchHealth().then(setHealth).catch(() => setHealth(null))
    adminApi.listBlocked().then(result => setBlocked(result.blocked)).catch(() => setBlocked([]))
    adminApi.readout().then(setReadout).catch(() => setReadout(null))
    // 只读口径：完整跑前台首页同一套识别/去重/减 Hero 计算，只读不写，保证后台三轨与前台同源同数。
    fetchHomeRailSummary().then(setHomeRails).catch(() => setHomeRails(null))
    Promise.all([
      fetch('/version.json', { cache: 'no-store' }).then(res => res.json()).catch(() => null),
      fetch('/build.json', { cache: 'no-store' }).then(res => res.json()).catch(() => null),
      fetch('/sw.js', { cache: 'no-store' }).then(res => res.text()).catch(() => ''),
    ]).then(([ver, build, swText]) => {
      const version = String((ver as { version?: string } | null)?.version ?? '')
      const buildVersion = String((build as { version?: string } | null)?.version ?? '')
      const commit = String((build as { commit?: string } | null)?.commit ?? '')
      const sw = String(swText).match(/only-us-shell-[a-z0-9]+/i)?.[0] ?? ''
      const pageVersion = APP_VERSION
      setVersionGate({
        pageVersion,
        version,
        buildVersion,
        commit,
        sw,
        ok: Boolean(pageVersion && version === pageVersion && version === buildVersion && commit && sw),
      })
    })
  }, [])

  useEffect(() => {
    if (!getAdminToken()) return
    refresh().then(() => setPhase('console')).catch(() => clearAdminToken())
  }, [refresh])

  useEffect(() => {
    if (phase !== 'console') return
    if (tab === 'overview') void loadInsights()
    if (tab === 'rooms') void loadRooms()
    if (tab === 'sources') void loadProbes()
    if (tab === 'lines') { void loadLineChecks(); void loadPlayback() }
    if (tab === 'release') {
      void loadRelease()
      void loadAudit()
    }
    if (tab === 'security') void loadSecurity()
    if (tab === 'diagnostics') void loadInsights()
  }, [phase, tab, loadRooms, loadProbes, loadAudit, loadRelease, loadSecurity, loadInsights])

  const run = useCallback(
    async (action: () => Promise<unknown>, okNotice?: string) => {
      setBusy(true)
      setError('')
      setNotice('')
      try {
        await action()
        await refresh()
        if (tab === 'overview' || tab === 'security') void loadInsights()
        if (okNotice) setNotice(okNotice)
        return true
      } catch (err) {
        setError(err instanceof Error ? err.message : '操作失败')
        return false
      } finally {
        setBusy(false)
      }
    },
    [refresh, tab, loadInsights],
  )

  const submitGate = async (event: FormEvent) => {
    event.preventDefault()
    const token = tokenInput.trim()
    if (!token) return
    setBusy(true)
    setError('')
    try {
      await adminApi.overview(token)
      setAdminToken(token)
      await refresh()
      setPhase('console')
    } catch (err) {
      setError(err instanceof Error ? err.message : '进入失败')
    } finally {
      setBusy(false)
    }
  }

  const exit = () => {
    clearAdminToken()
    window.location.href = '/'
  }

  const logout = () => {
    clearAdminToken()
    setPhase('gate')
    setData(null)
    setTokenInput('')
  }

  const addSource = (event: FormEvent) => {
    event.preventDefault()
    if (!form.name.trim() || !form.api.trim()) {
      setError('名称和 api 都要填')
      return
    }
    void run(() => adminApi.addSource({ name: form.name.trim(), api: form.api.trim() }), '已新增源站').then(ok => {
      if (ok) setForm({ name: '', api: '' })
    })
  }

  const saveEdit = (event: FormEvent) => {
    event.preventDefault()
    if (!editing) return
    const target = editing
    const previous = data?.sources.find(item => item.id === target.id)
    const cleanlinessChanged = (target.cleanliness ?? 'unknown') !== (previous?.cleanliness ?? 'unknown')
    if (cleanlinessChanged && !(target.cleanliness_note ?? '').trim()) {
      setError('改干净度必须填写备注')
      return
    }
    void run(
      () => adminApi.updateSource(target.id, {
        name: target.name,
        api: target.api,
        sort: target.sort,
        is_adult: target.is_adult ? 1 : 0,
        ...(cleanlinessChanged ? { cleanliness: target.cleanliness ?? 'unknown', cleanliness_note: target.cleanliness_note ?? '' } : {}),
      }),
      '已保存',
    ).then(() => setEditing(null))
  }

  const toggle = (source: AdminSource) =>
    void run(() => adminApi.updateSource(source.id, { enabled: source.enabled ? 0 : 1 }), source.enabled ? '已停用' : '已启用')

  const remove = (source: AdminSource) => {
    setConfirm({
      title: '停用源站',
      description: `停用源站「${source.name}」并标记 blocked？记录会保留，可恢复。`,
      confirmLabel: '停用并标记',
      danger: true,
      onConfirm: () => run(() => adminApi.deleteSource(source.id), '已停用并标记 blocked'),
    })
  }

  const test = async (source: AdminSource) => {
    setTests(prev => ({ ...prev, [source.id]: 'loading' }))
    try {
      const result = await adminApi.testSource({ id: source.id })
      setTests(prev => ({ ...prev, [source.id]: result }))
      if (result.ok && source.enabled !== 1) {
        setNotice(`「${source.name}」测试通过，已自动重新启用`)
        await refresh()
      } else if (!result.ok) {
        await refresh()
      }
    } catch (err) {
      setTests(prev => ({ ...prev, [source.id]: { ok: false, count: 0, ms: 0, error: err instanceof Error ? err.message : '测试失败' } }))
    }
  }

  /** 一键测速 + 自动整理：服务端并发探测全部源（含已停用），超时的自动停用、能用的按耗时排前面。 */
  const checkAll = async () => {
    if ((data?.sources ?? []).length === 0) return
    setBusy(true)
    setError('')
    setNotice('')
    setProbing(true)
    setTests(() => {
      const next: Record<string, TestState> = {}
      for (const source of data?.sources ?? []) next[source.id] = 'loading'
      return next
    })
    try {
      const result = await adminApi.checkSources()
      const next: Record<string, TestState> = {}
      for (const row of result.rows) next[row.id] = { ok: row.ok, count: row.count, ms: row.ms, error: row.error }
      setTests(next)
      await refresh()
      const online = result.rows.filter(row => row.ok).length
      const more = result.pending > 0 ? ` · 还有 ${result.pending} 个没测，再点一次继续` : ''
      setNotice(
        `测速完成：${online}/${result.rows.length} 在线，${result.disabled} 个已自动停用并折叠${more} · ${new Date(result.testedAt).toLocaleTimeString()}`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : '测速失败')
      setTests({})
    } finally {
      setProbing(false)
      setBusy(false)
    }
  }

  /** 批量导入：粘一段 JSON 数组（影牛/资源站导出的那种），按 api 去重，已有的只更新元信息。 */
  const bulkImport = () => {
    const text = bulkText.trim()
    if (!text) {
      setError('先把要导入的 JSON 粘进来')
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      setError('不是合法 JSON：检查有没有多余的逗号或中文引号')
      return
    }
    const items = Array.isArray(parsed) ? parsed : isRecordWithItems(parsed) ? parsed.items : null
    if (!items) {
      setError('需要 JSON 数组，或 {"items":[…]}')
      return
    }
    void run(async () => {
      const result = await adminApi.importSources(items)
      const tail = result.errors.length ? ` · 跳过 ${result.skipped} 条（${result.errors[0]}）` : ''
      setBulkText('')
      setNotice(`导入完成：新增 ${result.added}，更新 ${result.updated}${tail} · 现有 ${result.total} 个源`)
    })
  }

  /** 排序上移/下移：sort 越小越优先，搜索时会优先露出这些源的片。按 id 定位，分组渲染也不会错位。 */
  const move = (id: string, delta: -1 | 1) => {
    const list = data?.sources ?? []
    const index = list.findIndex(source => source.id === id)
    const self = list[index]
    const other = list[index + delta]
    if (!self || !other) return
    void run(async () => {
      await adminApi.updateSource(self.id, { sort: other.sort })
      await adminApi.updateSource(other.id, { sort: self.sort })
    })
  }

  const setConfig = (key: string, value: string, okNotice?: string) => void run(() => adminApi.setConfig(key, value), okNotice)

  const addBlock = (event: FormEvent) => {
    event.preventDefault()
    const ip = blockForm.ip.trim()
    if (!ip) {
      setError('IP 不能为空')
      return
    }
    if (meIp && ip === meIp) {
      setError('这是你当前后台 IP，封了会把自己锁在页面外')
      return
    }
    const rawTtl = blockForm.ttl.trim()
    // 清空输入不等于永久：默认 24 小时。永久必须明确点「永久」或填 0。
    const ttl = rawTtl === '' ? 1440 : Number(rawTtl)
    if (!Number.isFinite(ttl) || ttl < 0) {
      setError('封禁时长必须是大于等于 0 的分钟数')
      return
    }
    const executeBlock = () => void run(async () => {
      await adminApi.addBlocked({ ip, reason: blockForm.reason.trim(), ttlMinutes: ttl })
      await loadSecurity()
    }, `已封禁 ${ip}`).then(ok => {
      if (ok) setBlockForm({ ip: '', reason: '', ttl: '1440' })
    })
    if (ttl === 0) {
      setConfirm({
        title: '永久封禁 IP',
        description: `永久封禁 ${ip}？这个 IP 将不能打开页面，也不能调用除后台外的接口。`,
        confirmLabel: '永久封禁',
        danger: true,
        onConfirm: executeBlock,
      })
      return
    }
    executeBlock()
  }

  const removeBlock = (ip: string) => {
    setConfirm({
      title: '解封 IP',
      description: `解封 ${ip}？`,
      confirmLabel: '解封',
      onConfirm: () => run(async () => {
        await adminApi.removeBlocked(ip)
        await loadSecurity()
      }, '已解封'),
    })
  }

  const clearVisitLog = () => {
    setConfirm({
      title: '清空访客记录',
      description: '清空所有访客 IP 记录？封禁名单不受影响。',
      confirmLabel: '清空记录',
      danger: true,
      onConfirm: () => run(async () => {
        const result = await adminApi.clearVisits()
        await loadSecurity()
        setVisitQuery('')
        setNotice(`已清空 ${result.cleared} 条访客记录`)
      }),
    })
  }

  const saveLimits = () =>
    void run(async () => {
      await adminApi.setConfig('rl_content_per_min', rlContent)
      await adminApi.setConfig('rl_hls_per_min', rlHls)
      await adminApi.setConfig('rl_room_per_min', rlRoom)
    }, '已保存额度')

  const saveAutoBlock = () =>
    void run(async () => {
      await adminApi.setConfig('auto_block_threshold', autoThreshold)
      await adminApi.setConfig('auto_block_minutes', autoMinutes)
    }, '已保存自动防护参数')

  const renderSourceRow = (source: AdminSource, index: number, listLength: number) => {
    const result = tests[source.id]
    const grade = gradeOf(result)
    const measured = result && result !== 'loading' ? result : null
    const alive = source.enabled === 1
    return (
      <li key={source.id} className={`${alive ? '' : 'disabled'} grade-${grade}`}>
        <div className="admin-source-main">
          <div className="admin-source-title">
            <SourceLight grade={grade} />
            <strong>{source.name}</strong>
            {source.is_adult === 1 && <em className="admin-priority-tag is-warn">成人</em>}
            {(() => {
              const cleanState = (source.cleanliness ?? 'unknown') as keyof typeof SOURCE_CLEANLINESS_LABELS
              const tone = cleanState === 'clean' ? 'is-ok' : cleanState === 'unknown' ? 'is-warn' : 'is-danger'
              return <em className={`admin-priority-tag ${tone}`}>干净度：{SOURCE_CLEANLINESS_LABELS[cleanState] ?? SOURCE_CLEANLINESS_LABELS.unknown}</em>
            })()}
            {source.merged_into_id && <em className="admin-priority-tag is-neutral">已合并 → {source.merged_into_id}</em>}
            {alive && index === 0 && <em className="admin-priority-tag is-brand">优先</em>}
            <code>{source.api}</code>
          </div>
          <div className="admin-source-meta">
            <span className="admin-sort-cell">
              排序 {source.sort}
              <button
                type="button"
                className="admin-move"
                onClick={() => move(source.id, -1)}
                disabled={busy || index === 0}
                title="上移一位，更优先"
                aria-label="上移"
              >
                ↑
              </button>
              <button
                type="button"
                className="admin-move"
                onClick={() => move(source.id, 1)}
                disabled={busy || index === listLength - 1}
                title="下移一位"
                aria-label="下移"
              >
                ↓
              </button>
            </span>
            {typeof source.total === 'number' && source.total > 0 && <span className="admin-muted-inline">{source.total} 部</span>}
            {grade === 'loading' && <span className="admin-testing">测试中…</span>}
            {measured && (
              <span className={`admin-probe-result ${grade}`}>
                {measured.ok ? `在线 ${measured.count} 条 · ${measured.ms}ms` : `不可用：${measured.error ?? '未知'} · ${measured.ms}ms`}
              </span>
            )}
            {!result && typeof source.last_ms === 'number' && source.last_ms > 0 && (
              <span className="admin-muted-inline">
                {alive
                  ? `上次 ${source.last_ms}ms${source.fail_count ? ` · 连挂 ${source.fail_count} 次（满 3 次停用）` : ''}`
                  : `已停用：连续 ${source.fail_count ?? 0} 次失败${source.last_error ? ` · ${source.last_error}` : ''}`}
              </span>
            )}
            {!result && !source.last_ms && <span className="admin-muted-inline">{alive ? '未测速' : '已停用 · 尚未测速'}</span>}
          </div>
        </div>
        <div className="admin-source-actions">
          <button type="button" className={`admin-switch ${alive ? 'on' : ''}`} onClick={() => toggle(source)} disabled={busy}>
            {alive ? '启用中' : '已停用'}
          </button>
          <button type="button" onClick={() => void test(source)} disabled={busy || grade === 'loading'}>测试</button>
          <button type="button" onClick={() => setEditing({ ...source })} disabled={busy}>编辑</button>
          <button type="button" className="admin-danger" onClick={() => remove(source)} disabled={busy}>删除</button>
        </div>
      </li>
    )
  }

  if (phase === 'gate') {
    return (
      <div className="admin-gate">
        <form className="admin-gate-card" onSubmit={submitGate}>
          <span className="admin-kicker">ONLY US · OWNER</span>
          <h1>后台控制台</h1>
          <p>两人私有放映室的维护入口。输入管理员令牌进入，令牌只存于本次会话。</p>
          <input
            type="password"
            value={tokenInput}
            onChange={event => setTokenInput(event.target.value)}
            placeholder="管理员令牌"
            autoFocus
            autoComplete="off"
          />
          {error && <div className="admin-error">{error}</div>}
          <button type="submit" disabled={busy || !tokenInput.trim()}>
            {busy ? '验证中…' : '进入'}
          </button>
          <button type="button" className="admin-ghost" onClick={exit}>
            返回放映室
          </button>
        </form>
      </div>
    )
  }

  const config = data?.config ?? {}
  const maintenanceOn = config.maintenance === '1'
  const proxyOn = config.hls_proxy_enabled !== '0'
  const blockedIps = new Set(blocked.map(row => row.ip))
  const visitFilter = visitQuery.trim().toLowerCase()
  const todayStart = new Date()
  todayStart.setHours(0, 0, 0, 0)
  const automatedCount = visits.filter(row => uaKind(row.ua) === 'bot').length
  const todayVisitsCount = visits.filter(row => row.last_at >= todayStart.getTime()).length
  let filteredVisits = visitFilter
    ? visits.filter(row => [row.ip, row.country, row.region, row.city, fmtGeo(row), row.last_path, row.ua].some(field => field.toLowerCase().includes(visitFilter)))
    : visits
  if (visitMode === 'today') filteredVisits = filteredVisits.filter(row => row.last_at >= todayStart.getTime())
  if (visitMode === 'bot') filteredVisits = filteredVisits.filter(row => uaKind(row.ua) === 'bot')
  if (visitMode === 'blocked') filteredVisits = filteredVisits.filter(row => blockedIps.has(row.ip))
  const visits24h = visits.filter(row => row.last_at >= Date.now() - 24 * 3600_000).length
  const trafficDays = insights?.traffic.days ?? []
  const maxTraffic = Math.max(1, ...trafficDays.map(day => day.hits))
  const deltaToday = insights ? insights.traffic.todayHits - insights.traffic.yesterdayHits : 0
  const deltaText = deltaToday > 0 ? `较昨日 +${deltaToday}` : deltaToday < 0 ? `较昨日 ${deltaToday}` : '与昨日持平'
  const insightStatusText = insights?.status === 'danger' ? '需要处理' : insights?.status === 'warn' ? '有提醒' : '运行正常'

  return (
    <div className="admin-shell">
      <header className="admin-nav">
        <div className="admin-brand">
          <strong>后台控制台</strong>
          <span>ONLY US · OWNER</span>
        </div>
        <div className="admin-nav-tools">
          <button type="button" className="admin-ghost" onClick={logout}>
            锁定
          </button>
          <button type="button" className="admin-ghost" onClick={exit}>
            返回放映室
          </button>
        </div>
      </header>

      <nav className="admin-tabs">
        {TABS.map(item => (
          <button
            key={item.id}
            type="button"
            className={tab === item.id ? 'active' : ''}
            onClick={() => {
              setTab(item.id)
              // 账本存在本机，切过去时读一次；服务端遥测只在打开「线路」时拉一次。
              if (item.id === 'lines') {
                setLedger(lineLedger())
                void loadPlayback()
              }
            }}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {error && <div className="admin-error banner">{error}</div>}
      {notice && <div className="admin-notice banner">{notice}</div>}

      {tab === 'titles' && <AdminTitlesPanel />}
      {tab === 'tickets' && <AdminTicketsPanel />}

      {tab === 'sources' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>片源采集站</h2>
            <span>改完即时生效，无需重新部署 · 启用 {data?.enabledSources ?? 0} / {data?.sources.length ?? 0}</span>
          </div>

          <div className="admin-probe-bar">
            <button type="button" className="admin-probe-all" onClick={() => void checkAll()} disabled={busy || probing}>
              {probing ? '测速中…' : '全部测速并整理'}
            </button>
            <span className="admin-probe-hint">
              按「上次检测时间」轮转探测全部源（含已停用），每次点都会接着测没轮到的那批；连续 3 次失败才自动停用，测通会自动恢复启用 · 能用的按耗时重排，靠前的源优先露出
            </span>
          </div>

          <form className="admin-add" onSubmit={addSource}>
            <input value={form.name} onChange={event => setForm(prev => ({ ...prev, name: event.target.value }))} placeholder="名称，如 金鹰资源" maxLength={40} />
            <input value={form.api} onChange={event => setForm(prev => ({ ...prev, api: event.target.value }))} placeholder="api 地址，http(s)://…/provide/vod/" maxLength={500} />
            <button type="submit" disabled={busy}>新增</button>
          </form>

          <div className="admin-bulk">
            <textarea
              value={bulkText}
              onChange={event => setBulkText(event.target.value)}
              placeholder={'批量导入：粘 JSON 数组即可，例如\n[{"name":"乐播资源站","api":"https://…/provide/vod/","site":"https://…","total":342968,"ms":526,"kind":"json"}]\n按 api 去重，已有的只更新元信息，不会覆盖启用状态。'}
              rows={5}
              spellCheck={false}
            />
            <div className="admin-bulk-foot">
              <button type="button" onClick={bulkImport} disabled={busy || !bulkText.trim()}>批量导入</button>
              <button type="button" className="admin-ghost" onClick={() => setBulkText('')} disabled={busy || !bulkText.trim()}>清空</button>
              <span>单次最多 300 条 · 导入后点「全部测速并整理」落启用状态</span>
            </div>
          </div>

          <ul className="admin-sources">
            {(data?.sources ?? [])
              .filter(source => source.enabled === 1)
              .map((source, index, list) => renderSourceRow(source, index, list.length))}
            {(data?.sources ?? []).filter(source => source.enabled === 1).length === 0 && (
              <li className="admin-empty">当前没有可用源站，搜索会回退到内置种子。</li>
            )}
          </ul>

          {(data?.sources ?? []).some(source => source.enabled !== 1) && (
            <details className="admin-offline-group">
              <summary>
                不可用 / 已停用 {(data?.sources ?? []).filter(source => source.enabled !== 1).length} 个（点开可单独重测；测通会自动恢复启用）
              </summary>
              <ul className="admin-sources">
                {(data?.sources ?? [])
                  .filter(source => source.enabled !== 1)
                  .map((source, index, list) => renderSourceRow(source, index, list.length))}
              </ul>
            </details>
          )}

          <div className="admin-subhead">
            <h3>重复片源检查</h3>
            <button
              type="button"
              disabled={busy || dupLoading}
              onClick={() => {
                setDupLoading(true)
                adminApi.listDuplicates().then(result => setDuplicates(result.groups)).catch(() => setDuplicates([])).finally(() => setDupLoading(false))
              }}
            >
              {dupLoading ? '检查中…' : '扫描疑似重复'}
            </button>
          </div>
          {duplicates.length > 0 && (
            <ul className="admin-sources">
              {duplicates.map(group => {
                const [primary, ...rest] = group.sources
                return (
                  <li key={group.key}>
                    <div className="admin-source-main">
                      <strong>疑似重复（{group.reason}）</strong>
                      <span className="admin-muted-inline">{group.sources.map(item => `${item.name}[${item.id}]`).join(' · ')}</span>
                    </div>
                    {rest.length > 0 && (
                      <div className="admin-source-actions">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setConfirm({
                              title: '合并重复源站',
                              description: `把 ${rest.map(item => item.name).join('、')} 合并进 ${primary.name}？旧条目会禁用并保留可回滚。`,
                              confirmLabel: '合并',
                              onConfirm: () => run(() => adminApi.mergeSources(primary.id, rest.map(item => item.id)), '已合并重复源站'),
                            })
                          }}
                        >
                          以 {primary.name} 为主合并
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}

          <div className="admin-subhead">
            <h3>测速历史</h3>
            <span>只记手动测速（单测 + 全部测速），不写搜索链路，最多留 500 条</span>
          </div>
          <table className="admin-table">
            <thead>
              <tr><th>源站</th><th>次数</th><th>成功率</th><th>平均耗时</th><th>最近</th></tr>
            </thead>
            <tbody>
              {probeLog.stats.map(row => {
                const source = data?.sources.find(item => item.id === row.source_id)
                const rate = row.runs ? Math.round((row.ok_runs / row.runs) * 100) : 0
                return (
                  <tr key={row.source_id}>
                    <td>{source?.name ?? row.source_id}</td>
                    <td>{row.runs}</td>
                    <td className={rate >= 90 ? 'admin-ok' : rate >= 60 ? 'admin-warn' : 'admin-bad'}>{rate}%</td>
                    <td>{row.avg_ms}ms</td>
                    <td>{new Date(row.last_at).toLocaleString()} {row.last_ok ? '' : `· ${row.last_error ?? '失败'}`}</td>
                  </tr>
                )
              })}
              {probeLog.stats.length === 0 && <tr><td colSpan={5} className="admin-empty">还没有测速记录，点一次「全部测速并整理」就会留下第一行。</td></tr>}
            </tbody>
          </table>
        </section>
      )}

      {tab === 'lines' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>线路质量</h2>
            <span>服务端播放遥测 + 本机实测账本 · 只记线路与耗时，不记片名和 URL</span>
          </div>

          <div className="admin-subhead">
            <h3>服务端播放遥测（近 7 天）</h3>
            <span>
              {playbackLoading
                ? '刷新中…'
                : playback?.unavailable
                  ? `不可用：${playback.unavailable}`
                  : `共 ${playback?.total ?? 0} 条事件 · 两台设备上报后汇总`}
            </span>
          </div>
          <div className="admin-probe-bar">
            <button type="button" className="admin-probe-all" onClick={() => void loadPlayback()} disabled={playbackLoading}>
              {playbackLoading ? '刷新中…' : '刷新遥测'}
            </button>
            <span className="admin-probe-hint">
              起播成功率 = 出首帧次数 / 起播尝试；P50 / P90 是成功首帧耗时；路径列是「直连次数 / 代理次数」；卡顿只统计 &gt;1.2 秒的播放中缓冲。D1 保留 30 天。
            </span>
          </div>
          <table className="admin-table">
            <thead>
              <tr><th>线路</th><th>起播成功率</th><th>首帧 P50 / P90</th><th>直连 / 代理</th><th>卡顿</th><th>播中异常</th><th>最近失败</th></tr>
            </thead>
            <tbody>
              {(playback?.lines ?? []).map(row => {
                const source = data?.sources.find(item => item.id === row.sourceId)
                const prefix = row.sourceId ? `${row.sourceId}:` : ''
                const rest = prefix && row.lineId.startsWith(prefix) ? row.lineId.slice(prefix.length) : row.lineId
                const rate = row.startupRate
                return (
                  <tr key={row.lineId}>
                    <td title={row.lineId}>
                      {(source?.name ?? row.sourceId) || row.lineId}
                      {rest && rest !== row.lineId ? ` · ${rest}` : ''}
                    </td>
                    <td className={rate == null ? '' : rate >= 90 ? 'admin-ok' : rate >= 60 ? 'admin-warn' : 'admin-bad'}>
                      {rate == null ? '—' : `${Math.round(rate)}%`}
                      {row.runs > 0 && <span className="admin-muted-inline"> ({row.okRuns}/{row.runs})</span>}
                    </td>
                    <td>{row.p50Ms != null ? `${row.p50Ms} / ${row.p90Ms ?? '-'} ms` : '—'}</td>
                    <td>{row.directRuns} / {row.proxyRuns}</td>
                    <td className={row.rebuffers > 0 ? 'admin-warn' : ''}>
                      {row.rebuffers > 0 ? `${row.rebuffers} 次 · ${(row.rebufferMs / 1000).toFixed(1)}s` : '0'}
                    </td>
                    <td className={row.fatalCount > 0 ? 'admin-warn' : ''}>{row.fatalCount}</td>
                    <td className="admin-ellipsis" title={row.lastFailReason ?? ''}>
                      {row.lastFailAt ? `${new Date(row.lastFailAt).toLocaleString()} · ${row.lastFailReason ?? '失败'}` : '—'}
                    </td>
                  </tr>
                )
              })}
              {(playback?.lines ?? []).length === 0 && (
                <tr>
                  <td colSpan={7} className="admin-empty">
                    {playback?.unavailable
                      ? `遥测暂不可用：${playback.unavailable}`
                      : '还没有服务端播放记录。两端用新版本完整播一次，就会留下首帧与卡顿数据。'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>

          <div className="admin-subhead">
            <h3>三点抽检记录</h3>
            <span>片头 / 中段 / 片尾都 clean 才算「已验证·画面干净」；任一点 dirty 整线降为脏线</span>
          </div>
          <form className="admin-add" onSubmit={submitLineCheck}>
            <input value={checkForm.titleName} onChange={event => setCheckForm(prev => ({ ...prev, titleName: event.target.value }))} placeholder="片名（如 蜡笔小新第二季）" maxLength={120} />
            <input value={checkForm.lineId} onChange={event => setCheckForm(prev => ({ ...prev, lineId: event.target.value }))} placeholder="lineId（源站id:0:线路）" maxLength={240} />
            <input value={checkForm.sourceName} onChange={event => setCheckForm(prev => ({ ...prev, sourceName: event.target.value }))} placeholder="源站名（可选）" maxLength={80} />
            <select value={checkForm.checkpoint} onChange={event => setCheckForm(prev => ({ ...prev, checkpoint: event.target.value as 'start' | 'mid' | 'end' }))}>
              <option value="start">片头 0-2 分钟</option>
              <option value="mid">中段</option>
              <option value="end">片尾</option>
            </select>
            <select value={checkForm.result} onChange={event => setCheckForm(prev => ({ ...prev, result: event.target.value as 'clean' | 'dirty' }))}>
              <option value="clean">无推广/水印</option>
              <option value="dirty">有推广/水印</option>
            </select>
            <input value={checkForm.note} onChange={event => setCheckForm(prev => ({ ...prev, note: event.target.value }))} placeholder="备注（可选）" maxLength={300} />
            <button type="submit" disabled={checkBusy || !checkForm.lineId.trim()}>{checkBusy ? '记录中…' : '记录抽检'}</button>
          </form>
          <table className="admin-table">
            <thead><tr><th>片名</th><th>线路</th><th>源站</th><th>位置</th><th>结果</th><th>备注</th><th>时间</th></tr></thead>
            <tbody>
              {lineChecks.map(row => (
                <tr key={row.id}>
                  <td>{row.title_name || row.title_id || '—'}</td>
                  <td title={row.line_id}>{row.line_id}</td>
                  <td>{row.source_name || row.source_id || '—'}</td>
                  <td>{row.checkpoint === 'start' ? '片头' : row.checkpoint === 'mid' ? '中段' : '片尾'}</td>
                  <td className={row.result === 'clean' ? 'admin-ok' : 'admin-bad'}>{row.result === 'clean' ? '无推广' : '有推广'}</td>
                  <td>{row.note || '—'}</td>
                  <td>{new Date(row.checked_at).toLocaleString()}</td>
                </tr>
              ))}
              {lineChecks.length === 0 && <tr><td colSpan={7} className="admin-empty">还没有抽检记录。前台「已验证·画面干净」只会在三点抽检都 clean 后出现。</td></tr>}
            </tbody>
          </table>

          <div className="admin-subhead">
            <h3>本机线路账本</h3>
            <span>这台设备的实测记录 · 通了排前面，锁住的不进自动候选（30 分钟自愈）</span>
          </div>
          <div className="admin-probe-bar">
            <button type="button" className="admin-probe-all" onClick={() => setLedger(lineLedger())}>刷新本机</button>
            <span className="admin-probe-hint">
              本机账本存在 localStorage：同时记录测速路径、最近失败原因、真实首帧与卡顿次数；每台设备的结果不混用，服务端遥测只做汇总。
            </span>
          </div>
          <table className="admin-table">
            <thead>
              <tr><th>线路 id</th><th>本机实测</th><th>失败</th><th>慢</th><th>锁定</th><th /></tr>
            </thead>
            <tbody>
              {ledger.map(row => (
                <tr key={row.id}>
                  <td title={row.id}>{row.id}</td>
                  <td className={row.health?.ok ? 'admin-ok' : ''} title={row.health?.lastStallMs ? `最近卡顿 ${(row.health.lastStallMs / 1000).toFixed(1)}s · 共 ${row.health.stalls ?? 0} 次` : ''}>
                    {row.health?.ok
                      ? `${row.health.ms ?? '-'}ms · ${row.health.ok} 次${row.health.path === 'proxy' ? ' · 代理' : ''}${row.health.stalls ? ` · 卡 ${row.health.stalls}` : ''}`
                      : '未测过'}
                  </td>
                  <td className={row.health && row.health.fail > 0 ? 'admin-warn' : ''} title={row.health?.lastReason ?? ''}>
                    {row.health?.fail ?? 0}
                  </td>
                  <td>{row.health?.slow ?? 0}</td>
                  <td className={row.lock ? 'admin-bad' : ''}>
                    {row.lock ? `${row.lock.reason} · 剩 ${Math.ceil(row.lock.leftMs / 60000)} 分` : '—'}
                  </td>
                  <td>
                    {row.lock ? (
                      <button
                        type="button"
                        className="admin-ghost"
                        onClick={() => {
                          unlockLine(row.id)
                          setLedger(lineLedger())
                        }}
                      >
                        解锁
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
              {ledger.length === 0 && (
                <tr><td colSpan={6} className="admin-empty">这台设备还没有线路记录。进一次详情页（会自动全量测速）就会留下账本。</td></tr>
              )}
            </tbody>
          </table>
        </section>
      )}

      {tab === 'rooms' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>活跃房间</h2>
            <span>最近 10 分钟有更新 · 人数来自实时通道 · {roomsLoading ? '刷新中…' : roomsAt ? `上次刷新 ${new Date(roomsAt).toLocaleTimeString()}` : '未刷新'}</span>
          </div>
          <div className="admin-probe-bar">
            <button type="button" className="admin-probe-all" onClick={() => void loadRooms()} disabled={roomsLoading}>刷新</button>
            <span className="admin-probe-hint">人数显示「—」= 实时通道没答上来，不代表房间空着 · 关房会立刻清空房间状态，两端当场断开</span>
          </div>
          <table className="admin-table">
            <thead>
              <tr><th>房码</th><th>人数</th><th>在放</th><th>状态</th><th>最后心跳</th><th /></tr>
            </thead>
            <tbody>
              {rooms.map(room => (
                <tr key={room.code}>
                  <td><code>{room.code}</code></td>
                  <td>{room.peers ?? '—'}</td>
                  <td className="admin-ellipsis" title={room.title ?? ''}>{room.title ?? '未选片'}</td>
                  <td>
                    {room.paused === null ? '—' : room.paused ? '暂停' : '播放中'}
                    {room.time !== null ? ` · ${fmtClock(room.time)}` : ''}
                  </td>
                  <td>{room.ageSec}s 前</td>
                  <td><button type="button" className="admin-danger" disabled={busy} onClick={() => closeRoom(room.code)}>关房</button></td>
                </tr>
              ))}
              {rooms.length === 0 && <tr><td colSpan={6} className="admin-empty">当前没有活跃房间。</td></tr>}
            </tbody>
          </table>
        </section>
      )}

      {tab === 'release' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>版本与发布</h2>
            <span>三处必须一致：version.json / 前端包 / 构建指纹 · 产物一变 SW 代际就得换</span>
          </div>
          <div className="admin-probe-bar">
            <button type="button" className="admin-probe-all" onClick={() => void loadRelease()} disabled={busy}>重新核对</button>
            <span className="admin-probe-hint">{release ? `核对于 ${new Date(release.checkedAt).toLocaleTimeString()}` : '读取中…'}</span>
          </div>
          <div className="admin-kv">
            <div><span>线上 version.json</span><b>{release?.json?.version ?? '读取失败'}</b></div>
            <div><span>当前页面版本</span><b>{APP_VERSION}</b></div>
            <div><span>构建版本</span><b>{release?.build?.version ?? '无 build.json'}</b></div>
            <div><span>构建提交</span><b><code>{release?.build?.commit ? release.build.commit.slice(0, 7) : '—'}</code></b></div>
            <div><span>构建时间</span><b>{release?.build?.builtAt ? new Date(release.build.builtAt).toLocaleString() : '—'}</b></div>
            <div><span>线上 SW 代际</span><b><code>{release?.sw ?? '—'}</code></b></div>
            <div><span>本机已缓存代际</span><b><code>{release?.cached.length ? release.cached.join(' / ') : '—'}</code></b></div>
          </div>
          <div className="admin-lights">
            <Light ok={Boolean(release?.json?.version && release.json.version === APP_VERSION)} label="页面与线上一致" />
            <Light ok={Boolean(release?.build?.version && release.build.version === release.json?.version)} label="构建与线上一致" />
            <Light ok={Boolean(release?.sw && release.cached.length > 0 && release.cached.every(item => item === release.sw))} label="本机 SW 已换代" />
          </div>
          <p className="admin-muted">部署历史在 Cloudflare 控制台；后台没有 CF API token，只看版本，不拉部署列表。</p>
        </section>
      )}

      {tab === 'release' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>生产体检</h2>
            <span>{audit.at ? `报告写入 ${new Date(audit.at).toLocaleString()}` : '还没有导入过完整报告'}</span>
          </div>
          <div className="admin-probe-bar">
            <button type="button" className="admin-probe-all" onClick={() => void runQuick()} disabled={quickBusy}>
              {quickBusy ? '快检中…' : '浏览器快检'}
            </button>
            <span className="admin-probe-hint">快检只验首页 / 健康 / 热门片库；完整体检在云主机跑 <code>node scripts/audit/prod-audit.mjs</code>，跑完用 <code>push-report.mjs</code> 回传或把 latest.json 拖进来</span>
            <label className="admin-import">
              导入报告
              <input type="file" accept="application/json,.json" onChange={event => void importAudit(event)} />
            </label>
          </div>

          {quick.length > 0 && (
            <table className="admin-table">
              <thead><tr><th>项目</th><th>结果</th><th>耗时</th><th>说明</th></tr></thead>
              <tbody>
                {quick.map(row => (
                  <tr key={row.name}>
                    <td>{row.name}</td>
                    <td className={row.ok ? 'admin-ok' : 'admin-bad'}>{row.ok ? 'PASS' : 'FAIL'}</td>
                    <td>{row.ms}ms</td>
                    <td>{row.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {audit.report ? (
            <>
              <div className="admin-stats">
                <div className="admin-stat">
                  <strong className={auditFailCount(audit.report) > 0 ? 'admin-bad' : 'admin-ok'}>
                    {audit.report.passed ?? 0}/{audit.report.total ?? 0}
                  </strong>
                  <span>通过</span>
                </div>
                <div className="admin-stat"><strong>{audit.report.commit ?? '—'}</strong><span>提交</span></div>
                <div className="admin-stat">
                  <strong>{audit.report.at ? new Date(audit.report.at).toLocaleTimeString() : '—'}</strong>
                  <span>跑测时间</span>
                </div>
              </div>
              <ul className="admin-sources">
                {(audit.report.results ?? []).map((row, index) => (
                  <li key={`${row.name ?? 'row'}-${index}`} className={row.ok ? '' : 'disabled'}>
                    <div className="admin-source-main">
                      <div className="admin-source-title">
                        <strong className={row.ok ? 'admin-ok' : 'admin-bad'}>{row.ok ? 'PASS' : 'FAIL'}</strong>
                        <span>{row.name}</span>
                      </div>
                      <div className="admin-source-meta"><span>{row.detail}</span></div>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="admin-empty">暂无完整报告。云主机跑完体检后，用 <code>push-report.mjs</code> 回传，或把 latest.json 拖进来。</p>
          )}
        </section>
      )}

      {tab === 'security' && (
        <>
          <section className="admin-panel admin-security-hero">
            <div className="admin-security-head">
              <div>
                <span className="admin-kicker">SECURITY · OWNER</span>
                <h2>访问与防护</h2>
                <p>页面入口先过黑名单；访客只记导航页，不记 HLS、海报和静态资源。自动封禁只做短期止损，不按地区封人——两人都可能是动态 IP。</p>
              </div>
              <div className="admin-security-ip">
                <span>当前后台 IP · 地区</span>
                <strong>{me?.ip || meIp || '读取中…'}</strong>
                <em>{me ? fmtGeo(me) || '地区待识别（边缘未返回省市）' : '正在读取地区…'}</em>
                <em className="admin-security-note">这个 IP 禁止封禁；后台接口始终放行</em>
              </div>
            </div>
            <div className="admin-stats">
              <div className="admin-stat"><strong>{visits24h}</strong><span>24h 访客 IP</span></div>
              <div className="admin-stat"><strong>{insights?.traffic.totalHits ?? '—'}</strong><span>7 日页面访问</span></div>
              <div className="admin-stat"><strong>{blocked.length}</strong><span>生效黑名单</span></div>
              <div className="admin-stat"><strong>{insights?.security.events24h ?? '—'}</strong><span>24h 防护事件</span></div>
            </div>
          </section>

          <div className="admin-overview-grid">
            <section className="admin-panel">
              <div className="admin-panel-head">
                <h2>访问地区分布</h2>
                <span>近 7 天 · 基于 Cloudflare 边缘 IP 库</span>
              </div>
              <GeoBars geo={insights?.geo ?? []} limit={6} />
            </section>
            <section className="admin-panel">
              <div className="admin-panel-head">
                <h2>最近安全事件</h2>
                <span>{insights?.security.events24h ?? 0} 条 / 24h · 最多保留 500 条</span>
              </div>
              <SecurityEventList events={insights?.security.recent ?? []} limit={7} />
            </section>
          </div>
        </>
      )}

      {tab === 'security' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>最近访客</h2>
            <span>一个 IP 一行 · 显示国家 / 省 / 市 · 最多 300 条 · 清空只删记录，不动黑名单</span>
          </div>
          <div className="admin-visit-tools">
            <input
              value={visitQuery}
              onChange={event => setVisitQuery(event.target.value)}
              placeholder="筛 IP / 地区 / 路径 / UA"
              aria-label="筛选访客"
            />
            <div className="admin-visit-filters" aria-label="访客类型筛选">
              {([
                ['all', `全部 ${visits.length}`],
                ['today', `今日 ${todayVisitsCount}`],
                ['bot', `自动访问 ${automatedCount}`],
                ['blocked', `已封禁 ${visits.filter(row => blockedIps.has(row.ip)).length}`],
              ] as const).map(([id, text]) => (
                <button key={id} type="button" className={visitMode === id ? 'active' : ''} onClick={() => setVisitMode(id)}>
                  {text}
                </button>
              ))}
            </div>
            <button type="button" className="admin-probe-all" onClick={() => void loadSecurity()} disabled={visitsLoading}>
              {visitsLoading ? '读取中…' : '刷新'}
            </button>
            <button type="button" className="admin-ghost" onClick={clearVisitLog} disabled={busy || visits.length === 0}>
              清空记录
            </button>
            <span>{filteredVisits.length}/{visits.length} 个 IP</span>
          </div>
          <ul className="admin-sources">
            {filteredVisits.map(row => {
              const self = Boolean(meIp && row.ip === meIp)
              const already = blockedIps.has(row.ip)
              const kind = uaKind(row.ua)
              const geoText = fmtGeo(row)
              return (
                <li key={row.ip} className={`admin-visit-item${already ? ' disabled' : ''}`}>
                  <div className="admin-source-main">
                    <div className="admin-source-title">
                      <strong>{row.ip}</strong>
                      <span className="admin-geo-badge">{geoText || '地区未记录'}</span>
                      {kind === 'bot' && <em className="admin-badge is-bot">自动访问</em>}
                      {self && <em className="admin-badge is-self">当前 IP</em>}
                      {already && <em className="admin-badge is-blocked">已封禁</em>}
                      <span className="admin-muted">{row.hits} 次 · {row.last_path}</span>
                    </div>
                    <div className="admin-source-meta">
                      <span>最近 {fmtWhen(row.last_at)} · 首次 {fmtWhen(row.first_at)}</span>
                      {row.ua && <span className="admin-ua" title={row.ua}>{row.ua.slice(0, 96)}</span>}
                    </div>
                  </div>
                  <div className="admin-source-actions">
                    <button
                      type="button"
                      className="admin-danger"
                      disabled={busy || self || already}
                      title={self ? '这是你当前后台 IP，不能封' : already ? '已经在黑名单里' : `封禁 ${row.ip} 24 小时`}
                      onClick={() => run(async () => {
                        await adminApi.addBlocked({ ip: row.ip, reason: '访客记录手动封禁 · 24h', ttlMinutes: 1440 })
                        await loadSecurity()
                      }, `已封禁 ${row.ip}（24 小时）`)}
                    >
                      {self ? '当前 IP' : already ? '已封禁' : '封 24h'}
                    </button>
                  </div>
                </li>
              )
            })}
            {filteredVisits.length === 0 && (
              <li className="admin-empty">
                {visits.length === 0 ? '还没有访客记录。记录从本版上线后开始。' : '没有匹配的访客，换个关键词或筛选。'}
              </li>
            )}
          </ul>
        </section>
      )}

      {tab === 'security' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>安全与限制</h2>
            <span>维护只停新内容分发，正在播的房间不断线</span>
          </div>

          <div className="admin-row">
            <div>
              <strong>维护模式</strong>
              <p>开启后搜索 / 目录 / 代理返回维护公告；房间、健康检查、后台不受影响。</p>
            </div>
            <button
              type="button"
              className={`admin-switch ${maintenanceOn ? 'on' : ''}`}
              disabled={busy}
              onClick={() => setConfig('maintenance', maintenanceOn ? '0' : '1', maintenanceOn ? '已关闭维护' : '已开启维护')}
            >
              {maintenanceOn ? '维护中' : '正常'}
            </button>
          </div>

          <div className="admin-row column">
            <strong>维护公告文案</strong>
            <div className="admin-inline">
              <input value={message} onChange={event => setMessage(event.target.value)} maxLength={200} />
              <button type="button" disabled={busy} onClick={() => setConfig('maintenance_message', message, '已保存文案')}>保存</button>
            </div>
          </div>

          <div className="admin-row">
            <div>
              <strong>HLS 代理</strong>
              <p>紧急关闭后播放器回退直连；http 流将不可播，仅用于代理被滥用时止损。</p>
            </div>
            <button
              type="button"
              className={`admin-switch ${proxyOn ? 'on' : ''}`}
              disabled={busy}
              onClick={() => setConfig('hls_proxy_enabled', proxyOn ? '0' : '1', proxyOn ? '已关闭代理' : '已开启代理')}
            >
              {proxyOn ? '开启' : '关闭'}
            </button>
          </div>

          <div className="admin-row column">
            <strong>搜索词长度上限</strong>
            <div className="admin-inline">
              <input type="number" min={1} max={200} value={maxLen} onChange={event => setMaxLen(event.target.value)} />
              <button type="button" disabled={busy} onClick={() => setConfig('cms_max_query_len', maxLen, '已保存上限')}>保存</button>
            </div>
          </div>

          <div className="admin-row column">
            <strong>干净度改由片源页结构化维护</strong>
            <p>旧黑名单/白名单文本框已下线；每条源站在「片源」页单独设置 已验证干净 / 未抽检 / 已知脏源 / 已屏蔽（改干净度必须写备注并记审计）。</p>
          </div>
        </section>
      )}

      {tab === 'security' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>访问控制</h2>
            <span>按 IP 限流防滥用 · 黑名单手动止损 · 不做硬白名单（动态 IP 会锁死自己）</span>
          </div>

          <div className="admin-row">
            <div>
              <strong>按 IP 限流</strong>
              <p>搜索 / 目录、HLS 代理、房间写入分类限速，超限 429；D1 异常自动放行，不拖垮主站。</p>
            </div>
            <button
              type="button"
              className={`admin-switch ${config.rate_limit_enabled === '1' ? 'on' : ''}`}
              disabled={busy}
              onClick={() => setConfig('rate_limit_enabled', config.rate_limit_enabled === '1' ? '0' : '1', config.rate_limit_enabled === '1' ? '已关闭限流' : '已开启限流')}
            >
              {config.rate_limit_enabled === '1' ? '限流中' : '已关闭'}
            </button>
          </div>

          <div className="admin-row column">
            <strong>每分钟额度（按 IP）</strong>
            <div className="admin-rl-grid">
              <label>搜索 / 目录<input type="number" min={1} max={100000} value={rlContent} onChange={event => setRlContent(event.target.value)} /></label>
              <label>HLS 代理<input type="number" min={1} max={100000} value={rlHls} onChange={event => setRlHls(event.target.value)} /></label>
              <label>房间写入<input type="number" min={1} max={100000} value={rlRoom} onChange={event => setRlRoom(event.target.value)} /></label>
            </div>
            <div className="admin-inline">
              <button type="button" disabled={busy} onClick={saveLimits}>保存额度</button>
            </div>
          </div>

          <div className="admin-row">
            <div>
              <strong>自动临时封禁</strong>
              <p>同一 IP 在 10 分钟内 {autoThreshold || '3'} 次触发限流，自动临时封禁 {autoMinutes || '10'} 分钟；到期自动解封，不做永久或按地区封禁。</p>
            </div>
            <button
              type="button"
              className={`admin-switch ${config.auto_block_enabled === '1' ? 'on' : ''}`}
              disabled={busy}
              onClick={() => setConfig('auto_block_enabled', config.auto_block_enabled === '1' ? '0' : '1', config.auto_block_enabled === '1' ? '已关闭自动封禁' : '已开启自动封禁')}
            >
              {config.auto_block_enabled === '1' ? '防护中' : '已关闭'}
            </button>
          </div>

          <div className="admin-row column">
            <strong>自动防护参数</strong>
            <div className="admin-rl-grid admin-rl-grid-2">
              <label>10 分钟内触发次数阈值<input type="number" min={1} max={20} value={autoThreshold} onChange={event => setAutoThreshold(event.target.value)} /></label>
              <label>临时封禁时长（分钟）<input type="number" min={1} max={1440} value={autoMinutes} onChange={event => setAutoMinutes(event.target.value)} /></label>
            </div>
            <div className="admin-inline admin-inline-wrap">
              <button type="button" disabled={busy} onClick={saveAutoBlock}>保存自动防护</button>
              <span className="admin-muted">后台令牌错误 5 次 / 15 分钟会锁定令牌尝试；有效令牌不受影响。</span>
            </div>
          </div>

          <div className="admin-row column">
            <strong>IP 黑名单</strong>
            <p className="admin-muted">
              {meIp ? <>当前后台 IP <code>{meIp}</code>，这个地址不允许封禁。</> : '正在读取当前后台 IP…'}
            </p>
            <div className="admin-block-presets" aria-label="封禁时长快捷选择">
              {[
                ['60', '1 小时'],
                ['1440', '24 小时'],
                ['10080', '7 天'],
                ['0', '永久'],
              ].map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={blockForm.ttl === value ? 'active' : ''}
                  onClick={() => setBlockForm(prev => ({ ...prev, ttl: value }))}
                >
                  {label}
                </button>
              ))}
            </div>
            <form className="admin-block-form" onSubmit={addBlock}>
              <input value={blockForm.ip} onChange={event => setBlockForm(prev => ({ ...prev, ip: event.target.value }))} placeholder="IP，如 1.2.3.4" maxLength={45} />
              <input value={blockForm.reason} onChange={event => setBlockForm(prev => ({ ...prev, reason: event.target.value }))} placeholder="原因（可选）" maxLength={120} />
              <label className="admin-ttl-field">
                <input type="number" min={0} value={blockForm.ttl} onChange={event => setBlockForm(prev => ({ ...prev, ttl: event.target.value }))} aria-label="封禁时长，分钟，0 为永久" />
                <span>分钟</span>
              </label>
              <button type="submit" disabled={busy || (Boolean(meIp) && blockForm.ip.trim() === meIp)}>封禁</button>
            </form>
            <ul className="admin-sources">
              {blocked.map(row => {
                const remaining = row.expires_at > 0 ? Math.max(0, Math.ceil((row.expires_at - Date.now()) / 60_000)) : 0
                return (
                  <li key={row.ip}>
                    <div className="admin-source-main">
                      <div className="admin-source-title">
                        <strong>{row.ip}</strong>
                        {meIp && row.ip === meIp && <em className="admin-badge is-self">当前 IP</em>}
                        <code>{row.reason || '无备注'}</code>
                      </div>
                      <div className="admin-source-meta">
                        <span>
                          {row.expires_at === 0
                            ? '永久封禁'
                            : `剩余 ${remaining >= 1440 ? `${Math.ceil(remaining / 1440)} 天` : `${remaining} 分钟`} · ${new Date(row.expires_at).toLocaleString()} 到期`}
                        </span>
                      </div>
                    </div>
                    <div className="admin-source-actions">
                      <button type="button" className="admin-danger" disabled={busy} onClick={() => removeBlock(row.ip)}>解封</button>
                    </div>
                  </li>
                )
              })}
              {blocked.length === 0 && <li className="admin-empty">黑名单为空。默认封 24 小时，永久封禁需要手动选「永久」。</li>}
            </ul>
          </div>
        </section>
      )}

      {tab === 'overview' && (
        <>
          <section className="admin-panel admin-hero-panel">
            <div className="admin-hero-head">
              <div>
                <span className="admin-kicker">CONTROL · LIVE OVERVIEW</span>
                <h2>运行态势</h2>
                <p>把访问、地区、防护、片源和线路压成一眼能看懂的结论；数据来自最近 7 天真实记录。</p>
              </div>
              <div className={`admin-status-pill is-${insights?.status ?? 'ok'}`}>
                <i aria-hidden="true" />
                {insightsLoading && !insights ? '读取中…' : insightStatusText}
              </div>
            </div>
            <div className="admin-kpi-grid">
              <div className="admin-kpi">
                <span>今日访问</span>
                <strong>{insights?.traffic.todayHits ?? '—'}</strong>
                <em>{insights ? deltaText : '等待数据'}</em>
              </div>
              <div className="admin-kpi">
                <span>今日独立 IP</span>
                <strong>{insights?.traffic.todayIps ?? '—'}</strong>
                <em>7 日共 {insights?.traffic.totalIps ?? 0} 个</em>
              </div>
              <div className="admin-kpi">
                <span>活跃房间</span>
                <strong>{data?.activeRooms ?? 0}</strong>
                <em>最近 10 分钟有更新</em>
              </div>
              <div className="admin-kpi">
                <span>24h 防护事件</span>
                <strong>{insights?.security.events24h ?? '—'}</strong>
                <em>{insights?.security.blockedCount ?? blocked.length} 个 IP 限制中</em>
              </div>
            </div>
            {!insights && !insightsLoading && <p className="admin-muted">洞察数据暂时读不到，稍后刷新重试。</p>}
          </section>

          <section className="admin-panel admin-readout-panel">
            <div className="admin-panel-head">
              <h2>只读口径对账</h2>
              <span>后台只读 · 不提供写操作 · 与前台共用词表/默认值/评分池</span>
            </div>
            {readout ? (
              <div className="admin-readout-grid">
                <div>
                  <strong>线路词表（唯一真源）</strong>
                  {readout.vocabulary.map(line => <p key={line} className="admin-muted">{line}</p>)}
                </div>
                <div>
                  <strong>评分池与回填</strong>
                  <p>总条数 {readout.ratingPool.total} · 达标（≥{readout.ratingPool.minRating}）{readout.ratingPool.qualifying} · 过期 {readout.ratingPool.stale} · {readout.ratingPool.staleDays} 天复核</p>
                  <p>最近回填：{readout.ratingPool.lastRefreshAt ? new Date(readout.ratingPool.lastRefreshAt).toLocaleString('zh-CN') : '无记录'}</p>
                  <p>
                    前台三轨（与首页同算）：Hero {homeRails?.hero ?? '—'} · 今晚可看 {homeRails?.tonight ?? '—'} · 高分推荐 {homeRails?.high ?? '—'} · 未收录 {homeRails?.unknown ?? '—'}
                  </p>
                  <p className="admin-muted">
                    原始接口：候选 {homeRails?.candidateCount ?? '—'} · 已核对池 {homeRails?.verifiedPoolCount ?? '—'} · 未收录原始 {homeRails?.rawFallbackCount ?? '—'}
                  </p>
                  <p className="admin-muted">
                    评分池供给口径（不是前台三轨展示数）：今晚可看有分 {readout.supply.tonightRated} · 高分精选 {readout.supply.highRated}（Hero 取 {readout.supply.heroTake}，高分轨剩 {readout.supply.highRailAfterHero}）；{readout.supply.note}
                  </p>
                </div>
                <div>
                  <strong>设置默认值</strong>
                  <p>画质偏好 {readout.preferenceDefaults.preferHighQuality ? '开' : '关'} · 自动换线 {readout.preferenceDefaults.autoFailover ? '开' : '关'} · 同步提示 {readout.preferenceDefaults.syncNotice ? '开' : '关'}</p>
                  <strong>版本门禁</strong>
                  <p>前台版本 {versionGate?.pageVersion || '—'} · /version.json {versionGate?.version || '—'} · /build.json {versionGate?.buildVersion || '—'} · commit {versionGate?.commit?.slice(0, 8) || '—'} · {versionGate?.sw || '—'} {versionGate?.ok ? '一致' : '待核对'}</p>
                  <strong>片目集数</strong>
                  <p>评分池内可核对 {readout.episodeCounts.length} 部（片目库页面新增「集数」列，查不到显示 —，不硬编码）</p>
                </div>
              </div>
            ) : (
              <p className="admin-muted">正在读取只读口径…</p>
            )}
          </section>

          <div className="admin-overview-grid">
            <section className="admin-panel admin-chart-panel">
              <div className="admin-panel-head">
                <h2>7 日访问趋势</h2>
                <span>{insights ? `近 7 天 ${insights.traffic.totalHits} 次 · ${insights.traffic.totalIps} 个独立 IP` : '加载中…'}</span>
              </div>
              <div className="admin-chart" role="img" aria-label="近 7 日页面访问趋势">
                {trafficDays.map(day => {
                  const height = day.hits > 0 ? Math.max(8, Math.round((day.hits / maxTraffic) * 100)) : 2
                  return (
                    <div
                      className={`admin-chart-col${day.hits > 0 ? '' : ' is-empty'}`}
                      key={day.day}
                      title={`${day.day} · ${day.hits} 次访问 · ${day.ips} 个独立 IP`}
                    >
                      <span className="admin-chart-val">{day.hits}</span>
                      <div className="admin-chart-track"><i style={{ height: `${height}%` }} /></div>
                      <span className="admin-chart-day">{day.day.slice(5).replace('-', '/')}</span>
                      <span className="admin-chart-ips">{day.ips} IP</span>
                    </div>
                  )
                })}
                {!insights && <div className="admin-chart-empty">读取趋势中…</div>}
              </div>
              <p className="admin-chart-note">只统计页面导航（GET + HTML），不含 API、海报与 HLS 分片；1.8.3 起按日聚合。</p>
            </section>

            <section className="admin-panel admin-hints-panel">
              <div className="admin-panel-head">
                <h2>智能建议</h2>
                <span>{insights?.hints.length ?? 0} 条 · 按风险排序</span>
              </div>
              <ul className="admin-hint-list">
                {(insights?.hints ?? []).map((hint, index) => (
                  <li key={`${hint.title}-${index}`} className={`admin-hint is-${hint.level}`}>
                    <i aria-hidden="true" />
                    <div>
                      <strong>{hint.title}</strong>
                      <p>{hint.detail}</p>
                    </div>
                    {hint.tab && (
                      <button type="button" className="admin-ghost" onClick={() => setTab(hint.tab as Tab)}>查看</button>
                    )}
                  </li>
                ))}
                {(!insights || insights.hints.length === 0) && <li className="admin-empty">正在汇总健康状态…</li>}
              </ul>
            </section>
          </div>

          <div className="admin-overview-grid">
            <section className="admin-panel">
              <div className="admin-panel-head">
                <h2>访问地区</h2>
                <span>近 7 天 · 动态 IP 只看行为，不按地区封禁</span>
              </div>
              <GeoBars geo={insights?.geo ?? []} limit={7} />
            </section>
            <section className="admin-panel">
              <div className="admin-panel-head">
                <h2>最近安全动态</h2>
                <button type="button" className="admin-link-btn" onClick={() => setTab('security')}>全部记录</button>
              </div>
              <SecurityEventList events={insights?.security.recent ?? []} limit={6} />
            </section>
          </div>

          <section className="admin-panel">
            <div className="admin-panel-head">
              <h2>服务健康</h2>
              <span>运行状态 {maintenanceOn ? '维护中' : '正常'} · 片源 {insights?.sources.enabled ?? data?.enabledSources ?? 0}/{insights?.sources.total ?? data?.sources.length ?? 0} 启用</span>
            </div>
            <div className="admin-lights">
              <Light ok={Boolean(health?.tmdbConfigured)} label="TMDB 目录" />
              <Light ok={Boolean(health?.roomRelayConfigured)} label="房间中转" />
              <Light ok={Boolean(health?.roomSocketConfigured)} label="实时通道" />
              <Light ok={Boolean(health?.cloudLibraryConfigured)} label="云端片库" />
              <Light ok={Boolean(health?.hlsSigned)} label="HLS 签名" />
              <Light ok={Boolean(data?.roomDbConfigured)} label="数据库" />
            </div>
            {!health && <p className="admin-muted">健康检查暂不可达。</p>}
          </section>
        </>
      )}

      {tab === 'diagnostics' && (
        <>
          <section className="admin-panel">
            <div className="admin-panel-head">
              <h2>服务端事件</h2>
              <span>最近 20 条 · 令牌错误 / 限流 / 自动封禁 / 封禁拦截 / 后台操作 · 换设备也能看到</span>
            </div>
            <div className="admin-probe-bar">
              <button type="button" className="admin-probe-all" onClick={() => void loadInsights()} disabled={insightsLoading}>
                {insightsLoading ? '刷新中…' : '刷新事件'}
              </button>
              <span className="admin-probe-hint">这里只列后台与防护事件；访客地区与完整访客记录在「安全」页。</span>
              <button type="button" className="admin-ghost" onClick={() => setTab('security')}>打开安全页</button>
            </div>
            <SecurityEventList events={insights?.security.recent ?? []} limit={20} />
          </section>
          <section className="admin-panel">
            <div className="admin-panel-head">
              <h2>诊断日志</h2>
              <span>本机 IndexedDB 里的排错记录 · 换设备打开看到的是那台机器的日志</span>
            </div>
            <DiagnosticsPanel onOpenSecurity={() => setTab('security')} />
          </section>
        </>
      )}

      {editing && (
        <div className="admin-modal" role="dialog" aria-modal="true">
          <form className="admin-modal-card" onSubmit={saveEdit}>
            <h3>编辑源站 · {editing.id}</h3>
            <label>名称<input value={editing.name} maxLength={40} onChange={event => setEditing(prev => prev && ({ ...prev, name: event.target.value }))} /></label>
            <label>api<input value={editing.api} maxLength={500} onChange={event => setEditing(prev => prev && ({ ...prev, api: event.target.value }))} /></label>
            <label>排序<input type="number" min={0} max={9999} value={editing.sort} onChange={event => setEditing(prev => prev && ({ ...prev, sort: Number(event.target.value) }))} /></label>
            <label>干净度
              <select value={editing.cleanliness ?? 'unknown'} onChange={event => setEditing(prev => prev && ({ ...prev, cleanliness: event.target.value }))}>
                <option value="clean">已验证干净</option>
                <option value="unknown">未抽检</option>
                <option value="dirty">已知脏源</option>
                <option value="blocked">已屏蔽</option>
              </select>
            </label>
            <label>干净度备注（改干净度必填）<input value={editing.cleanliness_note ?? ''} maxLength={200} onChange={event => setEditing(prev => prev && ({ ...prev, cleanliness_note: event.target.value }))} /></label>
            <label><input type="checkbox" checked={editing.is_adult === 1} onChange={event => setEditing(prev => prev && ({ ...prev, is_adult: event.target.checked ? 1 : 0 }))} /> 成人源（默认不进前台）</label>
            <div className="admin-modal-actions">
              <button type="button" className="admin-ghost" onClick={() => setEditing(null)}>取消</button>
              <button type="submit" disabled={busy}>保存</button>
            </div>
          </form>
        </div>
      )}
      <ConfirmDialog request={confirm} onOpenChange={next => { if (!next) setConfirm(null) }} />
    </div>
  )
}