import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { DiagnosticsPanel } from './DiagnosticsPanel'
import {
  adminApi,
  clearAdminToken,
  fetchHealth,
  getAdminToken,
  setAdminToken,
  type AdminOverview,
  type AdminSource,
  type BlockRow,
  type HealthInfo,
  type SourceTestResult,
} from '../lib/admin-client'

type Tab = 'sources' | 'security' | 'access' | 'overview' | 'diagnostics'
type TestState = SourceTestResult | 'loading'

/** 测速分级：1.5s 内绿光（可用且快）、3s 内黄（偏慢）、更慢琥珀（仍可用）、失败红灯。 */
function gradeOf(result: TestState | undefined): 'idle' | 'loading' | 'good' | 'warn' | 'slow' | 'bad' {
  if (!result) return 'idle'
  if (result === 'loading') return 'loading'
  if (!result.ok) return 'bad'
  if (result.ms <= 1500) return 'good'
  if (result.ms <= 3000) return 'warn'
  return 'slow'
}

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'sources', label: '片源' },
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
  const [editing, setEditing] = useState<AdminSource | null>(null)
  const [message, setMessage] = useState('')
  const [maxLen, setMaxLen] = useState('40')
  const [blocked, setBlocked] = useState<BlockRow[]>([])
  const [blockForm, setBlockForm] = useState({ ip: '', reason: '', ttl: '60' })
  const [rlContent, setRlContent] = useState('60')
  const [rlHls, setRlHls] = useState('600')
  const [rlRoom, setRlRoom] = useState('120')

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

  /** 一键测速：服务端并发探测全部启用源，一次请求拿回整张表，前端不放大请求量。 */
  const testAll = async () => {
    const active = (data?.sources ?? []).filter(source => source.enabled === 1)
    if (active.length === 0) return
    setBusy(true)
    setError('')
    setNotice('')
    setProbing(true)
    setTests(prev => {
      const next = { ...prev }
      for (const source of active) next[source.id] = 'loading'
      return next
    })
    try {
      const result = await adminApi.testAllSources()
      setTests(prev => {
        const next = { ...prev }
        for (const row of result.rows) next[row.id] = { ok: row.ok, count: row.count, ms: row.ms, error: row.error }
        return next
      })
      const good = result.rows.filter(row => row.ok && row.ms <= 1500).length
      const online = result.rows.filter(row => row.ok).length
      setNotice(`测速完成：${online}/${result.rows.length} 在线，${good} 个绿光（≤1.5s）· ${new Date(result.testedAt).toLocaleTimeString()}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '测速失败')
      setTests(prev => {
        const next = { ...prev }
        for (const source of active) delete next[source.id]
        return next
      })
    } finally {
      setProbing(false)
      setBusy(false)
    }
  }

  /** 排序上移/下移：sort 越小越优先，搜索时会优先露出这些源的片。 */
  const move = (index: number, delta: -1 | 1) => {
    const list = data?.sources ?? []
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
            <button type="button" className="admin-probe-all" onClick={() => void testAll()} disabled={busy || probing}>
              {probing ? '测速中…' : '全部测速'}
            </button>
            <span className="admin-probe-hint">
              排序靠前的源优先露出 · <b className="good">绿</b> 可用 ≤1.5s · <b className="warn">黄</b> 偏慢 · <b className="slow">琥珀</b> 很慢 · <b className="bad">红</b> 不可用
            </span>
          </div>

          <form className="admin-add" onSubmit={addSource}>
            <input value={form.name} onChange={event => setForm(prev => ({ ...prev, name: event.target.value }))} placeholder="名称，如 金鹰资源" maxLength={40} />
            <input value={form.api} onChange={event => setForm(prev => ({ ...prev, api: event.target.value }))} placeholder="api 地址，http(s)://…/provide/vod/" maxLength={500} />
            <button type="submit" disabled={busy}>新增</button>
          </form>

          <ul className="admin-sources">
            {(data?.sources ?? []).map((source, index) => {
              const result = tests[source.id]
              const grade = gradeOf(result)
              const measured = result && result !== 'loading' ? result : null
              return (
                <li key={source.id} className={`${source.enabled ? '' : 'disabled'} grade-${grade}`}>
                  <div className="admin-source-main">
                    <div className="admin-source-title">
                      <SourceLight grade={grade} />
                      <strong>{source.name}</strong>
                      {index === 0 && source.enabled === 1 && <em className="admin-priority-tag">优先</em>}
                      <code>{source.api}</code>
                    </div>
                    <div className="admin-source-meta">
                      <span className="admin-sort-cell">
                        排序 {source.sort}
                        <button
                          type="button"
                          className="admin-move"
                          onClick={() => move(index, -1)}
                          disabled={busy || index === 0}
                          title="上移一位，更优先"
                          aria-label="上移"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="admin-move"
                          onClick={() => move(index, 1)}
                          disabled={busy || index === (data?.sources.length ?? 0) - 1}
                          title="下移一位"
                          aria-label="下移"
                        >
                          ↓
                        </button>
                      </span>
                      {grade === 'loading' && <span className="admin-testing">测试中…</span>}
                      {measured && (
                        <span className={`admin-probe-result ${grade}`}>
                          {measured.ok ? `在线 ${measured.count} 条 · ${measured.ms}ms` : `不可用：${measured.error ?? '未知'} · ${measured.ms}ms`}
                        </span>
                      )}
                      {!result && <span className="admin-muted-inline">未测速</span>}
                    </div>
                  </div>
                  <div className="admin-source-actions">
                    <button type="button" className={`admin-switch ${source.enabled ? 'on' : ''}`} onClick={() => toggle(source)} disabled={busy}>
                      {source.enabled ? '启用中' : '已停用'}
                    </button>
                    <button type="button" onClick={() => void test(source)} disabled={busy || grade === 'loading'}>测试</button>
                    <button type="button" onClick={() => setEditing({ ...source })} disabled={busy}>编辑</button>
                    <button type="button" className="admin-danger" onClick={() => remove(source)} disabled={busy}>删除</button>
                  </div>
                </li>
              )
            })}
            {(data?.sources.length ?? 0) === 0 && <li className="admin-empty">暂无源站，搜索会回退到内置种子。</li>}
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