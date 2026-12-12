import { useEffect, useMemo, useRef, useState } from 'react'
import type { Film, PlaybackSource } from '../lib/library'
import { buildCmsPlayable, searchCms, type CmsFilm, type CmsLine, type CmsSearchResponse } from '../lib/cms'
import { peekLineSpeed, probeLine, type LineSpeed } from '../lib/line-probe'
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

/** 已测出速度的线路里挑最快的一条；一条都没测出来就返回空。 */
function fastestLine(lines: CmsLine[], speeds: Record<string, LineSpeed>): string {
  let best = ''
  let bestMs = Number.POSITIVE_INFINITY
  for (const line of lines) {
    const speed = speeds[line.id]
    if (speed?.ok && speed.ms < bestMs) {
      bestMs = speed.ms
      best = line.id
    }
  }
  return best
}

function speedText(speed: LineSpeed | undefined): string {
  if (!speed) return '测速中'
  if (!speed.ok) return '超时'
  return speed.ms < 350 ? `${speed.ms}ms · 快` : `${speed.ms}ms`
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
  // 线路速度：undefined=还没测出来，ok=false 是超时/拉不动。按片名分桶，换片天然失效。
  const [speedState, setSpeedState] = useState<{ film: string; map: Record<string, LineSpeed> }>({ film: '', map: {} })
  const speedsRef = useRef<Record<string, LineSpeed>>({})
  const userPickedRef = useRef(false)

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
  const speeds = useMemo(
    () => (speedState.film === (film?.key ?? '') ? speedState.map : {}),
    [speedState, film?.key],
  )
  const line = film?.lines.find(item => item.id === lineId) ?? film?.lines[0]
  const episodes = line?.episodes ?? []
  const safeIndex = Math.min(episodeIndex, Math.max(0, episodes.length - 1))
  const playable = useMemo(
    () => (film && line ? buildCmsPlayable(film, line.id, safeIndex) : null),
    [film, line, safeIndex],
  )
  const orderedLines = useMemo(() => {
    if (!film) return []
    const position = new Map(film.lines.map((item, index) => [item.id, index]))
    return [...film.lines].sort((a, b) => {
      const sa = speeds[a.id]
      const sb = speeds[b.id]
      const rankA = sa ? (sa.ok ? 0 : 2) : 1
      const rankB = sb ? (sb.ok ? 0 : 2) : 1
      if (rankA !== rankB) return rankA - rankB
      if (rankA === 0 && sa && sb) return sa.ms - sb.ms
      return (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0)
    })
  }, [film, speeds])

  const otherLines = film && line ? orderedLines.filter(item => item.id !== line.id) : []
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

  // 线路测速：最多测前 8 条、3 并发，量的是「这台设备此刻拉这条线首个分片」的耗时。
  // 结果一到就按速度重排，并把最快的一条选上；用户自己点过就不再抢。
  useEffect(() => {
    if (!film || film.lines.length === 0) return
    let cancelled = false
    speedsRef.current = {}
    userPickedRef.current = false
    const queue = film.lines.slice(0, 8)
    const worker = async () => {
      while (queue.length > 0 && !cancelled) {
        const item = queue.shift()
        if (!item) break
        const episode = item.episodes[0]
        if (!episode?.url) continue
        const key = `${film.key}:${item.id}:${episode.url}`
        const cached = peekLineSpeed(key)
        const target = episode.proxy ? new URL(episode.proxy, window.location.origin).toString() : episode.url
        const speed = cached ?? (await probeLine(key, target, 5000))
        if (cancelled) return
        speedsRef.current = { ...speedsRef.current, [item.id]: speed }
        setSpeedState({ film: film.key, map: speedsRef.current })
        const best = fastestLine(film.lines, speedsRef.current)
        if (best && !userPickedRef.current) setLineId(best)
      }
    }
    void Promise.all(Array.from({ length: Math.min(2, queue.length) }, worker))
    return () => {
      cancelled = true
    }
  }, [film])

  const pickFilm = (key: string) => {
    setFilmKey(key)
    setLineId('')
    setEpisodeIndex(0)
  }

  const pickLine = (id: string) => {
    userPickedRef.current = true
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
            <div className="cms-field cms-line-field">
              <span>线路{Object.keys(speeds).length > 0 ? ' · 按实测速度排' : ' · 测速中'}</span>
              <div className="cms-line-chips" role="radiogroup" aria-label="选择线路">
                {orderedLines.slice(0, 6).map((item, index) => {
                  const speed = speeds[item.id]
                  const active = line.id === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`cms-line-chip${active ? ' is-active' : ''}${speed?.ok && speed.ms < 350 ? ' is-fast' : ''}`}
                      onClick={() => pickLine(item.id)}
                    >
                      <strong>{item.sourceName || `线路 ${index + 1}`}</strong>
                      <em>{speedText(speed)}</em>
                    </button>
                  )
                })}
              </div>
            </div>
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
