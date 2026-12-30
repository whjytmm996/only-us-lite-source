import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { Film, PlaybackSource } from '../lib/library'
import { getDoubanSubject, type DoubanSubject, type DoubanSuggestion } from '../lib/douban'
import { CmsSources } from './CmsSources'

/**
 * 豆瓣条目面板：TMDB 之外的兜底入口。
 *
 * 整条链路刻意只做三件事——给资料、给热评、把片名交给 CmsSources 找片源。
 * 不进 TMDB 详情、不写影片记录，免得两套 id 体系互相污染。
 */
export function DoubanPanel({
  item,
  onPlay,
  onSaveFilm,
  onClose,
}: {
  item: DoubanSuggestion
  onPlay: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
  onClose: () => void
}) {
  const [subject, setSubject] = useState<DoubanSubject | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const goButtonRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    // 面板每次打开都是新实例（父级按需挂载），不用在这里复位状态。
    void getDoubanSubject(item.id, { reviews: 4, signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return
        if (!data) {
          setStatus('error')
          return
        }
        setSubject(data)
        setStatus('ready')
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('error')
      })
    return () => controller.abort()
  }, [item.id])

  const title = subject?.title || item.title
  const year = subject?.year || item.year
  const poster = subject?.poster || item.poster
  const rating = subject?.rating

  return (
    <Dialog.Root open onOpenChange={next => { if (!next) onClose() }}>
      <Dialog.Portal>
        <Dialog.Content className="dt-page db-page" aria-label={`豆瓣条目 ${title}`}>
          <Dialog.Title className="sr-only">豆瓣条目 {title}</Dialog.Title>
          <Dialog.Description className="sr-only">豆瓣资料、热评与在线片源选择</Dialog.Description>
      <header className="dt-topbar">
        <button className="dt-back" type="button" onClick={onClose} aria-label="返回首页">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M15 5 8 12l7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          返回
        </button>
        <span className="db-source">豆瓣</span>
      </header>

      <div className="db-body">
        <section className="db-head">
          {poster ? (
            <img className="db-poster" src={poster} alt="" loading="eager" decoding="async" />
          ) : (
            <span className="db-poster db-poster-fallback">{title.slice(0, 1)}</span>
          )}
          <div className="db-info">
            <h1 className="db-title">{title}</h1>
            <p className="db-meta">
              {rating ? (
                <span className="db-score">
                  豆瓣 {rating.toFixed(1)}
                  {subject?.ratingCount ? <em>{(subject.ratingCount / 10000).toFixed(1)} 万人评</em> : null}
                </span>
              ) : null}
              {year ? <span>{year}</span> : null}
              {subject?.genres?.length ? <span>{subject.genres.join(' / ')}</span> : null}
              {subject?.durations?.[0] ? <span>{subject.durations[0]}</span> : null}
            </p>
            {status === 'loading' && <p className="db-intro is-muted">正在取豆瓣资料…</p>}
            {status === 'error' && <p className="db-intro is-muted">豆瓣资料暂时取不到，直接按片名找片源就行。</p>}
            {subject?.intro && <p className="db-intro">{subject.intro}</p>}
            {item.episode ? <p className="db-episode">共 {item.episode} 集</p> : null}
          </div>
        </section>

        <CmsSources
          title={title}
          year={year ? Number(year) : undefined}
          onPlay={onPlay}
          onSaveFilm={onSaveFilm}
          goButtonRef={goButtonRef}
        />

        {subject && subject.reviews.length > 0 && (
          <section className="db-reviews" aria-label="豆瓣热门短评">
            <div className="db-reviews-head">
              <h3>豆瓣热评</h3>
              <span>按有用排序 · 来自豆瓣</span>
            </div>
            <div className="db-review-list">
              {subject.reviews.map((review, index) => (
                <article className="db-review" key={`${review.author}-${index}`}>
                  <div className="db-review-top">
                    <strong>{review.author}</strong>
                    {typeof review.rating === 'number' && (
                      <span className="db-stars" aria-label={`${review.rating} 星`}>
                        {'★'.repeat(Math.max(0, Math.min(5, review.rating)))}
                        <em>{'★'.repeat(Math.max(0, 5 - Math.min(5, review.rating)))}</em>
                      </span>
                    )}
                    {review.time ? <time>{review.time}</time> : null}
                  </div>
                  <p>{review.comment}</p>
                </article>
              ))}
            </div>
          </section>
        )}

        <p className="db-footnote">
          豆瓣只提供资料与评论，不提供片源。播放仍需你添加有权使用的来源。
          {subject?.url ? (
            <a href={subject.url} target="_blank" rel="noreferrer noopener">
              在豆瓣打开
            </a>
          ) : null}
        </p>
      </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
