import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react'
import { DiagnosticsPanel } from './DiagnosticsPanel'
import { APP_VERSION } from '../version'
import {
  adminApi,
  clearAdminToken,
  fetchHealth,
  getAdminToken,
  setAdminToken,
  type AdminOverview,
  type AdminRoom,
  type AdminSource,
  type AuditReport,
  type BlockRow,
  type HealthInfo,
  type ProbeLogRow,
  type ProbeStatRow,
  type SourceTestResult,
} from '../lib/admin-client'

type Tab = 'sources' | 'rooms' | 'release' | 'audit' | 'security' | 'access' | 'overview' | 'diagnostics'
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
  { id: 'sources', label: '片源' },
  { id: 'rooms', label: '房间' },
  { id: 'release', label: '发布' },
  { id: 'audit', label: '体检' },
  { id: 'security', label: '安全与限制' },
  { id: 'access', label: '访问控制' },
  { id: 'overview', label: '总览' },
  { id: 'diagnostics', label: '诊断日志' },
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

export function AdminPanel() {
  const [phase, setPhase] = useState<'gate' | 'console'>('gate')
  const [tokenInput, setTokenInput] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<Tab>('sources')
  const [data, setData] = useState<AdminOverview | null>(null)
  const [health, setHealth] = useState<HealthInfo | null>(null)
  const [tests, setTests] = useState<Record<string, TestState>>({})
  const [probing, setProbing] = useState(false)
  const [form, setForm] = useState({ name: '', api: '' })
  const [bulkText, setBulkText] = useState('')
  const [editing, setEditing] = useState<AdminSource | null>(null)
  const [message, setMessage] = useState('')
  const [maxLen, setMaxLen] = useState('40')
  const [blocked, setBlocked] = useState<BlockRow[]>([])
  const [blockForm, setBlockForm] = useState({ ip: '', reason: '', ttl: '60' })
  const [rlContent, setRlContent] = useState('60')
  const [rlHls, setRlHls] = useState('600')
  const [rlRoom, setRlRoom] = useState('120')
  const [rooms, setRooms] = useState<AdminRoom[]>([])
  const [roomsAt, setRoomsAt] = useState(0)
  const [roomsLoading, setRoomsLoading] = useState(false)
  const [probeLog, setProbeLog] = useState<{ rows: ProbeLogRow[]; stats: ProbeStatRow[] }>({ rows: [], stats: [] })
  const [audit, setAudit] = useState<{ report: AuditReport | null; at: number | null }>({ report: null, at: null })
  const [release, setRelease] = useState<ReleaseInfo | null>(null)
  const [quick, setQuick] = useState<Array<{ name: string; ok: boolean; ms: number; note: string }>>([])
  const [quickBusy, setQuickBusy] = useState(false)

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
    await probe('目录接口', '/api/catalog?type=movie', async res => {
      const body = (await res.json()) as { items?: unknown[] }
      return `${Array.isArray(body.items) ? body.items.length : 0} 部`
    })
    setQuickBusy(false)
  }

  const closeRoom = (code: string) => {
    if (!window.confirm(`强制关闭房间 ${code}？两端会立刻断开，房间状态清空。`)) return
    void run(async () => {
      await adminApi.closeRoom(code)
      await loadRooms()
    }, `已关闭 ${code}`)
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
    setMaxLen(overview.config.cms_max_query_len ?? '40')
    setRlContent(overview.config.rl_content_per_min ?? '60')
    setRlHls(overview.config.rl_hls_per_min ?? '600')
    setRlRoom(overview.config.rl_room_per_min ?? '120')
    fetchHealth().then(setHealth).catch(() => setHealth(null))
    adminApi.listBlocked().then(result => setBlocked(result.blocked)).catch(() => setBlocked([]))
  }, [])

  useEffect(() => {
    if (!getAdminToken()) return
    refresh().then(() => setPhase('console')).catch(() => clearAdminToken())
  }, [refresh])

  useEffect(() => {
    if (phase !== 'console') return
    if (tab === 'rooms') void loadRooms()
    if (tab === 'sources') void loadProbes()
    if (tab === 'audit') void loadAudit()
    if (tab === 'release') void loadRelease()
  }, [phase, tab, loadRooms, loadProbes, loadAudit, loadRelease])

  const run = useCallback(
    async (action: () => Promise<unknown>, okNotice?: string) => {
      setBusy(true)
      setError('')
      setNotice('')
      try {
        await action()
        await refresh()
        if (okNotice) setNotice(okNotice)
      } catch (err) {
        setError(err instanceof Error ? err.message : '操作失败')
      } finally {
        setBusy(false)
      }
    },
    [refresh],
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
    void run(() => adminApi.addSource({ name: form.name.trim(), api: form.api.trim() }), '已新增源站').then(() =>
      setForm({ name: '', api: '' }),
    )
  }

  const saveEdit = (event: FormEvent) => {
    event.preventDefault()
    if (!editing) return
    const target = editing
    void run(
      () => adminApi.updateSource(target.id, { name: target.name, api: target.api, sort: target.sort }),
      '已保存',
    ).then(() => setEditing(null))
  }

  const toggle = (source: AdminSource) =>
    void run(() => adminApi.updateSource(source.id, { enabled: source.enabled ? 0 : 1 }), source.enabled ? '已停用' : '已启用')

  const remove = (source: AdminSource) => {
    if (!window.confirm(`删除源站「${source.name}」？停用可恢复，删除不可。`)) return
    void run(() => adminApi.deleteSource(source.id), '已删除')
  }

  const test = async (source: AdminSource) => {
    setTests(prev => ({ ...prev, [source.id]: 'loading' }))
    try {
      const result = await adminApi.testSource({ id: source.id })
      setTests(prev => ({ ...prev, [source.id]: result }))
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
    if (!blockForm.ip.trim()) {
      setError('IP 不能为空')
      return
    }
    const ttl = blockForm.ttl.trim() === '' ? 0 : Number(blockForm.ttl)
    void run(() => adminApi.addBlocked({ ip: blockForm.ip.trim(), reason: blockForm.reason.trim(), ttlMinutes: ttl }), '已封禁').then(() =>
      setBlockForm({ ip: '', reason: '', ttl: '60' }),
    )
  }

  const removeBlock = (ip: string) => {
    if (!window.confirm(`解封 ${ip}？`)) return
    void run(() => adminApi.removeBlocked(ip), '已解封')
  }

  const saveLimits = () =>
    void run(async () => {
      await adminApi.setConfig('rl_content_per_min', rlContent)
      await adminApi.setConfig('rl_hls_per_min', rlHls)
      await adminApi.setConfig('rl_room_per_min', rlRoom)
    }, '已保存额度')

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
            {alive && index === 0 && <em className="admin-priority-tag">优先</em>}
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
              <span className="admin-muted-inline">上次 {source.last_ms}ms{alive ? '' : ` · 连挂 ${source.fail_count ?? 0} 次`}</span>
            )}
            {!result && !source.last_ms && <span className="admin-muted-inline">未测速</span>}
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
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {error && <div className="admin-error banner">{error}</div>}
      {notice && <div className="admin-notice banner">{notice}</div>}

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
              一次探测全部源（含已停用）：超时/不通的自动停用并折到下面「不可用」，能用的按实测耗时从快到慢重排 · 排序靠前的源优先露出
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
                不可用 / 已停用 {(data?.sources ?? []).filter(source => source.enabled !== 1).length} 个（点开可单独重测或启用）
              </summary>
              <ul className="admin-sources">
                {(data?.sources ?? [])
                  .filter(source => source.enabled !== 1)
                  .map((source, index, list) => renderSourceRow(source, index, list.length))}
              </ul>
            </details>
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

      {tab === 'audit' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>生产体检</h2>
            <span>{audit.at ? `报告写入 ${new Date(audit.at).toLocaleString()}` : '还没有导入过完整报告'}</span>
          </div>
          <div className="admin-probe-bar">
            <button type="button" className="admin-probe-all" onClick={() => void runQuick()} disabled={quickBusy}>
              {quickBusy ? '快检中…' : '浏览器快检'}
            </button>
            <span className="admin-probe-hint">快检只验首页 / 健康 / 目录；完整 18 项在云主机跑 <code>node scripts/audit/prod-audit.mjs</code>，跑完把 latest.json 拖进来</span>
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
            <p className="admin-empty">暂无完整报告。云主机跑一次体检，脚本会把 latest.json 回传到 /api/admin/audit。</p>
          )}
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
        </section>
      )}

      {tab === 'access' && (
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

          <div className="admin-row column">
            <strong>IP 黑名单</strong>
            <form className="admin-block-form" onSubmit={addBlock}>
              <input value={blockForm.ip} onChange={event => setBlockForm(prev => ({ ...prev, ip: event.target.value }))} placeholder="IP，如 1.2.3.4" maxLength={45} />
              <input value={blockForm.reason} onChange={event => setBlockForm(prev => ({ ...prev, reason: event.target.value }))} placeholder="原因（可选）" maxLength={120} />
              <input type="number" min={0} value={blockForm.ttl} onChange={event => setBlockForm(prev => ({ ...prev, ttl: event.target.value }))} placeholder="分钟" title="0 = 永久" />
              <button type="submit" disabled={busy}>封禁</button>
            </form>
            <ul className="admin-sources">
              {blocked.map(row => (
                <li key={row.ip}>
                  <div className="admin-source-main">
                    <div className="admin-source-title">
                      <strong>{row.ip}</strong>
                      <code>{row.reason || '无备注'}</code>
                    </div>
                    <div className="admin-source-meta">
                      <span>{row.expires_at === 0 ? '永久封禁' : `到期 ${new Date(row.expires_at).toLocaleString()}`}</span>
                    </div>
                  </div>
                  <div className="admin-source-actions">
                    <button type="button" className="admin-danger" disabled={busy} onClick={() => removeBlock(row.ip)}>解封</button>
                  </div>
                </li>
              ))}
              {blocked.length === 0 && <li className="admin-empty">黑名单为空。分钟数填 0 为永久封禁。</li>}
            </ul>
          </div>
        </section>
      )}

      {tab === 'overview' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>健康总览</h2>
            <span>活跃房间按最近 10 分钟有更新计</span>
          </div>
          <div className="admin-stats">
            <div className="admin-stat"><strong>{data?.activeRooms ?? 0}</strong><span>活跃房间</span></div>
            <div className="admin-stat"><strong>{data?.enabledSources ?? 0}</strong><span>启用源站</span></div>
            <div className="admin-stat"><strong>{maintenanceOn ? '维护中' : '正常'}</strong><span>服务状态</span></div>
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
      )}

      {tab === 'diagnostics' && (
        <section className="admin-panel">
          <div className="admin-panel-head">
            <h2>诊断日志</h2>
            <span>本机 IndexedDB 里的排错记录 · 换设备打开看到的是那台机器的日志</span>
          </div>
          <DiagnosticsPanel />
        </section>
      )}

      {editing && (
        <div className="admin-modal" role="dialog" aria-modal="true">
          <form className="admin-modal-card" onSubmit={saveEdit}>
            <h3>编辑源站 · {editing.id}</h3>
            <label>名称<input value={editing.name} maxLength={40} onChange={event => setEditing(prev => prev && ({ ...prev, name: event.target.value }))} /></label>
            <label>api<input value={editing.api} maxLength={500} onChange={event => setEditing(prev => prev && ({ ...prev, api: event.target.value }))} /></label>
            <label>排序<input type="number" min={0} max={9999} value={editing.sort} onChange={event => setEditing(prev => prev && ({ ...prev, sort: Number(event.target.value) }))} /></label>
            <div className="admin-modal-actions">
              <button type="button" className="admin-ghost" onClick={() => setEditing(null)}>取消</button>
              <button type="submit" disabled={busy}>保存</button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}