import { useEffect, useMemo, useState } from 'react'
import type { Film, PlaybackSource } from '../lib/library'
import { buildCmsPlayable, searchCms, type CmsFilm, type CmsLine, type CmsSearchResponse } from '../lib/cms'
import {
  cmsCacheKey,
  deleteCachedCmsSearch,
  getCachedCmsSearch,
  normalizeCmsName,
  rankCmsFilms,
  setCachedCmsSearch,
} from '../lib/cms-availability'
import { prefetchHls } from '../lib/hls-prefetch'

type Props = {
  /** 详情页片名；聚合接口按这个名字查。 */
  title: string
  /** TMDB 年份，用来在同名条目里挑最接近的那一部。 */
  year?: number
  onPlay: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
}

function matchLabel(film: CmsFilm, title: string): string {
  const same = normalizeCmsName(film.name) === normalizeCmsName(title)
  return same ? '同名' : '相近'
}

/** 详情页里自动加载的在线播放源：进来就查，选好集数点一下就能看。 */
export function CmsSources({ title, year, onPlay, onSaveFilm }: Props) {
  const cacheKey = cmsCacheKey(title, year)
  const [loading, setLoading] = useState(!getCachedCmsSearch(cacheKey))
  const [error, setError] = useState('')
  const [data, setData] = useState<CmsSearchResponse | null>(getCachedCmsSearch(cacheKey))
  const [filmKey, setFilmKey] = useState('')
  const [busyLineId, setBusyLineId] = useState('')
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const hit = getCachedCmsSearch(cacheKey)
    if (hit && reloadKey === 0) {
      setData(hit)
      setLoading(false)
      return () => controller.abort()
    }

    setLoading(true)
    setError('')
    void searchCms(title, controller.signal, { fresh: reloadKey > 0 })
      .then(result => {
        if (cancelled) return
        setCachedCmsSearch(cacheKey, result)
        setData(result)
        setFilmKey('')
      })
      .catch(err => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : '片源接口请求失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [cacheKey, reloadKey, title])

  const films = useMemo(() => (data ? rankCmsFilms(data.films, title, year) : []), [data, title, year])
  const film = films.find(item => item.key === filmKey) ?? films[0]

  const play = async (line: CmsLine, episodeIndex: number) => {
    if (!film || busyLineId) return
    const playable = buildCmsPlayable(film, line.id, episodeIndex)
    if (!playable) {
      setError('这条线路没有可用的 m3u8 地址')
      return
    }
    setBusyLineId(line.id)
    setError('')
    prefetchHls(playable.source)
    try {
      const saved = await onSaveFilm(playable.film)
      const source = saved.sources?.find(item => item.id === playable.source.id) ?? playable.source
      onPlay(saved, source)
    } catch (err) {
      setError(err instanceof Error ? err.message : '片源保存失败，未开始播放')
    } finally {
      setBusyLineId('')
    }
  }

  return (
    <div className="cms-auto">
      <div className="cms-auto-head">
        <h3>在线播放源</h3>
        <span className="catalog-hint">自动从采集站取，点一下就开房</span>
      </div>

      <div className="cms-sources">
        {loading && <span className="cms-chip is-loading">正在获取在线片源…</span>}
        {/* 只列出这次真取到片源的采集站；没取到的站对选片没有帮助，不占位置。 */}
        {data?.sources.filter(item => item.ok && item.count > 0).map(item => (
          <span key={item.id} className="cms-chip is-ok">
            {item.name} {item.count} 条
          </span>
        ))}
        {!loading && data && films.length > 0 && data.sources.some(item => !item.ok) && (
          <span className="cms-chip is-failed">另有 {data.sources.filter(item => !item.ok).length} 个采集站未响应</span>
        )}
      </div>

      {!loading && data && films.length === 0 && (
        <p className="cms-empty">
          {data.sources.every(item => !item.ok)
            ? '采集站这次都没响应，点右边重试'
            : '采集站里没有这部片的 m3u8 片源'}
        </p>
      )}

      {!loading && films.length > 0 && film && (
        <>
          {films.length > 1 && (
            <label className="cms-film-select">
              片源条目
              <select value={film.key} onChange={event => setFilmKey(event.target.value)}>
                {films.map(item => (
                  <option key={item.key} value={item.key}>
                    {[item.name, item.year, matchLabel(item, title), `${item.lines.length} 线 ${item.lines[0]?.episodes.length ?? 0} 集`]
                      .filter(Boolean)
                      .join(' · ')}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="cms-line-list">
            {film.lines.map(line => (
              <LineRow
                key={line.id}
                line={line}
                film={film}
                busy={busyLineId === line.id}
                onPlay={index => void play(line, index)}
              />
            ))}
          </div>

          <p className="cms-preview">
            共 {film.lines.length} 条线路 · {film.lines[0]?.episodes.length ?? 0} 集
            {films.length > 1 ? ' · 不是这部？在上面的片源条目里换一个' : ''}
          </p>
        </>
      )}

      {error && <p className="form-error" role="alert">{error}</p>}

      <button
        className="ghost cms-refresh"
        type="button"
        onClick={() => {
          deleteCachedCmsSearch(cacheKey)
          setReloadKey(key => key + 1)
        }}
      >
        重新获取
      </button>
    </div>
  )
}

function LineRow({
  line,
  film,
  busy,
  onPlay,
}: {
  line: CmsLine
  film: CmsFilm
  busy: boolean
  onPlay: (episodeIndex: number) => void
}) {
  const [episodeIndex, setEpisodeIndex] = useState(0)
  const playable = useMemo(() => buildCmsPlayable(film, line.id, episodeIndex), [film, line, episodeIndex])

  return (
    <div className="cms-line-row">
      <div className="cms-line-info">
        <strong>
          {line.sourceName} · {line.from}
        </strong>
        <span>
          {line.episodes.length} 集
          {playable && (playable.film.sources?.length ?? 0) < film.lines.length
            ? ` · 对齐 ${playable.film.sources?.length ?? 0} 条线路`
            : ''}
        </span>
      </div>
      <select
        className="cms-episode-select"
        value={String(episodeIndex)}
        onChange={event => setEpisodeIndex(Number(event.target.value))}
        aria-label="选择集数"
      >
        {line.episodes.map((episode, index) => (
          <option key={`${index}-${episode.url}`} value={String(index)}>
            {episode.name}
          </option>
        ))}
      </select>
      <button className="primary catalog-source-submit" type="button" disabled={busy || !playable} onClick={() => onPlay(episodeIndex)}>
        {busy ? '正在打开…' : '和 TA 一起看'}
      </button>
    </div>
  )
}
