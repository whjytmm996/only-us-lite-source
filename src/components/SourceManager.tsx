import { useState } from 'react'
import type { Film, FilmSource, SourceKind } from '../lib/library'
import { sourcesOf } from '../lib/library'
import { isCmsApi, maskSensitiveUrl, parseHttpUrl } from '../lib/sources'

type Draft = {
  filmId: string
  filmTitle: string
  sourceId: string
  name: string
  url: string
  type: SourceKind
  quality: string
  subtitle: string
}

const EMPTY_DRAFT: Draft = {
  filmId: 'new',
  filmTitle: '',
  sourceId: '',
  name: '',
  url: '',
  type: 'auto',
  quality: '',
  subtitle: '',
}

const TYPE_LABEL: Record<SourceKind, string> = {
  auto: '自动识别',
  mp4: 'MP4',
  hls: 'HLS / M3U8',
}

function makeId(prefix: string): string {
  if (typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function formatTime(at?: number): string {
  if (!at) return '未检测'
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(at)
}

function statusText(source: FilmSource): string {
  if (source.lastCheckStatus === 'ok') return '可用'
  if (source.lastCheckStatus === 'failed') return '失败'
  return '未检测'
}

function statusDetail(source: FilmSource): string {
  if (source.lastCheckStatus === 'failed') {
    const stage = source.lastFailureStage ? `${source.lastFailureStage} · ` : ''
    return `${stage}${source.lastFailureReason ?? '加载失败'}`
  }
  if (!source.lastCheckedAt) return '尚未检测'
  return `最近检测 ${formatTime(source.lastCheckedAt)}`
}

function sourceMeta(source: FilmSource): string {
  return [
    TYPE_LABEL[source.type],
    source.quality,
    source.subtitle,
  ].filter(Boolean).join(' · ')
}

type Props = {
  films: Film[]
  activeFilmId?: string
  activeSourceId?: string
  onSave: (film: Film) => Promise<void>
  onDelete: (film: Film) => Promise<void>
  onPlay: (film: Film, source: FilmSource) => void
  onSwitch: (film: Film, source: FilmSource) => void
  onStatus: (kind: 'notice' | 'error', message: string) => void
}

export function SourceManager({ films, activeFilmId, activeSourceId, onSave, onDelete, onPlay, onSwitch, onStatus }: Props) {
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [editingSource, setEditingSource] = useState(false)
  const [busy, setBusy] = useState(false)

  const selectedFilm = films.find(film => film.id === draft.filmId)

  const resetDraft = () => {
    setDraft(EMPTY_DRAFT)
    setEditingSource(false)
  }

  const editFilmTitle = (film: Film) => {
    const title = window.prompt('影片标题', film.title)
    if (!title || !title.trim() || title.trim() === film.title) return
    void saveFilm({ ...film, title: title.trim(), updatedAt: Date.now() }, '影片标题已更新')
  }

  const editSource = (film: Film, source: FilmSource) => {
    setDraft({
      filmId: film.id,
      filmTitle: film.title,
      sourceId: source.id,
      name: source.name,
      url: source.url,
      type: source.type,
      quality: source.quality ?? '',
      subtitle: source.subtitle ?? '',
    })
    setEditingSource(true)
  }

  const submit = async () => {
    const rawUrl = draft.url.trim()
    const url = parseHttpUrl(rawUrl)
    if (!url) {
      onStatus('error', '片源地址需要是 http:// 或 https:// 开头的直链')
      return
    }
    if (isCmsApi(url)) {
      onStatus('error', '不支持金鹰这类 CMS 采集 / 解析接口，只接受直接媒体地址')
      return
    }

    const normalized = url.toString()
    const title = draft.filmTitle.trim() || selectedFilm?.title || '未命名影片'
    const sourceName = draft.name.trim() || title
    const now = Date.now()
    const filmId = draft.filmId === 'new' ? makeId('film') : draft.filmId

    const existing = films.find(film => film.id === filmId)
    const baseSources = existing ? sourcesOf(existing) : []
    const sourceId = draft.sourceId || makeId('source')
    const source: FilmSource = {
      id: sourceId,
      filmId,
      name: sourceName,
      url: normalized,
      type: draft.type,
      quality: draft.quality || undefined,
      subtitle: draft.subtitle || undefined,
      priority: existing ? (baseSources.find(item => item.id === sourceId)?.priority ?? baseSources.length) : 0,
      favorite: existing ? Boolean(baseSources.find(item => item.id === sourceId)?.favorite) : false,
      createdAt: existing ? (baseSources.find(item => item.id === sourceId)?.createdAt ?? now) : now,
      updatedAt: now,
      lastCheckedAt: existing ? baseSources.find(item => item.id === sourceId)?.lastCheckedAt : undefined,
      lastCheckStatus: existing ? baseSources.find(item => item.id === sourceId)?.lastCheckStatus ?? 'unknown' : 'unknown',
      lastFailureStage: existing ? baseSources.find(item => item.id === sourceId)?.lastFailureStage : undefined,
      lastFailureReason: existing ? baseSources.find(item => item.id === sourceId)?.lastFailureReason : undefined,
    }

    const nextSources = existing
      ? baseSources.map(item => (item.id === sourceId ? source : item)).concat(
          baseSources.some(item => item.id === sourceId) ? [] : [source],
        )
      : [source]

    const nextFilm: Film = {
      ...(existing ?? {
        id: filmId,
        title,
        subtitle: '本机影片',
        license: '我的片源',
        note: '本机保存',
        tone: ['#8b7cff', '#5b8def'] as [string, string],
      }),
      id: filmId,
      title,
      url: source.url,
      sources: nextSources,
      defaultSourceId: existing?.defaultSourceId ?? sourceId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    if (nextFilm.defaultSourceId && !nextSources.some(item => item.id === nextFilm.defaultSourceId)) {
      nextFilm.defaultSourceId = nextSources[0]?.id
    }
    if (nextFilm.defaultSourceId) {
      nextFilm.url = (nextSources.find(item => item.id === nextFilm.defaultSourceId) ?? nextSources[0]).url
    }

    setBusy(true)
    try {
      await onSave(nextFilm)
      onStatus('notice', editingSource ? '片源已更新' : '片源已保存')
      resetDraft()
    } catch (err) {
      onStatus('error', err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const saveFilm = async (film: Film, message: string) => {
    setBusy(true)
    try {
      await onSave(film)
      onStatus('notice', message)
    } catch (err) {
      onStatus('error', err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const toggleFilmFavorite = (film: Film) => {
    void saveFilm({ ...film, favorite: !film.favorite, updatedAt: Date.now() }, film.favorite ? '已取消影片收藏' : '已收藏影片')
  }

  const toggleSourceFavorite = (film: Film, source: FilmSource) => {
    const sources = sourcesOf(film).map(item =>
      item.id === source.id ? { ...item, favorite: !item.favorite, updatedAt: Date.now() } : item,
    )
    void saveFilm({ ...film, sources, updatedAt: Date.now() }, source.favorite ? '已取消片源收藏' : '已收藏片源')
  }

  const makeDefault = (film: Film, source: FilmSource) => {
    const sources = sourcesOf(film)
    void saveFilm({ ...film, defaultSourceId: source.id, url: source.url, sources, updatedAt: Date.now() }, `默认源已切换为「${source.name}」`)
  }

  const moveSource = (film: Film, source: FilmSource, direction: -1 | 1) => {
    const list = sourcesOf(film)
    const index = list.findIndex(item => item.id === source.id)
    const target = index + direction
    if (index < 0 || target < 0 || target >= list.length) return
    const next = [...list]
    ;[next[index], next[target]] = [next[target], next[index]]
    const sources = next.map((item, priority) => ({ ...item, priority }))
    void saveFilm({ ...film, sources, updatedAt: Date.now() }, '片源顺序已更新')
  }

  const removeSource = (film: Film, source: FilmSource) => {
    const sources = sourcesOf(film).filter(item => item.id !== source.id)
    if (!sources.length) {
      if (!window.confirm(`「${film.title}」只剩最后一个片源，删除后会移除整部影片，继续？`)) return
      setBusy(true)
      void onDelete(film)
        .then(() => onStatus('notice', '影片已移除'))
        .catch(err => onStatus('error', err instanceof Error ? err.message : '删除失败'))
        .finally(() => setBusy(false))
      return
    }
    if (!window.confirm(`删除片源「${source.name}」？`)) return
    const defaultSourceId = film.defaultSourceId === source.id ? sources[0].id : film.defaultSourceId
    const nextFilm = {
      ...film,
      sources,
      defaultSourceId,
      url: (sources.find(item => item.id === defaultSourceId) ?? sources[0]).url,
      updatedAt: Date.now(),
    }
    void saveFilm(nextFilm, '片源已移除')
  }

  return (
    <section className="source-manager">
      <div className="source-manager-head">
        <div>
          <span className="kicker">片源中心</span>
          <h3>影片与片源</h3>
        </div>
        <span>本机保存 · 不上传</span>
      </div>

      <div className="source-form">
        <div className="source-form-row">
          <label>
            影片
            <select
              value={draft.filmId}
              onChange={event => {
                const film = films.find(item => item.id === event.target.value)
                setDraft({
                  ...EMPTY_DRAFT,
                  filmId: event.target.value,
                  filmTitle: film?.title ?? '',
                })
                setEditingSource(false)
              }}
            >
              <option value="new">+ 新建影片</option>
              {films.map(film => (
                <option key={film.id} value={film.id}>{film.title}</option>
              ))}
            </select>
          </label>
          <label>
            影片标题
            <input
              value={draft.filmTitle}
              onChange={event => setDraft({ ...draft, filmTitle: event.target.value })}
              placeholder="例如：沙丘"
            />
          </label>
        </div>

        <div className="source-form-row">
          <label>
            片源名称
            <input
              value={draft.name}
              onChange={event => setDraft({ ...draft, name: event.target.value })}
              placeholder="例如：七牛主源"
            />
          </label>
        </div>

        <label className="source-url-label">
          播放地址
          <input
            value={draft.url}
            onChange={event => setDraft({ ...draft, url: event.target.value })}
            placeholder="https://your-cdn.com/movie.mp4 或 .m3u8"
            inputMode="url"
          />
        </label>

        {/* 类型能自动识别，画质和字幕多数时候不用手填；默认收起来，别给表单添堵。 */}
        <details className="source-advanced">
          <summary>更多选项</summary>
          <div className="source-form-row">
            <label>
              类型
              <select value={draft.type} onChange={event => setDraft({ ...draft, type: event.target.value as SourceKind })}>
                <option value="auto">自动识别</option>
                <option value="mp4">MP4</option>
                <option value="hls">HLS / M3U8</option>
              </select>
            </label>
            <label>
              画质
              <select value={draft.quality} onChange={event => setDraft({ ...draft, quality: event.target.value })}>
                <option value="">未标注</option>
                <option value="2160p">2160p / 4K</option>
                <option value="1080p">1080p</option>
                <option value="720p">720p</option>
                <option value="SD">SD</option>
              </select>
            </label>
          </div>
          <div className="source-form-row">
            <label>
              字幕（内嵌）
              <select value={draft.subtitle} onChange={event => setDraft({ ...draft, subtitle: event.target.value })}>
                <option value="">未标注</option>
                <option value="中字">内嵌中字</option>
                <option value="中英">内嵌中英</option>
                <option value="无">无字幕</option>
              </select>
            </label>
          </div>
        </details>

        <div className="source-form-actions">
          <button className="secondary" type="button" onClick={() => void submit()} disabled={busy}>
            {editingSource ? '保存片源修改' : '保存片源'}
          </button>
          {(editingSource || draft.filmId !== 'new') && (
            <button className="ghost" type="button" onClick={resetDraft} disabled={busy}>取消</button>
          )}
        </div>
      </div>

      {films.length === 0 ? (
        <p className="source-empty">还没有本机影片。先在上方新建一部影片，再为它添加多个片源。</p>
      ) : (
        <div className="film-source-list">
          {films.map(film => {
            const sources = sourcesOf(film)
            const activeFilm = activeFilmId === film.id
            return (
              <div className={`film-source-block${activeFilm ? ' is-active' : ''}`} key={film.id}>
                <div className="film-source-head">
                  <div className="film-source-title">
                    <button
                      className={`favorite-btn${film.favorite ? ' is-on' : ''}`}
                      type="button"
                      onClick={() => toggleFilmFavorite(film)}
                      aria-label={film.favorite ? '取消影片收藏' : '收藏影片'}
                    >
                      {film.favorite ? '★' : '☆'}
                    </button>
                    <strong>{film.title}</strong>
                    <span>{sources.length} 个片源</span>
                  </div>
                  <div className="film-source-head-actions">
                    <button className="ghost" type="button" onClick={() => editFilmTitle(film)} disabled={busy}>改标题</button>
                    <button
                      className="ghost-danger"
                      type="button"
                      onClick={() => {
                        if (!window.confirm(`删除整部影片「${film.title}」及其全部片源？`)) return
                        setBusy(true)
                        void onDelete(film)
                          .then(() => onStatus('notice', '影片已移除'))
                          .catch(err => onStatus('error', err instanceof Error ? err.message : '删除失败'))
                          .finally(() => setBusy(false))
                      }}
                      disabled={busy}
                    >
                      删除影片
                    </button>
                  </div>
                </div>

                <div className="source-list">
                  {sources.map(source => {
                    const isActiveSource = activeFilm && activeSourceId === source.id
                    return (
                      <div className={`source-row${isActiveSource ? ' is-active' : ''}`} key={source.id}>
                        <div className="source-row-text">
                          <strong>
                            {source.favorite ? '★ ' : ''}
                            {source.name}
                            {film.defaultSourceId === source.id && <em className="source-default">默认</em>}
                            {isActiveSource && <em className="source-playing">播放中</em>}
                          </strong>
                          <span className="source-url">{maskSensitiveUrl(source.url)}</span>
                          <span className={`source-status status-${source.lastCheckStatus ?? 'unknown'}`}>
                            <i /> {statusText(source)} · {sourceMeta(source)} · {statusDetail(source)}
                          </span>
                        </div>
                        <div className="source-row-actions">
                          <button className="ghost" type="button" onClick={() => moveSource(film, source, -1)} disabled={busy || source.priority === 0} aria-label="上移片源">↑</button>
                          <button className="ghost" type="button" onClick={() => moveSource(film, source, 1)} disabled={busy || source.priority === sources.length - 1} aria-label="下移片源">↓</button>
                          <button className="ghost" type="button" onClick={() => toggleSourceFavorite(film, source)} aria-label={source.favorite ? '取消片源收藏' : '收藏片源'}>
                            {source.favorite ? '★' : '☆'}
                          </button>
                          {film.defaultSourceId !== source.id && (
                            <button className="ghost" type="button" onClick={() => makeDefault(film, source)} disabled={busy}>设为默认</button>
                          )}
                          <button className="secondary source-play" type="button" onClick={() => onPlay(film, source)}>播放</button>
                          <button className="secondary source-switch" type="button" onClick={() => onSwitch(film, source)}>切给双方</button>
                          <button className="ghost" type="button" onClick={() => editSource(film, source)} disabled={busy}>编辑</button>
                          <button className="ghost-danger" type="button" onClick={() => removeSource(film, source)} disabled={busy}>删除</button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <details className="source-advanced source-legal">
        <summary>规则说明</summary>
        <p className="legal-note">
          播放地址原样保存，不删除鉴权参数；界面只对 token / sign / expires 等敏感参数打码。
          只接受你有权播放的直接媒体地址，CMS 采集 / 解析接口会被拦截。
        </p>
      </details>
    </section>
  )
}
