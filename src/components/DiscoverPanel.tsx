import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Film, PlaybackSource } from '../lib/library'
import { inferSourceKind, sourcesOf } from '../lib/library'
import {
  attachLocalSources,
  catalogToFilm,
  findLocalFilm,
  tmdbImage,
  type CatalogDetail,
  type CatalogFilm,
} from '../lib/catalog'
import { getCatalogDetail, getDiscoverCatalog, getTrendingCatalog, searchCatalog, posterSrc, posterSrcSet, CatalogApiError } from '../lib/catalog-client'
import { isCmsApi, parseHttpUrl } from '../lib/sources'
import { lastLineOf } from '../lib/last-line'
import { warmSourceHosts } from '../lib/preconnect'
import { CmsSources } from './CmsSources'
import { DEMO_FILMS } from '../lib/library'

// 详情页深链：/m/tmdb-movie-123。可分享、可刷新、返回键行为正确。
// 只认我们自己生成的 id 形态，其他路径一律当首页，避免把垃圾路径当详情。
const DETAIL_PATH = /^\/m\/(tmdb-(?:movie|tv)-(\d+))\/?$/

function parseDetailPath(pathname: string): { id: string; tmdbId: number; mediaType: 'movie' | 'tv' } | null {
  const match = DETAIL_PATH.exec(pathname)
  if (!match) return null
  const tmdbId = Number(match[2])
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null
  const mediaType = match[1].includes('-movie-') ? 'movie' : 'tv'
  return { id: match[1], tmdbId, mediaType }
}

function detailPathOf(id: string): string {
  return `/m/${id}`
}

type Props = {
  films: Film[]
  onPlay: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
  librarySlot?: ReactNode
  /** 看过/已保存的片数，只用于在海报区头部给一个「继续看」跳转入口。 */
  recentCount?: number
  /**
   * 首页直接进房。房码输入框原来只藏在设置抽屉里，而房间页明写着「对方也可以在首页输入这 6 位房码进房」。
   * 返回 false 表示房码格式不对，由这里就地提示。
   */
  onJoinRoom?: (code: string) => boolean
}

/** 首次进入的那一行三步引导，只用一次；关掉或点过片就不再出现。 */
const FIRST_HINT_KEY = 'only-us-first-hint-v1'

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

/**
 * 首页整屏大图轮播：参照影牛的逻辑——影片本身就是首页，片名、简介和操作压在剧照上。
 * 只挂载“当前 + 下一张”，其余等轮到前再取，首屏不多拉图；用户点过之后不再自动轮播。
 */
