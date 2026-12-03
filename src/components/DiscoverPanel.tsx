import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Film, PlaybackSource } from '../lib/library'
import { inferSourceKind, sourcesOf } from '../lib/library'
import {
  attachLocalSources,
  catalogSourceLabel,
  catalogToFilm,
  findLocalFilm,
  tmdbImage,
  tmdbImageSet,
  type CatalogDetail,
  type CatalogFilm,
} from '../lib/catalog'
import { getCatalogDetail, getTrendingCatalog, searchCatalog, CatalogApiError } from '../lib/catalog-client'
import { peekCmsAvailability, probeCmsAvailability, type CmsAvailability } from '../lib/cms-availability'
import { isCmsApi, parseHttpUrl } from '../lib/sources'
import { CmsSources } from './CmsSources'
import { DEMO_FILMS } from '../lib/library'

type Props = {
  films: Film[]
  onPlay: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
  librarySlot?: ReactNode
}

type SearchMode = 'idle' | 'loading' | 'remote' | 'local'

function makeId(prefix: string): string {
  if (typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function sourceNameFromUrl(url: URL): string {
  const host = url.hostname.replace(/^www\./i, '')
  return host ? `直链 · ${host}` : '播放直链'
}

function localMatches(query: string, films: Film[]): Film[] {
  const text = query.trim().toLocaleLowerCase()
  if (!text) return []
  return [...films, ...DEMO_FILMS]
    .filter(film => {
      const haystack = [film.title, film.subtitle, film.originalTitle ?? '', film.note]
        .join(' ')
        .toLocaleLowerCase()
      return haystack.includes(text)
    })
    .slice(0, 12)
}

function LocalFilmGrid({
  films,
  onPlay,
  title,
}: {
  films: Film[]
  onPlay: (film: Film) => void
  title: string
}) {
  return (
    <div className="catalog-section">
      <h3>{title}</h3>
      <div className="film-grid">
        {films.map(film => (
          <button className="film-card" type="button" key={film.id} onClick={() => onPlay(film)}>
            <span className="film-cover" style={{ background: `linear-gradient(135deg, ${film.tone[0]}, ${film.tone[1]})` }}>
              {film.poster && <img src={film.poster} alt="" loading="lazy" decoding="async" />}
              <span className="film-license">{film.license}</span>
            </span>
            <span className="film-meta">
              <strong>{film.title}</strong>
              <span>{film.subtitle}</span>
              <em>{sourcesOf(film).length} 个片源</em>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

function offerLabel(type: string): string {
  if (type === 'flatrate') return '订阅'
  if (type === 'free') return '免费'
  if (type === 'ads') return '广告'
  if (type === 'rent') return '租赁'
  return '购买'
}

function sourceFormat(source: PlaybackSource): string {
  if (source.type === 'hls') return 'HLS'
  if (source.type === 'mp4') return 'MP4'
  return '直链'
}

function sourceMetaLabel(source: PlaybackSource): string {
  return [sourceFormat(source), source.quality, source.subtitle].filter(Boolean).join(' · ')
}

function sourceStatusLabel(source: PlaybackSource): string {
  if (source.lastCheckStatus === 'ok') return '已验证'
  if (source.lastCheckStatus === 'failed') return '最近失败'
  return '待验证'
}

function sourceRank(source: PlaybackSource): number {
  const quality: Record<string, number> = { '2160p': 3, '1080p': 2, '720p': 1 }
  return (
    (source.lastCheckStatus === 'ok' ? 8 : source.lastCheckStatus === 'failed' ? -4 : 0) +
    (source.favorite ? 2 : 0) +
    (quality[source.quality ?? ''] ?? 0)
  )
}

function sortedSources(list: PlaybackSource[]): PlaybackSource[] {
  return [...list].sort((a, b) => sourceRank(b) - sourceRank(a) || a.priority - b.priority)
}

/** 卡片可见时才后台预检在线片源；结果与详情页共用缓存，点进去秒开。 */
function useCmsAvailability(title: string, year: number | undefined, enabled: boolean) {
  const ref = useRef<HTMLElement | null>(null)
  const [state, setState] = useState<'idle' | 'checking' | CmsAvailability>(() => {
    const hit = enabled ? peekCmsAvailability(title, year) : null
    return hit ?? 'idle'
  })

  useEffect(() => {
    if (!enabled) return
    const hit = peekCmsAvailability(title, year)
    if (hit) {
      setState(hit)
      return
    }
    const element = ref.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    let cancelled = false
    const observer = new IntersectionObserver(
      entries => {
        if (!entries.some(entry => entry.isIntersecting)) return
        observer.disconnect()
        setState('checking')
        void probeCmsAvailability(title, year).then(result => {
          if (!cancelled) setState(result)
        })
      },
      { rootMargin: '240px' },
    )
    observer.observe(element)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [title, year, enabled])

  return { ref, state }
}

function availabilityLabel(state: 'idle' | 'checking' | CmsAvailability): string {
  if (state === 'idle') return '在线源待检'
  if (state === 'checking') return '检测在线源…'
  if (state.status === 'ok') return `在线 ${state.lines} 线 · ${state.episodes} 集`
  if (state.status === 'none') return '无在线片源'
  return '在线源检测失败'
}

function CatalogResultCard({
  item,
  onOpen,
}: {
  item: CatalogFilm
  onOpen: (trigger?: HTMLButtonElement) => void
}) {
  const local = item.localSources && item.localSources.length > 0
  const [posterBroken, setPosterBroken] = useState(false)
  const { ref, state: availability } = useCmsAvailability(item.title, item.year, !local)
  const onlineOk = !local && typeof availability === 'object' && availability.status === 'ok'
  const footLabel = local ? catalogSourceLabel(item) : availabilityLabel(availability)
  return (
    <article
      className={`catalog-card${local || onlineOk ? ' has-source' : ''}`}
      ref={node => {
        ref.current = node
      }}
    >
      <button
        className="catalog-cover"
        type="button"
        onClick={event => onOpen(event.currentTarget)}
        aria-label={`查看 ${item.title}`}
      >
        {item.poster && !posterBroken ? (
          <img
            src={item.poster}
            srcSet={tmdbImageSet(item.poster, ['w342', 'w500', 'w780'])}
            sizes="(max-width: 640px) 42vw, (max-width: 900px) 30vw, 250px"
            width={500}
            height={750}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setPosterBroken(true)}
          />
        ) : (
          <span className="catalog-cover-fallback">{item.title.slice(0, 1)}</span>
        )}
        <span className="catalog-type">{item.mediaType === 'tv' ? '剧集' : '电影'}</span>
      </button>
      <div className="catalog-body">
        <button className="catalog-title" type="button" onClick={event => onOpen(event.currentTarget)}>
          {item.title}
        </button>
        {item.year && <p className="catalog-sub">{item.year}</p>}
        <div className="catalog-foot">
          <span className={`catalog-source ${local || onlineOk ? 'has-source' : ''}`}>
            {footLabel}
          </span>
          <button className="catalog-open" type="button" onClick={event => onOpen(event.currentTarget)}>
            {local ? '选源' : onlineOk ? '选集' : '查看'}
          </button>
        </div>
      </div>
    </article>
  )
}

function CatalogDetailPanel({
  detail,
  films,
  onPlay,
  onSaveFilm,
}: {
  detail: CatalogDetail
  films: Film[]
  onPlay: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
}) {
  const local = findLocalFilm(detail, films)
  const catalogWithSources = attachLocalSources(detail, films)
  const localSources = catalogWithSources.localSources ?? []
  const [sourceUrl, setSourceUrl] = useState('')
  const [sourceError, setSourceError] = useState('')
  const [sourceBusy, setSourceBusy] = useState(false)
  const [posterBroken, setPosterBroken] = useState(false)

  useEffect(() => {
    setPosterBroken(false)
  }, [detail.poster])

  const play = (source?: PlaybackSource) => {
    const sourceFilm = source
      ? films.find(film => sourcesOf(film).some(candidate => candidate.id === source.id))
      : undefined
    const film = sourceFilm ?? local ?? catalogToFilm(catalogWithSources, source)
    onPlay(film, source)
  }

  const submitSource = async (event: FormEvent) => {
    event.preventDefault()
    const rawUrl = sourceUrl.trim()
    if (!rawUrl) {
      setSourceError('先填写播放地址')
      return
    }
    const parsed = parseHttpUrl(rawUrl)
    if (!parsed) {
      setSourceError('链接格式不对，需要以 http:// 或 https:// 开头的直链')
      return
    }
    if (isCmsApi(parsed)) {
      setSourceError('不支持这类 CMS 采集 / 解析接口，只接受直接的 MP4 / m3u8 地址')
      return
    }

    const normalized = parsed.toString()
    const base = local ?? catalogToFilm(catalogWithSources)
    const baseSources = local ? sourcesOf(local) : []
    const existing = baseSources.find(source => source.url === normalized)
    if (existing) {
      setSourceUrl('')
      setSourceError('')
      onPlay(base, existing)
      return
    }

    const now = Date.now()
    const source: PlaybackSource = {
      id: makeId('source'),
      filmId: base.id,
      name: sourceNameFromUrl(parsed),
      url: normalized,
      type: inferSourceKind(normalized),
      priority: baseSources.length,
      favorite: false,
      createdAt: now,
      updatedAt: now,
      lastCheckStatus: 'unknown',
    }
    const nextSources = [...baseSources, source]
    const defaultSourceId =
      base.defaultSourceId && baseSources.some(item => item.id === base.defaultSourceId)
        ? base.defaultSourceId
        : source.id
    const defaultUrl = nextSources.find(item => item.id === defaultSourceId)?.url ?? normalized
    const nextFilm: Film = {
      ...base,
      url: defaultUrl,
      license: local ? base.license : '我的片源',
      note: '已添加播放源',
      sources: nextSources,
      defaultSourceId,
      updatedAt: now,
    }

    setSourceBusy(true)
    setSourceError('')
    try {
      const saved = await onSaveFilm(nextFilm)
      setSourceUrl('')
      onPlay(saved, source)
    } catch (err) {
      setSourceError(err instanceof Error ? err.message : '片源保存失败，未开始播放')
    } finally {
      setSourceBusy(false)
    }
  }

  return (
    <section className="catalog-detail" aria-label={`${detail.title} 详情`}>
      {detail.backdrop && (
        <div className="catalog-detail-backdrop" style={{ backgroundImage: `url(${detail.backdrop})` }} />
      )}

      <div className="catalog-detail-main">
        {detail.poster && !posterBroken ? (
          <img
            className="catalog-detail-poster"
            src={detail.poster}
            srcSet={tmdbImageSet(detail.poster, ['w342', 'w500'])}
            sizes="(max-width: 640px) 168px, 112px"
            width={500}
            height={750}
            alt=""
            decoding="async"
            onError={() => setPosterBroken(true)}
          />
        ) : (
          <span className="catalog-detail-poster catalog-detail-poster-fallback" aria-hidden="true">
            {detail.title.slice(0, 1)}
          </span>
        )}
        <div>
          <p className="catalog-kicker">{detail.mediaType === 'tv' ? '剧集' : '电影'} · TMDB</p>
          <h2>{detail.title}</h2>
          {(detail.originalTitle || detail.year) && (
            <p className="catalog-sub">
              {[detail.originalTitle && detail.originalTitle !== detail.title ? detail.originalTitle : '', detail.year]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
          {detail.overview && <p className="catalog-detail-overview">{detail.overview}</p>}
          <div className="catalog-facts">
            {detail.genres?.length ? <span>{detail.genres.join(' / ')}</span> : null}
            {detail.runtime ? <span>{detail.runtime} 分钟</span> : null}
            {detail.director ? <span>导演 {detail.director}</span> : null}
          </div>
        </div>
      </div>

      <div className="catalog-section catalog-source-section">
        <div className="catalog-source-head">
          <div>
            <h3>播放源</h3>
            <p className="catalog-hint">
              {localSources.length > 0
                ? '本机片源在下面；在线片源自动加载，选好集数就能开房。'
                : '本机没有这部片；在线片源会自动加载，选好集数就能开房。'}
            </p>
          </div>
          {localSources.length > 0 && <span className="catalog-source-count">{localSources.length} 个</span>}
        </div>

        {localSources.length > 0 ? (
          <div className="catalog-source-list">
            {sortedSources(localSources).map(source => (
              <div className="catalog-source-row" key={source.id}>
                <div className="catalog-source-info">
                  <strong>
                    {source.name}
                    {local?.defaultSourceId === source.id && <em>默认</em>}
                  </strong>
                  <span className="catalog-source-meta">{sourceMetaLabel(source)}</span>
                  <span className={`catalog-source-health status-${source.lastCheckStatus ?? 'unknown'}`}>
                    {sourceStatusLabel(source)}
                  </span>
                </div>
                <button className="catalog-play" type="button" onClick={() => play(source)}>
                  和 TA 一起看
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="catalog-empty-source">本机没有这部片，下面是自动获取的在线片源。</p>
        )}

        <CmsSources title={detail.title} year={detail.year} onPlay={onPlay} onSaveFilm={onSaveFilm} />

        <details className="catalog-source-compose">
          <summary>{localSources.length > 0 ? '手动添加另一个播放源' : '手动添加播放源'}</summary>
          <p className="catalog-hint">
            MP4 / HLS 直链。保存后会直接建房开始播放。
          </p>
          <form className="catalog-source-form" onSubmit={submitSource}>
            <input
              value={sourceUrl}
              onChange={event => {
                setSourceUrl(event.target.value)
                if (sourceError) setSourceError('')
              }}
              placeholder="https://your-cdn.com/movie.mp4 或 .m3u8"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              aria-label="播放地址"
            />
            <button className="primary catalog-source-submit" type="submit" disabled={sourceBusy || !sourceUrl.trim()}>
              {sourceBusy ? '正在创建…' : '和 TA 一起看'}
            </button>
          </form>
          {sourceError && <p className="form-error" role="alert">{sourceError}</p>}
        </details>
      </div>

      {((detail.cast && detail.cast.length > 0) ||
        (detail.availability && detail.availability.length > 0) ||
        (detail.seasons && detail.seasons.length > 0)) && (
        <details className="catalog-more-info">
          <summary>演员、平台与季</summary>
          <div className="catalog-more-body">
            {detail.cast && detail.cast.length > 0 && (
              <div className="catalog-section">
                <h3>演员</h3>
                <div className="catalog-cast">
                  {detail.cast.slice(0, 8).map(member => (
                    <div className="catalog-cast-member" key={member.id}>
                      {member.profile ? (
                        <img
                          src={tmdbImage(member.profile, 'w185')}
                          srcSet={tmdbImageSet(tmdbImage(member.profile, 'w185'), ['w185'])}
                          width={185}
                          height={278}
                          alt=""
                          loading="lazy"
                          decoding="async"
                        />
                      ) : (
                        <span className="catalog-cast-fallback">{member.name.slice(0, 1)}</span>
                      )}
                      <strong>{member.name}</strong>
                      {member.character && <em>{member.character}</em>}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {detail.availability && detail.availability.length > 0 && (
              <div className="catalog-section">
                <h3>官方观看平台</h3>
                <p className="catalog-hint">只作平台信息，不会当作站内播放源。</p>
                <div className="catalog-offers">
                  {detail.availability.map(offer => (
                    offer.url ? (
                      <a
                        className="catalog-offer"
                        href={offer.url}
                        key={`${offer.providerId}-${offer.offerType}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {offer.logo && <img src={tmdbImage(offer.logo, 'w342')} alt="" />}
                        <span>{offer.providerName}</span>
                        <em>{offerLabel(offer.offerType)}</em>
                      </a>
                    ) : (
                      <span className="catalog-offer" key={`${offer.providerId}-${offer.offerType}`}>
                        {offer.logo && <img src={tmdbImage(offer.logo, 'w342')} alt="" />}
                        <span>{offer.providerName}</span>
                        <em>{offerLabel(offer.offerType)}</em>
                      </span>
                    )
                  ))}
                </div>
              </div>
            )}

            {detail.seasons && detail.seasons.length > 0 && (
              <div className="catalog-section">
                <h3>季</h3>
                <div className="catalog-seasons">
                  {detail.seasons.filter(season => season.seasonNumber > 0).map(season => (
                    <span key={season.id}>{season.name} · {season.episodeCount} 集</span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </details>
      )}
    </section>
  )
}

function CatalogDetailModal({
  detail,
  films,
  onPlay,
  onSaveFilm,
  onClose,
  status,
  detailError,
  onRetry,
}: {
  detail: CatalogDetail
  films: Film[]
  onPlay: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
  onClose: () => void
  status: 'loading' | 'ready' | 'error'
  detailError: string
  onRetry: () => void
}) {
  const dialogRef = useRef<HTMLElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const focusableSelector = [
      'a[href]',
      'button:not([disabled])',
      'input:not([disabled])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      '[tabindex]:not([tabindex="-1"])',
    ].join(',')
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector)).filter(
        element => element.getClientRects().length > 0,
      )
      if (focusable.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const current = document.activeElement as HTMLElement | null
      if (!current || !dialog.contains(current)) {
        event.preventDefault()
        first.focus()
        return
      }
      if (event.shiftKey && current === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && current === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    const focusTimer = window.setTimeout(() => dialogRef.current?.focus(), 0)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', handleKeyDown)
      window.clearTimeout(focusTimer)
    }
  }, [])

  return createPortal(
    <div
      className="catalog-modal-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="catalog-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`${detail.title} 详情`}
        aria-busy={status === 'loading'}
        ref={dialogRef}
        tabIndex={-1}
      >
        <header className="catalog-modal-head">
          <div>
            <span className="catalog-modal-kicker">影片详情</span>
            <strong>{detail.title}</strong>
          </div>
          <button className="ghost catalog-modal-close" type="button" onClick={onClose} aria-label="关闭详情">关闭</button>
        </header>
        <div className="catalog-modal-body">
          {status === 'loading' && (
            <p className="catalog-detail-state is-loading" role="status">
              <i className="catalog-spinner" aria-hidden="true" />
              正在补全简介、演员和平台信息；填播放源和创建房间可以先用。
            </p>
          )}
          {status === 'error' && (
            <div className="catalog-detail-state is-error" role="alert">
              <span>详情资料加载失败：{detailError}。仍可填写播放源并创建房间。</span>
              <button type="button" onClick={onRetry}>重试读取详情</button>
            </div>
          )}
          <CatalogDetailPanel
            detail={detail}
            films={films}
            onPlay={onPlay}
            onSaveFilm={onSaveFilm}
          />
        </div>
      </section>
    </div>,
    document.body,
  )
}

export function DiscoverPanel({ films, onPlay, onSaveFilm, librarySlot }: Props) {
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [mode, setMode] = useState<SearchMode>('idle')
  const [results, setResults] = useState<CatalogFilm[]>([])
  const [localResults, setLocalResults] = useState<Film[]>([])
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<CatalogDetail | null>(null)
  const [detailStatus, setDetailStatus] = useState<'loading' | 'ready' | 'error'>('ready')
  const [detailError, setDetailError] = useState('')
  const [trending, setTrendingRaw] = useState<CatalogFilm[]>([])
  const [trendingLoading, setTrendingLoading] = useState(false)
  const [trendingError, setTrendingError] = useState('')
  const [catalogExpanded, setCatalogExpanded] = useState(false)
  const detailReturnFocus = useRef<HTMLElement | null>(null)
  const pendingFocusRef = useRef<HTMLElement | null>(null)
  const detailCacheRef = useRef(new Map<string, CatalogDetail>())
  const detailAbortRef = useRef<AbortController | null>(null)
  const detailRequestIdRef = useRef(0)
  const searchAbortRef = useRef<AbortController | null>(null)
  const searchRequestIdRef = useRef(0)

  useEffect(() => {
    return () => {
      detailAbortRef.current?.abort()
      searchAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (detail !== null) return
    const target = pendingFocusRef.current
    if (!target) return
    let secondFrame = 0
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        if (target.isConnected) target.focus({ preventScroll: true })
        if (pendingFocusRef.current === target) pendingFocusRef.current = null
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrame)
      window.cancelAnimationFrame(secondFrame)
    }
  }, [detail])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    setTrendingLoading(true)
    setTrendingError('')
    void getTrendingCatalog({ language: 'zh-CN', signal: controller.signal })
      .then(response => {
        if (cancelled) return
        setTrendingRaw(response.results)
      })
      .catch(err => {
        if (cancelled) return
        setTrendingRaw([])
        setTrendingError(
          err instanceof CatalogApiError && err.code === 'provider_not_configured'
            ? 'TMDB 未配置，电影目录暂不可用。'
            : err instanceof Error ? err.message : '电影目录加载失败',
        )
      })
      .finally(() => {
        if (!cancelled) setTrendingLoading(false)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [])

  const allFilms = useMemo(() => [...films, ...DEMO_FILMS], [films])
  const trendingWithSources = useMemo(
    () => trending.map(item => attachLocalSources(item, allFilms)),
    [trending, allFilms],
  )
  const searchEmpty =
    mode === 'remote' && results.length === 0 && localResults.length === 0

  const runSearch = async (rawQuery: string) => {
    const text = rawQuery.trim()
    if (!text) return

    searchAbortRef.current?.abort()
    const controller = new AbortController()
    searchAbortRef.current = controller
    const requestId = ++searchRequestIdRef.current

    setSubmitted(text)
    setMode('loading')
    setError('')
    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    detailRequestIdRef.current += 1
    setDetail(null)
    setDetailStatus('ready')
    setDetailError('')
    setResults([])

    // 本机匹配是零网络延迟的：先把它摆出来，远程目录慢也不会让搜索看起来像卡死。
    const immediate = localMatches(text, films)
    setLocalResults(immediate)

    const catalogPromise = searchCatalog(text, { language: 'zh-CN', signal: controller.signal }).then(
      response => ({ ok: true as const, response }),
      error => ({ ok: false as const, error }),
    )

    const mergedFilms = [...films, ...DEMO_FILMS]
    const catalog = await catalogPromise
    if (requestId !== searchRequestIdRef.current || controller.signal.aborted) return
    searchAbortRef.current = null

    if (catalog.ok) {
      const mapped = catalog.response.results.map(item => attachLocalSources(item, mergedFilms))
      setResults(mapped)
      setMode('remote')
      setLocalResults(mapped.length === 0 ? immediate : [])
      return
    }

    const fallback = localMatches(text, films)
    setLocalResults(fallback)
    setMode('local')
    if (catalog.error instanceof CatalogApiError && catalog.error.code === 'provider_not_configured') {
      setError('TMDB 未配置，已回退搜索本机片库。')
    } else if (
      catalog.error instanceof CatalogApiError &&
      (catalog.error.status === 404 || catalog.error.code === 'invalid_response')
    ) {
      setError('聚合搜索服务暂不可用，已回退搜索本机片库。')
    } else {
      setError(catalog.error instanceof Error ? catalog.error.message : '搜索失败，已回退搜索本机片库。')
    }
  }

  const openDetail = async (item: CatalogFilm, trigger?: HTMLButtonElement) => {
    if (item.tmdbId <= 0) return
    if (trigger) detailReturnFocus.current = trigger
    const cacheKey = `${item.mediaType}:${item.tmdbId}:zh-CN`
    const cached = detailCacheRef.current.get(cacheKey)

    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    const requestId = ++detailRequestIdRef.current

    setDetailError('')
    if (cached) {
      setDetail(attachLocalSources(cached, allFilms))
      setDetailStatus('ready')
      return
    }

    // 先开页中页，让用户立即看到片名和填源入口；完整资料在后台补。
    const preview: CatalogDetail = {
      ...item,
      sourceNote: '正在加载完整详情…',
    }
    setDetail(attachLocalSources(preview, allFilms))
    setDetailStatus('loading')

    const controller = new AbortController()
    detailAbortRef.current = controller
    try {
      const data = await getCatalogDetail(item.tmdbId, item.mediaType, { language: 'zh-CN', signal: controller.signal })
      if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return
      detailCacheRef.current.set(cacheKey, data)
      if (detailCacheRef.current.size > 24) {
        const oldestKey = detailCacheRef.current.keys().next().value
        if (oldestKey) detailCacheRef.current.delete(oldestKey)
      }
      setDetail(attachLocalSources(data, allFilms))
      setDetailStatus('ready')
    } catch (err) {
      if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return
      setDetailStatus('error')
      setDetailError(err instanceof Error ? err.message : '影片详情加载失败')
    } finally {
      if (detailAbortRef.current === controller) detailAbortRef.current = null
    }
  }

  const closeDetail = () => {
    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    detailRequestIdRef.current += 1
    const returnFocus = detailReturnFocus.current
    pendingFocusRef.current = returnFocus
    setDetail(null)
    setDetailStatus('ready')
    setDetailError('')
  }

  const retryDetail = () => {
    if (detail) void openDetail(detail)
  }

  return (
    <section className="discover-panel" id="discover" aria-label="影视搜索">
      <div className="discover-head">
        <span className="kicker">ONLY US · 两个人的私人影院</span>
        <h2>一个房码，两台设备，<br />同一部片。</h2>
        <p className="discover-lead">免登录、不装 App。搜一部片，把房码发给 TA，播放、暂停、进度实时同步。</p>
      </div>

      <form
        className="discover-form"
        onSubmit={event => {
          event.preventDefault()
          void runSearch(query)
        }}
      >
        <input
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder="搜索电影或剧集"
          aria-label="搜索影视"
        />
        <button className="primary" type="submit" disabled={!query.trim()}>
          {mode === 'loading' ? '搜索中' : '搜索'}
        </button>
      </form>
      <p className="discover-trust">本地优先 · 云端只存密文 · 密钥不上传 · 只属于你俩</p>

      {error && <p className={`discover-error${mode === 'local' ? ' is-warning' : ''}`}>{error}</p>}

      {mode === 'idle' && librarySlot}

      {mode === 'loading' && (
        <div className="catalog-section catalog-search-loading" role="status" aria-live="polite">
          <div className="catalog-trending-head">
            <div>
              <h3>正在搜索「{submitted}」</h3>
              <p>本机结果已经先列出来，远程目录继续加载。</p>
            </div>
            <span className="catalog-search-spinner" aria-hidden="true" />
          </div>
          <div className="catalog-grid" aria-hidden="true">
            {[0, 1, 2, 3].map(index => (
              <div className="catalog-skeleton-card" key={index}>
                <i className="catalog-skeleton-cover" />
                <div className="catalog-skeleton-body">
                  <i />
                  <i />
                  <i />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {mode === 'loading' && localResults.length > 0 && (
        <LocalFilmGrid films={localResults} onPlay={onPlay} title="本机片库先给你" />
      )}

      {(mode === 'idle' || searchEmpty) && trendingWithSources.length > 0 && (
        <div className="catalog-section catalog-trending" id="catalog-trending">
          <div className="catalog-trending-head">
            <div>
              <h3>热门电影</h3>
              <p>{searchEmpty ? '没搜到，就从热门里挑一部。' : '先从最近的热门里挑一部，点开就能选源。'}</p>
            </div>
            <div className="catalog-trending-actions">
              <span>{trendingLoading ? '刷新中' : `${trendingWithSources.length} 部`}</span>
              {trendingWithSources.length > 6 && (
                <button className="catalog-expand-link" type="button" onClick={() => setCatalogExpanded(value => !value)}>
                  {catalogExpanded ? '收起' : '全部'}
                </button>
              )}
            </div>
          </div>
          <div className="catalog-grid">
            {(catalogExpanded ? trendingWithSources : trendingWithSources.slice(0, 6)).map(item => (
              <CatalogResultCard
                key={item.id}
                item={item}
                onOpen={trigger => void openDetail(item, trigger)}
              />
            ))}
          </div>
        </div>
      )}

      {mode === 'idle' && !trendingLoading && trendingError && (
        <p className="discover-error is-warning">{trendingError}</p>
      )}

      {searchEmpty && (
        <div className="discover-empty" role="status">
          <strong>没有找到「{submitted}」</strong>
          <span>换中文名、英文名或原名再试；也可以从上面的目录里挑一部。</span>
        </div>
      )}

      <p className="catalog-attribution">元数据由 TMDB 提供；官方平台信息只作外部跳转，不构成站内播放源。</p>

      {mode === 'remote' && results.length > 0 && (
        <div className="catalog-grid">
          {results.map(item => (
            <CatalogResultCard
              key={item.id}
              item={item}
              onOpen={trigger => void openDetail(item, trigger)}
            />
          ))}
        </div>
      )}

      {mode !== 'loading' && localResults.length > 0 && (
        <LocalFilmGrid
          films={localResults}
          onPlay={onPlay}
          title={mode === 'local' ? '本机片库结果' : '没有远程结果，试试本机片库'}
        />
      )}

      {detail && (
        <CatalogDetailModal
          detail={detail}
          films={allFilms}
          onPlay={onPlay}
          onSaveFilm={onSaveFilm}
          onClose={closeDetail}
          status={detailStatus}
          detailError={detailError}
          onRetry={retryDetail}
        />
      )}

      {mode === 'local' && localResults.length === 0 && (
        <div className="discover-empty">
          <strong>本机也没有匹配的影片</strong>
          <span>先在「来源管理」添加你有权使用的播放源。</span>
        </div>
      )}
    </section>
  )
}
