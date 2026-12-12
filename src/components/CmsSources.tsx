import { useEffect, useMemo, useState } from 'react'
import type { Film, PlaybackSource } from '../lib/library'
import { buildCmsPlayable, searchCms, type CmsFilm, type CmsSearchResponse } from '../lib/cms'
import {
  cmsCacheKey,
  cmsTitleMatch,
  deleteCachedCmsSearch,
  getCachedCmsSearch,
  isCmsTrailerName,
  rankCmsFilms,
  setCachedCmsSearch,
} from '../lib/cms-availability'
import { prefetchHls } from '../lib/hls-prefetch'
import { warmSourceHosts } from '../lib/preconnect'

type Props = {
  /** 详情页片名；聚合接口按这个名字查。 */
  title: string
  /** TMDB 年份，用来在同名条目里挑最接近的那一部。 */
  year?: number
  onPlay: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
  /** 把「只有预告片」这个判断交给上层：详情页顶部的主按钮文案要跟真实内容一致。 */
  onCatalogState?: (state: { trailerOnly: boolean }) => void
  /** 详情页顶部那颗大按钮要能一键顶到这颗真按钮上，别再让人滚下去点第二次。 */
  goButtonRef?: React.RefObject<HTMLButtonElement | null>
}

function matchLabel(film: CmsFilm, title: string): string {
  const score = cmsTitleMatch(film.name, title)
  return score === 3 ? '同名' : score > 0 ? '相近' : '不同名'
}

/** 详情页里自动加载的在线播放源：进来就查，选好集数点一下就能看。 */
export function CmsSources({ title, year, onPlay, onSaveFilm, onCatalogState, goButtonRef }: Props) {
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
  /** 名字对得上的候选（同档里预告片已排后）。一条都没有时不自动选中——宁可不播，也不播错片。 */
  const matched = useMemo(() => films.find(item => cmsTitleMatch(item.name, title) > 0) ?? null, [films, title])
  const picked = films.find(item => item.key === filmKey) ?? null
  const film = picked ?? matched
  const line = film?.lines.find(item => item.id === lineId) ?? film?.lines[0]
  const episodes = line?.episodes ?? []
  const safeIndex = Math.min(episodeIndex, Math.max(0, episodes.length - 1))
  const playable = useMemo(
    () => (film && line ? buildCmsPlayable(film, line.id, safeIndex) : null),
    [film, line, safeIndex],
  )
  const otherLines = film && line ? film.lines.filter(item => item.id !== line.id) : []
  const liveSources = data?.sources.filter(item => item.ok && item.count > 0) ?? []
  const trailerOnly = Boolean(film && isCmsTrailerName(film.name))
  useEffect(() => {
    onCatalogState?.({ trailerOnly })
  }, [trailerOnly, onCatalogState])

  // 详情页在用户读简介、挑线路的这几秒里，把候选线路的采集站域名提前连上（只做 DNS/TCP/TLS，不发请求）。
  // 进房间时少一到两次握手，首帧更早。
  useEffect(() => {
    if (!film) return
    const urls: string[] = []
    for (const item of film.lines.slice(0, 3)) {
      const ep = item.episodes[0]
      if (ep?.url) urls.push(ep.url)
    }
    warmSourceHosts(urls)
  }, [film])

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
              : !loading && films.length > 0
                ? `${films.length} 条候选 · 没有同名条目`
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

      {!loading && films.length > 0 && !film && (
        <div className="cms-unmatched">
          <p className="cms-unmatched-note">
            采集站里没有「{title}」这个条目，下面这些是它给的相近结果。挑一个再一起看。
          </p>
          <div className="cms-other-list">
            {films.map(item => (
              <button key={item.key} type="button" className="cms-other-item" onClick={() => pickFilm(item.key)}>
                <span>{[item.name, item.year].filter(Boolean).join(' · ')}</span>
                <em>{item.lines.length} 条线路</em>
              </button>
            ))}
          </div>
        </div>
      )}

      {film && !line && (
        <p className="cms-empty">
          这个条目还没抓到任何可播线路，点「重新获取」再试一次。
        </p>
      )}

      {film && line && (
        <>
          {films.length > 1 && (
            <label className="cms-film-select">
              <span>条目</span>
              <select value={film.key} onChange={event => pickFilm(event.target.value)} aria-label="选择条目">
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
              这条是预告片，采集站还没上正片。换「条目」看看，或者过几天再来。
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
              ref={goButtonRef}
              className="primary catalog-source-submit cms-play-go"
              type="button"
              disabled={busy || !playable}
              onClick={() => void play()}
            >
              {busy
                ? '正在打开…'
                : !playable
                  ? '这条线路暂无片源'
                  : isCmsTrailerName(film.name)
                    ? '看预告片 · 一起看'
                    : '和 TA 一起看'}
            </button>
          </div>

          {/* 1.3.18：原来拿不到地址时按钮只是灰着，用户不知道发生了什么。灰着也得给出口。 */}
          {!playable && (
            <p className="cms-note is-warn" role="status">
              {episodes.length === 0
                ? '这条线路没抓到可播地址。'
                : '这条线路的地址解析不出来，可能是源站改了地址。'}
              {otherLines.length > 0
                ? ` 换下面 ${otherLines.length} 条线路之一试试，或者点「重新获取」。`
                : ' 点「重新获取」再抓一次。'}
            </p>
          )}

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