function HeroCarousel({
  items,
  onOpen,
  inert,
}: {
  items: CatalogFilm[]
  onOpen: (item: CatalogFilm) => void
  /** 详情打开时把 hero 从可点/可聚焦/读屏里摘掉，避免同文案 CTA 留两层 */
  inert?: boolean
}) {
  const count = items.length
  // cursor.prev 只留一张做淡出，下一张等当前这张加载完再取——首屏只下载一张剧照。
  const [cursor, setCursor] = useState({ index: 0, prev: -1 })
  const [nextReady, setNextReady] = useState(false)
  const primedRef = useRef(false)
  const [paused, setPaused] = useState(false)
  const [manual, setManual] = useState(false)
  const index = cursor.index
  const reduceMotion = useMemo(
    () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
    [],
  )

  useEffect(() => {
    if (paused || manual || reduceMotion || count < 2) return
    const timer = window.setInterval(
      () => setCursor(prev => ({ index: (prev.index + 1) % count, prev: prev.index })),
      7000,
    )
    return () => window.clearInterval(timer)
  }, [paused, manual, reduceMotion, count])

  const current = items[index] ?? items[0]
  if (!current) return null
  const mounted = Array.from(
    new Set(
      [cursor.prev, index, nextReady && count > 1 ? (index + 1) % count : -1].filter(position => position >= 0 && position < count),
    ),
  )
  const typeLabel = current.mediaType === 'tv' ? '剧集' : '电影'
  const rating =
    typeof current.voteAverage === 'number' && current.voteAverage > 0 ? current.voteAverage.toFixed(1) : null
  const meta = [current.year, current.genres?.slice(0, 3).join(' / ')].filter(Boolean).join(' · ')
  // 当前这张解码完成后，隔一会儿再把下一张取回来：换片时不空白，首屏也不多等一张大图。
  const primeNext = () => {
    if (primedRef.current) return
    primedRef.current = true
    window.setTimeout(() => setNextReady(true), 900)
  }
  const jump = (next: number) => {
    setManual(true)
    setCursor(prev => ({ index: ((next % count) + count) % count, prev: prev.index }))
  }

  return (
    <section
      className="hero"
      aria-roledescription="carousel"
      aria-label="热门电影"
      inert={inert || undefined}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      {mounted.map(position => {
        const item = items[position]
        const image = item.backdrop ?? item.poster
        return (
          <img
            key={item.id}
            className={`hero-bg${position === index ? ' is-active' : ''}`}
            src={posterSrc(image, 'w1280')}
            srcSet={`${posterSrc(image, 'w780')} 780w, ${posterSrc(image, 'w1280')} 1280w`}
            sizes="100vw"
            alt=""
            aria-hidden="true"
            decoding="async"
            onLoad={position === index ? primeNext : undefined}
          />
        )
      })}
      <div className="hero-shade" aria-hidden="true" />
      <div className="hero-inner">
        <div className="hero-copy" key={current.id}>
          <span className="hero-kicker">正在热播 · {typeLabel}</span>
          <h2 className="hero-title">{current.title}</h2>
          {(rating || meta) && (
            <p className="hero-meta">
              {rating && (
                <>
                  <span className="hero-rating">TMDB {rating}</span>
                  {meta && <span className="hero-meta-dot">·</span>}
                </>
              )}
              {meta}
            </p>
          )}
          {current.overview && <p className="hero-overview">{current.overview}</p>}
          <div className="hero-actions">
            <button className="hero-play" type="button" onClick={() => onOpen(current)}>
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <path d="M8 5.5v13l11-6.5z" fill="currentColor" />
              </svg>
              选片源，一起看
            </button>
            {count > 1 && (
              <button className="hero-round" type="button" aria-label="换一部" onClick={() => jump(index + 1)}>
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 12h16M14 6l6 6-6 6" />
                </svg>
              </button>
            )}
          </div>
        </div>
        {count > 1 && (
          <div className="hero-dots">
            {items.map((item, position) => (
              <button
                key={item.id}
                type="button"
                className={`hero-dot${position === index ? ' is-active' : ''}`}
                aria-label={`第 ${position + 1} 部：${item.title}`}
                aria-current={position === index || undefined}
                onClick={() => jump(position)}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  )
}

function CatalogResultCard({
  item,
  index = 0,
  onOpen,
}: {
  item: CatalogFilm
  index?: number
  onOpen: (trigger?: HTMLButtonElement) => void
}) {
  const local = item.localSources && item.localSources.length > 0
  const [posterBroken, setPosterBroken] = useState(false)
  return (
    <article
      className={`catalog-card${local ? ' has-source' : ''}`}
      style={{ ['--i' as string]: Math.min(index, 11) }}
    >
      <button
        className="catalog-cover catalog-open"
        type="button"
        onClick={event => onOpen(event.currentTarget)}
        aria-label={`查看 ${item.title}`}
      >
        {item.poster && !posterBroken ? (
          <img
            src={posterSrc(item.poster)}
            srcSet={posterSrcSet(item.poster, ['w342', 'w500', 'w780'])}
            sizes="(max-width: 640px) 46vw, (max-width: 900px) 30vw, 250px"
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
        <span className="catalog-cover-shade" aria-hidden="true" />
        <span className="catalog-cover-cta" aria-hidden="true">{local ? '选源' : '查看'}</span>
      </button>
      {/* 标题保留鼠标可点，但不进 Tab 序：一张卡只留封面一个焦点，键盘 20 张就够，不用按 40 次 */}
      <button className="catalog-title" type="button" tabIndex={-1} onClick={event => onOpen(event.currentTarget)}>
        {item.title}
      </button>
      <p className="catalog-sub">
        {[item.year, item.mediaType === 'tv' ? '剧集' : '电影'].filter(Boolean).join(' · ')}
        {local && <span className="catalog-source has-source">本机有源</span>}
      </p>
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
  // 采集站只回预告片时，顶部大按钮不能再写「选片源，一起看」——点下去只会拿到一条 2 分钟预告。
  const [catalogTrailerOnly, setCatalogTrailerOnly] = useState(false)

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

  const sortedLocal = sortedSources(localSources)
  // 上次在这台设备真出过帧的线路优先，剩下的才按健康/画质排序。
  const rememberedLine = local ? lastLineOf(local.id) : null
  const primarySource =
    (rememberedLine ? sortedLocal.find(source => source.id === rememberedLine) : undefined) ?? sortedLocal[0]
  const sourceAnchorRef = useRef<HTMLDivElement>(null)
  // 顶部大按钮和片源区那颗真按钮之间只隔一次点击：没有本地片源时直接顶上真按钮，
  // 别再让用户「点一下 → 页面滚一下 → 再点一次」。
  const cmsGoRef = useRef<HTMLButtonElement | null>(null)
  const jumpToSources = () => sourceAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  // 固定引用，CmsSources 的同步 effect 才不会每次渲染都重跑。
  const handleCatalogState = useCallback((next: { trailerOnly: boolean }) => {
    setCatalogTrailerOnly(next.trailerOnly)
  }, [])
  const score = typeof detail.voteAverage === 'number' && detail.voteAverage > 0 ? detail.voteAverage : 0

  return (
    <section className="dt">
      <div className="dt-hero">
        {detail.backdrop && (
          <img
            className="dt-hero-img"
            src={posterSrc(detail.backdrop, 'w1280')}
            srcSet={posterSrcSet(detail.backdrop, ['w780', 'w1280'])}
            sizes="100vw"
            alt=""
            decoding="async"
            fetchPriority="high"
          />
        )}
        <div className="dt-hero-fade" aria-hidden="true" />
        <div className="dt-hero-inner">
          <p className="dt-kicker">{detail.mediaType === 'tv' ? '剧集' : '电影'} · TMDB</p>
          <h1 className="dt-title">{detail.title}</h1>
          {detail.originalTitle && detail.originalTitle !== detail.title && (
            <p className="dt-original">{detail.originalTitle}</p>
          )}
          <p className="dt-meta">
            {score > 0 && <span className="dt-score">TMDB {score.toFixed(1)}</span>}
            {detail.year ? <span>{detail.year}</span> : null}
            {detail.genres?.length ? <span>{detail.genres.slice(0, 3).join(' / ')}</span> : null}
            {detail.runtime ? <span>{detail.runtime} 分钟</span> : null}
            {localSources.length > 0 ? <span>{localSources.length} 个本机片源</span> : null}
          </p>
          <div className="dt-actions">
            <button
              className="dt-play"
              type="button"
              onClick={() => {
                if (primarySource) {
                  play(primarySource)
                  return
                }
                // 在线片源已经在下面备好了：一次点击直接开局。
                const go = cmsGoRef.current
                if (go && !go.disabled) {
                  go.click()
                  return
                }
                // 源还在路上或这条线路没地址：滚下去，让人看见「正在打开 / 暂无片源」的真实状态。
                jumpToSources()
              }}
            >
              <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
                <path d="M7.6 4.6 19.4 12 7.6 19.4z" fill="currentColor" />
              </svg>
              {primarySource ? '和 TA 一起看' : catalogTrailerOnly ? '看预告片 · 一起看' : '选片源，一起看'}
            </button>
          </div>
          {detail.overview && <p className="dt-overview">{detail.overview}</p>}
        </div>
      </div>

      <div className="dt-body">
        <div className="dt-main" ref={sourceAnchorRef}>
          <CmsSources
            title={detail.title}
            year={detail.year}
            onPlay={onPlay}
            onSaveFilm={onSaveFilm}
            onCatalogState={handleCatalogState}
            goButtonRef={cmsGoRef}
          />

          {localSources.length > 0 && (
            <>
              <div className="catalog-source-head dt-source-head">
                <div>
                  <h3>本机片源</h3>
                </div>
                <span className="catalog-source-count">{localSources.length} 个</span>
              </div>
              <div className="catalog-source-list">
                {sortedLocal.map(source => (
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
            </>
          )}

          <details className="catalog-source-compose">
            <summary>{localSources.length > 0 ? '手动添加另一个播放源' : '手动添加播放源'}</summary>
            <p className="catalog-hint">MP4 / HLS 直链。保存后会直接建房开始播放。</p>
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

        <aside className="dt-aside">
          <h4>信息</h4>
          <dl className="dt-facts">
            {detail.director ? (
              <div>
                <dt>导演</dt>
                <dd>{detail.director}</dd>
              </div>
            ) : null}
            <div>
              <dt>类型</dt>
              <dd>{detail.mediaType === 'tv' ? '剧集' : '电影'}</dd>
            </div>
            {detail.runtime ? (
              <div>
                <dt>片长</dt>
                <dd>{detail.runtime} 分钟</dd>
              </div>
            ) : null}
            {detail.genres?.length ? (
              <div>
                <dt>题材</dt>
                <dd>{detail.genres.join(' / ')}</dd>
              </div>
            ) : null}
            {detail.seasons && detail.seasons.length > 0 ? (
              <div>
                <dt>季</dt>
                <dd>{detail.seasons.filter(season => season.seasonNumber > 0).length} 季</dd>
              </div>
            ) : null}
          </dl>

          {detail.cast && detail.cast.length > 0 && (
            <div className="dt-cast">
              <h4>主演</h4>
              <div className="dt-cast-list">
                {detail.cast.slice(0, 6).map(member => (
                  <div className="dt-cast-member" key={member.id}>
                    {member.profile ? (
                      <img
                        src={posterSrc(tmdbImage(member.profile, 'w185'))}
                        width={185}
                        height={278}
                        alt=""
                        loading="lazy"
                        decoding="async"
                      />
                    ) : (
                      <span className="dt-cast-fallback">{member.name.slice(0, 1)}</span>
                    )}
                    <strong>{member.name}</strong>
                    {member.character && <em>{member.character}</em>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {detail.availability && detail.availability.length > 0 && (
            <div className="dt-offers">
              <h4>官方观看平台</h4>
              <p className="catalog-hint">只作平台信息，不会当作站内播放源。</p>
              <div className="catalog-offers">
                {detail.availability.map(offer =>
                  offer.url ? (
                    <a
                      className="catalog-offer"
                      href={offer.url}
                      key={`${offer.providerId}-${offer.offerType}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {offer.logo && <img src={posterSrc(tmdbImage(offer.logo, 'w342'))} alt="" loading="lazy" decoding="async" />}
                      <span>{offer.providerName}</span>
                      <em>{offerLabel(offer.offerType)}</em>
                    </a>
                  ) : (
                    <span className="catalog-offer" key={`${offer.providerId}-${offer.offerType}`}>
                      {offer.logo && <img src={posterSrc(tmdbImage(offer.logo, 'w342'))} alt="" loading="lazy" decoding="async" />}
                      <span>{offer.providerName}</span>
                      <em>{offerLabel(offer.offerType)}</em>
                    </span>
                  ),
                )}
              </div>
            </div>
          )}
        </aside>
      </div>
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
  const dialogRef = useRef<HTMLDivElement>(null)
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
    <div className="dt-page" role="dialog" aria-modal="true" aria-label={`${detail.title} 详情`} ref={dialogRef} tabIndex={-1}>
      <header className="dt-topbar">
        <button className="dt-back" type="button" onClick={onClose} aria-label="返回首页">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M15 5 8 12l7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          返回
        </button>
        <span className="dt-brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" width="14" height="14">
              <rect x="4" y="7" width="18" height="13" rx="3" fill="currentColor" opacity=".9" />
              <rect x="20" y="13" width="8" height="12" rx="3" fill="currentColor" opacity=".55" />
              <circle cx="9" cy="13.5" r="1.6" fill="#0a0b10" />
              <circle cx="17" cy="13.5" r="1.6" fill="#0a0b10" />
            </svg>
          </span>
          一起看
        </span>
      </header>

      <div className="dt-page-body" aria-busy={status === 'loading'}>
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
        <CatalogDetailPanel detail={detail} films={films} onPlay={onPlay} onSaveFilm={onSaveFilm} />
      </div>
    </div>,
    document.body,
  )
}

// 首页分类：「全部」回到周热门，其余走 TMDB discover；标签必须命中后端白名单类型名。
const GENRE_TAGS = ['全部', '动作', '喜剧', '科幻', '剧情', '爱情', '悬疑', '动画', '奇幻', '冒险']

export function DiscoverPanel({ films, onPlay, onSaveFilm, librarySlot, recentCount = 0, onJoinRoom }: Props) {
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [mode, setMode] = useState<SearchMode>('idle')
  const [results, setResults] = useState<CatalogFilm[]>([])
  const [localResults, setLocalResults] = useState<Film[]>([])
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<CatalogDetail | null>(null)
  const [detailStatus, setDetailStatus] = useState<'loading' | 'ready' | 'error'>('ready')
  const [detailError, setDetailError] = useState('')
  // 深链冷启动：/m/:id 直接进，先把资料拉回来再开页，期间给一屏加载态。
  const [deepLoading, setDeepLoading] = useState(false)
  const [deepError, setDeepError] = useState('')
  const [trending, setTrendingRaw] = useState<CatalogFilm[]>([])
  const [trendingLoading, setTrendingLoading] = useState(false)
  const [trendingError, setTrendingError] = useState('')
  const [activeGenre, setActiveGenre] = useState('全部')
  const [discover, setDiscover] = useState<CatalogFilm[]>([])
  const [discoverLoading, setDiscoverLoading] = useState(false)
  const [discoverError, setDiscoverError] = useState('')
  const [catalogExpanded, setCatalogExpanded] = useState(false)
  // 手机两列时 20 部要滑十行：默认只渲染 6 张，省流量也不让人滑到烦
  const [isNarrow, setIsNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches)
  // 首页进房：默认收起成一个轻量入口，点开才是 6 位输入。不占首屏，也不逼人翻设置。
  const [joinOpen, setJoinOpen] = useState(false)
  const [joinCode, setJoinCode] = useState('')
  const [joinError, setJoinError] = useState('')
  const [firstHint, setFirstHint] = useState(false)
  const joinInputRef = useRef<HTMLInputElement | null>(null)
  const detailReturnFocus = useRef<HTMLElement | null>(null)
  const pendingFocusRef = useRef<HTMLElement | null>(null)
  const detailCacheRef = useRef(new Map<string, CatalogDetail>())
  const detailAbortRef = useRef<AbortController | null>(null)
  const detailRequestIdRef = useRef(0)
  const searchAbortRef = useRef<AbortController | null>(null)
  const searchRequestIdRef = useRef(0)
  const discoverAbortRef = useRef<AbortController | null>(null)
  const discoverRequestIdRef = useRef(0)

  useEffect(() => {
    return () => {
      detailAbortRef.current?.abort()
      searchAbortRef.current?.abort()
      discoverAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px)')
    const onChange = () => setIsNarrow(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  // 首次进入给一次三步说明。老用户有「继续看」，新用户什么都没有——这一行补的就是这个缺口。
  useEffect(() => {
    try {
      if (!window.localStorage.getItem(FIRST_HINT_KEY)) setFirstHint(true)
    } catch {
      // 隐私模式禁用存储：宁可这次多显示一次引导，也不要因为读写失败把首页打挂。
      setFirstHint(true)
    }
  }, [])

  const dismissFirstHint = () => {
    setFirstHint(false)
    try {
      window.localStorage.setItem(FIRST_HINT_KEY, '1')
    } catch {
      /* 存不下就算了，本次会话内已经关掉 */
    }
  }

  // 引导条是浮层：4.6 秒自己收，且不写 localStorage（没看到的人下次还能看到）；点「知道了」才算永不再现。
  useEffect(() => {
    if (!firstHint) return
    const timer = window.setTimeout(() => setFirstHint(false), 4600)
    return () => window.clearTimeout(timer)
  }, [firstHint])

  const submitJoin = (event?: FormEvent) => {
    event?.preventDefault()
    if (!onJoinRoom) return
    if (onJoinRoom(joinCode)) {
      setJoinOpen(false)
      setJoinCode('')
      setJoinError('')
      return
    }
    setJoinError('房码是 6 位字母或数字')
  }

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
  const discoverWithSources = useMemo(
    () => discover.map(item => attachLocalSources(item, allFilms)),
    [discover, allFilms],
  )
  const isAllGenre = activeGenre === '全部'
  const railItems = isAllGenre ? trendingWithSources : discoverWithSources
  const gridLimit = isNarrow && !catalogExpanded ? 6 : railItems.length
  const gridItems = railItems.slice(0, gridLimit)

  const selectGenre = async (genre: string) => {
    if (genre === activeGenre) return
    // 换类型后卡片数会变，页面高度骤缩会把视线甩走；先把海报区锚在视口上沿再换
    const anchor = document.querySelector('.catalog-trending')
    if (anchor) {
      const top = anchor.getBoundingClientRect().top + window.scrollY - 96
      if (window.scrollY > top + 40) window.scrollTo({ top, behavior: 'smooth' })
    }
    setActiveGenre(genre)
    setCatalogExpanded(false)
    if (genre === '全部') return

    discoverAbortRef.current?.abort()
    const controller = new AbortController()
    discoverAbortRef.current = controller
    const requestId = ++discoverRequestIdRef.current
    setDiscoverLoading(true)
    setDiscoverError('')
    try {
      const response = await getDiscoverCatalog(genre, { language: 'zh-CN', signal: controller.signal })
      if (requestId !== discoverRequestIdRef.current || controller.signal.aborted) return
      setDiscover(response.results)
    } catch (err) {
      if (requestId !== discoverRequestIdRef.current || controller.signal.aborted) return
      setDiscover([])
      setDiscoverError(
        err instanceof CatalogApiError && err.code === 'provider_not_configured'
          ? 'TMDB 未配置，类型目录暂不可用。'
          : err instanceof Error ? err.message : '该类型加载失败',
      )
    } finally {
      if (!controller.signal.aborted) setDiscoverLoading(false)
      if (discoverAbortRef.current === controller) discoverAbortRef.current = null
    }
  }

  // 大图首页优先用“有剧照、有简介”的片，画面和文字才都完整；都不全时再用原顺序。
  const heroItems = useMemo(() => {
    const complete = trendingWithSources.filter(item => item.backdrop && item.overview)
    return (complete.length > 0 ? complete : trendingWithSources).slice(0, 5)
  }, [trendingWithSources])
  const searchEmpty =
    mode === 'remote' && results.length === 0 && localResults.length === 0

  // 手机按下搜索：先主动收键盘，再把页面滚到结果起始处，键盘不会压住刚出来的结果。
  const submitSearch = async () => {
    const text = query.trim()
    if (!text) return
    const mobile = window.matchMedia('(max-width: 640px)').matches
    if (mobile) {
      ;(document.activeElement as HTMLElement | null)?.blur()
      window.requestAnimationFrame(() => {
        const anchor = document.querySelector('.discover-toolbar')
        if (!anchor) return
        // 顶部导航是浮层：滚到它下面，别把刚搜的词藏进导航底下。
        const navHeight = document.querySelector('.nav')?.getBoundingClientRect().height ?? 72
        const top = anchor.getBoundingClientRect().top + window.scrollY - navHeight - 8
        window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
      })
    }
    await runSearch(text)
  }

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

  // 地址栏同步：进详情写 /m/:id，退出回到 /（保留 ?room=，房间链接不能破）。
  const pushDetailUrl = (id: string) => {
    const next = detailPathOf(id) + window.location.search
    if (window.location.pathname + window.location.search === next) return
    window.history.pushState({ film: id }, '', next)
  }

  const restoreListUrl = () => {
    if (!parseDetailPath(window.location.pathname)) return
    window.history.replaceState(window.history.state, '', `/${window.location.search}`)
  }

  const openDetailById = async (tmdbId: number, mediaType: 'movie' | 'tv') => {
    const cacheKey = `${mediaType}:${tmdbId}:zh-CN`
    const cached = detailCacheRef.current.get(cacheKey)
    if (cached) {
      setDetail(attachLocalSources(cached, allFilms))
      setDetailStatus('ready')
      setDeepError('')
      return
    }
    detailAbortRef.current?.abort()
    const controller = new AbortController()
    detailAbortRef.current = controller
    const requestId = ++detailRequestIdRef.current
    setDeepLoading(true)
    setDeepError('')
    setDetailStatus('loading')
    try {
      const data = await getCatalogDetail(tmdbId, mediaType, { language: 'zh-CN', signal: controller.signal })
      if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return
      detailCacheRef.current.set(cacheKey, data)
      setDetail(attachLocalSources(data, allFilms))
      setDetailStatus('ready')
    } catch (err) {
      if (requestId !== detailRequestIdRef.current || controller.signal.aborted) return
      setDeepError(
        err instanceof CatalogApiError && err.status === 404
          ? '这部片在片库里找不到了，可能已下架。'
          : err instanceof Error ? err.message : '影片详情加载失败',
      )
      setDetailStatus('error')
    } finally {
      if (detailAbortRef.current === controller) detailAbortRef.current = null
      if (requestId === detailRequestIdRef.current) setDeepLoading(false)
    }
  }

  // 深链冷启动 + 返回键：URL 里没有 /m/ 就关掉详情，不写 history。
  useEffect(() => {
    const parsed = parseDetailPath(window.location.pathname)
    if (parsed) void openDetailById(parsed.tmdbId, parsed.mediaType)
    const onPopState = () => {
      if (parseDetailPath(window.location.pathname)) return
      detailAbortRef.current?.abort()
      detailAbortRef.current = null
      detailRequestIdRef.current += 1
      setDetail(null)
      setDetailStatus('ready')
      setDeepLoading(false)
      setDeepError('')
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const openDetail = async (item: CatalogFilm, trigger?: HTMLButtonElement) => {
    const knownType = item.mediaType === 'movie' || item.mediaType === 'tv' ? item.mediaType : null
    // 没有合法 TMDB 身份（CMS 片、人物脏数据）就别去请求详情接口——它只认 movie/tv，
    // 注定 400。直接开本地详情，让用户选线路或填地址进房。
    if (!knownType || !Number.isFinite(item.tmdbId) || item.tmdbId <= 0) {
      if (trigger) detailReturnFocus.current = trigger
      detailAbortRef.current?.abort()
      detailAbortRef.current = null
      detailRequestIdRef.current += 1
      setDetailError('')
      setDetail(
        attachLocalSources(
          { ...item, sourceNote: '这部片没有 TMDB 资料，直接选线路或填播放地址进房。' },
          allFilms,
        ),
      )
      setDetailStatus('ready')
      return
    }
    if (trigger) detailReturnFocus.current = trigger
    pushDetailUrl(item.id)
    const cacheKey = `${knownType}:${item.tmdbId}:zh-CN`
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
      const data = await getCatalogDetail(item.tmdbId, knownType, { language: 'zh-CN', signal: controller.signal })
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

  // 详情页开到哪条源，就把那台片源服务器提前连上：用户读简介的这几秒足够完成 DNS/TCP/TLS，
  // 点「一起看」进房时少一到两个往返。只连已选定的源，不发探测。
  useEffect(() => {
    if (!detail) return
    const withSources = detail as CatalogDetail & { url?: string; localSources?: PlaybackSource[] }
    warmSourceHosts([withSources.url, ...(withSources.localSources ?? []).map(s => s.url)])
  }, [detail])

  const closeDetail = () => {
    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    detailRequestIdRef.current += 1
    const returnFocus = detailReturnFocus.current
    pendingFocusRef.current = returnFocus
    restoreListUrl()
    setDetail(null)
    setDetailStatus('ready')
    setDetailError('')
    setDeepLoading(false)
    setDeepError('')
  }

  const retryDetail = () => {
    if (detail) void openDetail(detail)
  }

  return (
    <section className={`discover-panel${mode === 'idle' ? '' : ' is-searching'}`} id="discover" aria-label="影视搜索">
      {mode === 'idle' && trendingWithSources.length === 0 && trendingLoading && (
        <div className="hero hero-skeleton" aria-hidden="true" />
      )}
      {mode === 'idle' && trendingWithSources.length > 0 && (
        <HeroCarousel
          items={heroItems}
          onOpen={item => void openDetail(item)}
          inert={Boolean(detail) || deepLoading}
        />
      )}

      <div className="discover-toolbar">
        <div className="discover-head">
          <h1>
            <span className="head-desktop">一个房码，两台设备，同一部片。</span>
            <span className="head-mobile">一个房码，两台设备</span>
          </h1>
        </div>
        <div className="discover-search">
          <form
            className="discover-form"
            onSubmit={event => {
              event.preventDefault()
              void submitSearch()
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

          {/* 进房挂在搜索行下面：手机端整块 discover-head 是 display:none，塞不进去。
              这条也补上了房间页那句「在首页输入这 6 位房码进房」的实现。 */}
          {onJoinRoom &&
            (joinOpen ? (
              <form className="join-form" onSubmit={submitJoin}>
                <input
                  ref={joinInputRef}
                  value={joinCode}
                  onChange={event => {
                    setJoinCode(event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))
                    setJoinError('')
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Escape') {
                      setJoinOpen(false)
                      setJoinError('')
                    }
                  }}
                  autoFocus
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  maxLength={6}
                  placeholder="6 位房码"
                  aria-label="输入房码进房"
                  aria-invalid={Boolean(joinError)}
                />
                <button type="submit" className="join-submit" disabled={joinCode.length !== 6}>
                  进房
                </button>
                <button
                  type="button"
                  className="join-cancel"
                  onClick={() => {
                    setJoinOpen(false)
                    setJoinError('')
                  }}
                >
                  取消
                </button>
                {joinError ? <span className="join-error" role="alert">{joinError}</span> : null}
              </form>
            ) : (
              <button className="join-entry" type="button" onClick={() => setJoinOpen(true)}>
                TA 给了房码？
                <em>直接进房</em>
              </button>
            ))}
        </div>
      </div>

      {mode === 'idle' && (
        <div className="genre-chips" role="group" aria-label="影片类型">
          {GENRE_TAGS.map(tag => (
            <button
              key={tag}
              type="button"
              className={`genre-chip${activeGenre === tag ? ' is-active' : ''}`}
              aria-pressed={activeGenre === tag}
              onClick={() => void selectGenre(tag)}
            >
              {tag}
            </button>
          ))}
        </div>
      )}

      {mode === 'idle' && firstHint && (
        <div className="first-hint" role="note">
          <ol>
            <li>挑一部片</li>
            <li>拿到 6 位房码</li>
            <li>发给 TA，两边同一秒开始</li>
          </ol>
          <button type="button" className="first-hint-close" onClick={dismissFirstHint} aria-label="不再显示这条提示">
            知道了
          </button>
        </div>
      )}

      {error && <p className={`discover-error${mode === 'local' ? ' is-warning' : ''}`}>{error}</p>}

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

      {(mode === 'idle' || searchEmpty) && railItems.length > 0 && (
        <div className="catalog-section catalog-trending" id="catalog-trending">
          <div className="catalog-trending-head">
            <div className="catalog-trending-title">
              <h3>{isAllGenre ? '热门电影' : `「${activeGenre}」电影`}</h3>
              {searchEmpty && <p>没搜到，就从热门里挑一部。</p>}
            </div>
            <div className="catalog-trending-actions">
              {recentCount > 0 && (
                <button
                  className="catalog-recent-link"
                  type="button"
                  onClick={() => document.getElementById('recent')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                >
                  继续看 {recentCount}
                </button>
              )}
              <span>
                {!isAllGenre && discoverLoading
                  ? '加载中'
                  : isAllGenre && trendingLoading
                    ? '刷新中'
                    : `${railItems.length} 部`}
              </span>
            </div>
          </div>
          <div
            key={isAllGenre ? 'all' : activeGenre}
            className={catalogExpanded ? 'catalog-grid' : 'catalog-grid is-rail'}
          >
            {gridItems.map((item, index) => (
              <CatalogResultCard
                key={item.id}
                item={item}
                index={index}
                onOpen={trigger => void openDetail(item, trigger)}
              />
            ))}
          </div>
          {/* 手机看完 6 张就地给一个「全部」，比挤在标题行右侧顺手 */}
          {isNarrow && (
            <button
              className="catalog-more-btn"
              type="button"
              aria-expanded={catalogExpanded}
              onClick={() => setCatalogExpanded(value => !value)}
            >
              {catalogExpanded ? '收起' : `查看全部 ${railItems.length} 部`}
            </button>
          )}
        </div>
      )}

      {mode === 'idle' && !isAllGenre && discoverLoading && railItems.length === 0 && (
        <div className="catalog-section catalog-search-loading" role="status" aria-live="polite">
          <div className="catalog-trending-head">
            <div>
              <h3>正在找「{activeGenre}」片</h3>
              <p>按热度排序，稍等。</p>
            </div>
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

      {mode === 'idle' && !isAllGenre && !discoverLoading && discoverError && (
        <p className="discover-error is-warning">{discoverError}</p>
      )}

      {mode === 'idle' && !trendingLoading && trendingError && (
        <p className="discover-error is-warning">{trendingError}</p>
      )}

      {/* 继续看放到海报墙之后：首屏纯给 hero、类型和海报，历史只当第二屏的快捷入口。 */}
      {mode === 'idle' && librarySlot}

      {searchEmpty && (
        <div className="discover-empty" role="status">
          <strong>没有找到「{submitted}」</strong>
          <span>换中文名、英文名或原名再试；也可以从上面的目录里挑一部。</span>
        </div>
      )}

      {mode === 'remote' && results.length > 0 && (
        <div className="catalog-grid">
          {results.map((item, index) => (
            <CatalogResultCard
              key={item.id}
              item={item}
              index={index}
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
          onPlay={(film, source) => {
            // 从详情直接开播：先把地址栏还原成首页，进房时才不会写成 /m/x?room=…
            restoreListUrl()
            onPlay(film, source)
          }}
          onSaveFilm={onSaveFilm}
          onClose={closeDetail}
          status={detailStatus}
          detailError={detailError}
          onRetry={retryDetail}
        />
      )}

      {!detail && deepLoading && (
        <div className="dt-page dt-page-state" role="dialog" aria-modal="true" aria-label="正在打开影片详情">
          <header className="dt-topbar">
            <button className="dt-back" type="button" onClick={closeDetail} aria-label="返回首页">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <path d="M15 5 8 12l7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              返回
            </button>
          </header>
          <div className="dt-page-body">
            <div className="dt-deep-state" role="status">
              <i className="catalog-spinner" aria-hidden="true" />
              <strong>正在打开这部片…</strong>
              <span>第一次打开要拉一次资料，之后秒开。</span>
            </div>
          </div>
        </div>
      )}

      {!detail && !deepLoading && deepError && (
        <div className="dt-page dt-page-state" role="dialog" aria-modal="true" aria-label="影片详情打不开">
          <header className="dt-topbar">
            <button className="dt-back" type="button" onClick={closeDetail} aria-label="返回首页">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <path d="M15 5 8 12l7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              返回
            </button>
          </header>
          <div className="dt-page-body">
            <div className="dt-deep-state is-error" role="alert">
              <strong>这条链接打不开</strong>
              <span>{deepError}</span>
              <button type="button" className="dt-deep-home" onClick={closeDetail}>回首页挑片</button>
            </div>
          </div>
        </div>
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
