import { useEffect, useMemo, useState } from 'react'
import type { Film, PlaybackSource } from '../lib/library'
import { buildCmsPlayable, searchCms, type CmsFilm, type CmsSearchResponse } from '../lib/cms'
import {
  cmsCacheKey,
  deleteCachedCmsSearch,
  getCachedCmsSearch,
  isCmsTrailerName,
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
  const [lineId, setLineId] = useState('')
  const [episodeIndex, setEpisodeIndex] = useState(0)
  const [busy, setBusy] = useState(false)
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
  const line = film?.lines.find(item => item.id === lineId) ?? film?.lines[0]
  const episodes = line?.episodes ?? []
  const safeIndex = Math.min(episodeIndex, Math.max(0, episodes.length - 1))
  const playable = useMemo(
    () => (film && line ? buildCmsPlayable(film, line.id, safeIndex) : null),
    [film, line, safeIndex],
  )
  const otherLines = film && line ? film.lines.filter(item => item.id !== line.id) : []
  const liveSources = data?.sources.filter(item => item.ok && item.count > 0) ?? []

  const pickFilm = (key: string) => {
    setFilmKey(key)
    setLineId('')
    setEpisodeIndex(0)
  }

  const pickLine = (id: string) => {
    setLineId(id)
    setEpisodeIndex(0)
  }

  const play = async () => {
    if (!film || !line || busy) return
    const target = buildCmsPlayable(film, line.id, safeIndex)
    if (!target) {
      setError('这条线路没有可用的播放地址')
      return
    }
    setBusy(true)
    setError('')
    prefetchHls(target.source)
    try {
      const saved = await onSaveFilm(target.film)
      const source = saved.sources?.find(item => item.id === target.source.id) ?? target.source
      onPlay(saved, source)
    } catch (err) {
      setError(err instanceof Error ? err.message : '片源保存失败，未开始播放')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cms-auto">
      <div className="cms-auto-head">
        <h3>在线片源</h3>
        <span className="cms-auto-meta">
          {loading
            ? '正在获取…'
            : film
              ? `${liveSources.length} 个站点 · ${film.lines.length} 条线路`
              : ''}
          {!loading && (
            <button
              className="cms-refresh"
              type="button"
              onClick={() => {
                deleteCachedCmsSearch(cacheKey)
                setReloadKey(key => key + 1)
              }}
            >
              重新获取
            </button>
          )}
        </span>
      </div>

      {!loading && data && films.length === 0 && (
        <p className="cms-empty">
          {data.sources.every(item => !item.ok)
            ? '采集站这次都没响应，点「重新获取」再试一次'
            : '采集站里没有这部片的片源'}
        </p>
      )}

      {film && line && (
        <>
          {films.length > 1 && (
            <label className="cms-film-select">
              <span>条目</span>
              <select value={film.key} onChange={event => pickFilm(event.target.value)}>
                {films.map(item => (
                  <option key={item.key} value={item.key}>
                    {[item.name, item.year, matchLabel(item, title)].filter(Boolean).join(' · ')}
                  </option>
                ))}
              </select>
            </label>
          )}

          {isCmsTrailerName(film.name) && (
            <p className="cms-trailer-warn" role="status">
              这条是预告片或花絮，不是正片。换个「条目」，或点下面「其他线路」看看。
            </p>
          )}

          <div className="cms-play">
            <label className="cms-field">
              <span>线路</span>
              <select value={line.id} onChange={event => pickLine(event.target.value)} aria-label="选择线路">
                {film.lines.map((item, index) => (
                  <option key={item.id} value={item.id}>
                    {`${item.sourceName || `线路 ${index + 1}`}${item.episodes.length > 1 ? ` · ${item.episodes.length} 集` : ''}`}
                  </option>
                ))}
              </select>
            </label>
            {episodes.length > 1 && (
              <label className="cms-field">
                <span>集数</span>
                <select
                  value={String(safeIndex)}
                  onChange={event => setEpisodeIndex(Number(event.target.value))}
                  aria-label="选择集数"
                >
                  {episodes.map((episode, index) => (
                    <option key={`${index}-${episode.url}`} value={String(index)}>
                      {episode.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              className="primary catalog-source-submit cms-play-go"
              type="button"
              disabled={busy || !playable}
              onClick={() => void play()}
            >
              {busy ? '正在打开…' : '和 TA 一起看'}
            </button>
          </div>

          {playable && (playable.film.sources?.length ?? 0) < film.lines.length && (
            <p className="cms-note">已对齐 {(playable.film.sources?.length ?? 0)} 条线路，其余线路播时会自动补上。</p>
          )}

          {otherLines.length > 0 && (
            <details className="cms-other">
              <summary>其他 {otherLines.length} 条线路</summary>
              <div className="cms-other-list">
                {otherLines.map((item, index) => (
                  <button key={item.id} type="button" className="cms-other-item" onClick={() => pickLine(item.id)}>
                    <span>{item.sourceName || `线路 ${index + 1}`}</span>
                    <em>{item.episodes.length} 集</em>
                  </button>
                ))}
              </div>
            </details>
          )}
        </>
      )}

      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  )
}
