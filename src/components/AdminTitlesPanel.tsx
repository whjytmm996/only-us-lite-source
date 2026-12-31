import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { adminApi, type AdminTitle, type AdminTitleStats } from '../lib/admin-client'

const MEDIA_LABEL: Record<string, string> = { movie: '电影', series: '剧集', variety: '综艺', anime: '动漫' }
const MATCH_LABEL: Record<string, string> = { matched: '已匹配', unmatched: '未匹配', ambiguous: '待确认', manual: '人工改绑' }
const STATUS_LABEL: Record<string, string> = { active: '正常', hidden: '已隐藏', adult: '成人', blocked: '已屏蔽' }
const RATING_SOURCE_LABEL: Record<string, string> = { tmdb: 'TMDB', douban: '豆瓣', none: '无来源' }
const POSTER_SOURCE_LABEL: Record<string, string> = { tmdb: 'TMDB', source_site: '源站', manual: '人工', none: '无' }

export function AdminTitlesPanel() {
  const [titles, setTitles] = useState<AdminTitle[]>([])
  const [total, setTotal] = useState(0)
  const [stats, setStats] = useState<AdminTitleStats | null>(null)
  const [q, setQ] = useState('')
  const [status, setStatus] = useState('')
  const [mediaType, setMediaType] = useState('')
  const [match, setMatch] = useState('')
  const [flag, setFlag] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<AdminTitle | null>(null)
  const [editGenres, setEditGenres] = useState('')
  const [editReason, setEditReason] = useState('')
  const [episodeCounts, setEpisodeCounts] = useState<Record<string, number>>({})

  const params = useMemo(() => {
    const next: Record<string, string> = { limit: '120' }
    if (q.trim()) next.q = q.trim()
    if (status) next.status = status
    if (mediaType) next.mediaType = mediaType
    if (match) next.match = match
    if (flag) next[flag] = '1'
    return next
  }, [q, status, mediaType, match, flag])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [list, stat] = await Promise.all([adminApi.listTitles(params), adminApi.titleStats()])
      setTitles(list.titles)
      setTotal(list.total)
      setStats(stat)
      // 只读口径：集数取评分池同源记录（CMS canonical episodeCount），查不到不编造。
      const readout = await adminApi.readout().catch(() => null)
      const map: Record<string, number> = {}
      const keyOf = (value: string) => value.replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）[\]【】_/|]+/g, '').toLowerCase()
      for (const row of readout?.episodeCounts ?? []) {
        if (row.episodeCount > 0) map[keyOf(row.title)] = row.episodeCount
      }
      setEpisodeCounts(map)
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取片目库失败')
    } finally {
      setLoading(false)
    }
  }, [params])

  useEffect(() => {
    const timer = window.setTimeout(() => { void load() }, 220)
    return () => window.clearTimeout(timer)
  }, [load])

  const openEdit = (title: AdminTitle) => {
    setEditing(title)
    setEditGenres((title.genres ?? []).join('、'))
    setEditReason('')
  }

  const saveEdit = async (event: FormEvent) => {
    event.preventDefault()
    if (!editing) return
    setBusy(true)
    setError('')
    try {
      await adminApi.updateTitle(editing.id, {
        canonical_title: editing.canonical_title,
        original_title: editing.original_title ?? '',
        year: editing.year,
        media_type: editing.media_type,
        status: editing.status,
        tmdb_match_status: editing.tmdb_match_status,
        tmdb_id: editing.tmdb_id,
        poster_url: editing.poster_url ?? '',
        poster_source: editing.poster_source,
        rating_value: editing.rating_value,
        rating_source: editing.rating_source,
        synopsis: editing.synopsis ?? '',
        genres_standard: editGenres,
        reason: editReason,
      })
      setMessage(`已保存「${editing.canonical_title}」`)
      setEditing(null)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const quickStatus = async (title: AdminTitle, next: string) => {
    setBusy(true)
    setError('')
    try {
      await adminApi.updateTitle(title.id, { status: next, reason: next === 'hidden' ? '后台片目库隐藏' : '后台片目库恢复' })
      setMessage(`「${title.canonical_title}」已${next === 'hidden' ? '隐藏' : '恢复'}`)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="admin-panel admin-titles-panel">
      <div className="admin-panel-head">
        <h2>片目库</h2>
        <span>按「一部片」治理元数据、海报、评分来源与上下架 · 共 {stats?.total ?? total} 部</span>
      </div>

      {stats && (
        <div className="admin-stats">
          <div className="admin-stat"><strong>{stats.total}</strong><span>片目总数</span></div>
          <div className="admin-stat"><strong>{stats.match.matched ?? 0}</strong><span>TMDB 已匹配</span></div>
          <div className="admin-stat"><strong>{stats.match.unmatched ?? 0}</strong><span>未匹配</span></div>
          <div className="admin-stat"><strong>{stats.lowPoster}</strong><span>低清/无海报</span></div>
          <div className="admin-stat"><strong>{stats.noSynopsis}</strong><span>无简介</span></div>
          <div className="admin-stat"><strong>{stats.hidden}</strong><span>已隐藏</span></div>
        </div>
      )}

      <div className="admin-inline admin-title-filters">
        <input value={q} onChange={event => setQ(event.target.value)} placeholder="按片名 / TMDB ID 搜索" aria-label="搜索片目" />
        <select value={status} onChange={event => setStatus(event.target.value)} aria-label="状态筛选">
          <option value="">全部状态</option>
          {Object.entries(STATUS_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <select value={mediaType} onChange={event => setMediaType(event.target.value)} aria-label="类型筛选">
          <option value="">全部类型</option>
          {Object.entries(MEDIA_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <select value={match} onChange={event => setMatch(event.target.value)} aria-label="匹配筛选">
          <option value="">全部匹配状态</option>
          {Object.entries(MATCH_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <select value={flag} onChange={event => setFlag(event.target.value)} aria-label="问题筛选">
          <option value="">全部问题</option>
          <option value="lowPoster">海报低清/缺失</option>
          <option value="noSynopsis">无简介</option>
          <option value="badRating">评分异常</option>
          <option value="hidden">已隐藏</option>
        </select>
      </div>

      {message && <div className="admin-ok admin-titles-msg">{message}</div>}
      {error && <div className="admin-error admin-titles-msg">{error}</div>}

      {loading ? (
        <p className="admin-empty">正在读取片目库…</p>
      ) : titles.length === 0 ? (
        <p className="admin-empty">{stats?.total === 0 ? '片目库为空，暂无片目。' : '没有符合筛选条件的片目。'}</p>
      ) : (
        <table className="admin-table admin-titles-table">
          <thead>
            <tr><th>海报</th><th>片名 / 年份</th><th>类型</th><th>集数</th><th>TMDB</th><th>海报来源</th><th>评分</th><th>线路</th><th>状态</th><th>操作</th></tr>
          </thead>
          <tbody>
            {titles.map(title => (
              <tr key={title.id}>
                <td>{title.poster_url ? <img className="admin-title-poster" src={title.poster_url} alt="" loading="lazy" /> : <span className="admin-title-poster is-empty">无</span>}</td>
                <td><strong>{title.canonical_title}</strong><div className="admin-muted-inline">{title.year ?? '—'} · {title.id}</div></td>
                <td>{MEDIA_LABEL[title.media_type] ?? title.media_type}</td>
                <td>{(() => {
                  const key = title.canonical_title.replace(/[\s\-:：·,，.。!！?？'"“”‘’()（）[\]【】_/|]+/g, '').toLowerCase()
                  const count = episodeCounts[key]
                  return count && count > 0 ? `${count} 集` : '—'
                })()}</td>
                <td>{MATCH_LABEL[title.tmdb_match_status] ?? title.tmdb_match_status}<div className="admin-muted-inline">{title.tmdb_id ?? '—'}</div></td>
                <td>{POSTER_SOURCE_LABEL[title.poster_source] ?? title.poster_source}</td>
                <td>{title.rating_value ? `${title.rating_value.toFixed(1)} · ${RATING_SOURCE_LABEL[title.rating_source] ?? title.rating_source}` : '暂无可靠评分'}</td>
                <td>{title.playable_line_count}<div className="admin-muted-inline">干净 {title.clean_line_count}</div></td>
                <td>{STATUS_LABEL[title.status] ?? title.status}{title.hero_eligible === 1 && <div className="admin-muted-inline">Hero 可上</div>}</td>
                <td>
                  <div className="admin-inline">
                    <button type="button" disabled={busy} onClick={() => openEdit(title)}>编辑</button>
                    <button type="button" disabled={busy} onClick={() => void quickStatus(title, title.status === 'hidden' ? 'active' : 'hidden')}>
                      {title.status === 'hidden' ? '恢复' : '隐藏'}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {editing && (
        <div className="admin-modal" role="dialog" aria-modal="true">
          <form className="admin-modal-card admin-title-edit" onSubmit={saveEdit}>
            <h3>编辑片目 · {editing.id}</h3>
            <label>片名<input value={editing.canonical_title} maxLength={120} onChange={event => setEditing(prev => prev && { ...prev, canonical_title: event.target.value })} /></label>
            <label>原名<input value={editing.original_title ?? ''} maxLength={120} onChange={event => setEditing(prev => prev && { ...prev, original_title: event.target.value })} /></label>
            <label>年份<input type="number" value={editing.year ?? ''} onChange={event => setEditing(prev => prev && { ...prev, year: Number(event.target.value) || null })} /></label>
            <label>类型
              <select value={editing.media_type} onChange={event => setEditing(prev => prev && { ...prev, media_type: event.target.value })}>
                {Object.entries(MEDIA_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <label>状态
              <select value={editing.status} onChange={event => setEditing(prev => prev && { ...prev, status: event.target.value })}>
                {Object.entries(STATUS_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <label>TMDB 匹配
              <select value={editing.tmdb_match_status} onChange={event => setEditing(prev => prev && { ...prev, tmdb_match_status: event.target.value })}>
                {Object.entries(MATCH_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <label>TMDB ID<input type="number" value={editing.tmdb_id ?? ''} onChange={event => setEditing(prev => prev && { ...prev, tmdb_id: Number(event.target.value) || null })} /></label>
            <label>海报 URL<input value={editing.poster_url ?? ''} maxLength={500} onChange={event => setEditing(prev => prev && { ...prev, poster_url: event.target.value })} /></label>
            <label>海报来源
              <select value={editing.poster_source} onChange={event => setEditing(prev => prev && { ...prev, poster_source: event.target.value })}>
                {Object.entries(POSTER_SOURCE_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <label>评分<input type="number" step="0.1" min="0" max="10" value={editing.rating_value ?? ''} onChange={event => setEditing(prev => prev && { ...prev, rating_value: Number(event.target.value) || null })} /></label>
            <label>评分来源
              <select value={editing.rating_source} onChange={event => setEditing(prev => prev && { ...prev, rating_source: event.target.value })}>
                {Object.entries(RATING_SOURCE_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <label>标准类型（顿号/逗号分隔）<input value={editGenres} onChange={event => setEditGenres(event.target.value)} placeholder="剧情、犯罪" /></label>
            <label>简介<textarea value={editing.synopsis ?? ''} rows={3} maxLength={4000} onChange={event => setEditing(prev => prev && { ...prev, synopsis: event.target.value })} /></label>
            <label>修改原因（记审计）<input value={editReason} maxLength={200} onChange={event => setEditReason(event.target.value)} placeholder="例如：换海报 / 改绑 TMDB / 修正类型" /></label>
            <div className="admin-modal-actions">
              <button type="button" className="admin-ghost" onClick={() => setEditing(null)}>取消</button>
              <button type="submit" disabled={busy}>保存</button>
            </div>
          </form>
        </div>
      )}
    </section>
  )
}
