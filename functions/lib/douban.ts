/**
 * 豆瓣元数据（TMDB 之外的补充源）。
 *
 * 豆瓣没有公开 API，这里只读两个公开端点：
 * - movie.douban.com/j/subject_suggest   搜索建议，轻、快、字段少
 * - m.douban.com/rexxar/api/v2/movie/*   条目资料与热门短评
 *
 * 设计约束：豆瓣随时可能 403 / 改版 / 限流，所以任何失败都必须降级为空，
 * 绝不能把主搜索（TMDB）拖下水。调用方拿到空数组就当前端没这个源。
 */

export type DoubanSuggestion = {
  id: string
  title: string
  year?: string
  poster?: string
  /** 剧集集数；电影为空 */
  episode?: string
}

export type DoubanReview = {
  author: string
  rating?: number
  comment: string
  time?: string
}

export type DoubanSubject = {
  id: string
  title: string
  year?: string
  intro?: string
  rating?: number
  ratingCount?: number
  poster?: string
  genres?: string[]
  durations?: string[]
  release?: string
  url: string
  reviews: DoubanReview[]
}

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'

const FETCH_TIMEOUT = 6000

type RawSuggestion = {
  id?: string | number
  title?: string
  sub_title?: string
  year?: string
  img?: string
  episode?: string
  type?: string
}

type RawSubject = {
  id?: string | number
  title?: string
  year?: string
  intro?: string
  url?: string
  rating?: { value?: number; count?: number }
  pic?: { large?: string; normal?: string }
  genres?: string[]
  durations?: string[]
  pubdate?: string[]
}

type RawInterests = {
  interests?: Array<{
    comment?: string
    rating?: { value?: number }
    create_time?: string
    user?: { name?: string }
  }>
}

async function getJson<T>(url: string, referer: string): Promise<T | null> {
  try {
    const response = await fetch(url, {
      headers: {
        'user-agent': MOBILE_UA,
        referer,
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    })
    if (!response.ok) return null
    const text = await response.text()
    if (!text.trimStart().startsWith('{') && !text.trimStart().startsWith('[')) return null
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

/** 搜索建议（严格版）：上游失败返回 null，空结果返回 []；供首页识别区分“没收录”和“没查成”。 */
export async function suggestDoubanStrict(query: string): Promise<DoubanSuggestion[] | null> {
  const q = query.trim()
  if (!q) return []
  const raw = await getJson<RawSuggestion[]>(
    `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(q)}`,
    'https://movie.douban.com/',
  )
  if (!Array.isArray(raw)) return null
  return raw
    .filter(item => item && item.id && item.title && item.type !== 'celebrity' && item.type !== 'person')
    .slice(0, 6)
    .map(item => ({
      id: String(item.id),
      title: String(item.title),
      year: item.year || undefined,
      poster: item.img || undefined,
      episode: item.episode || undefined,
    }))
}

/** 搜索建议。只保留影视条目（豆瓣会混进人物/书籍）。 */
export async function suggestDouban(query: string): Promise<DoubanSuggestion[]> {
  return (await suggestDoubanStrict(query)) ?? []
}

/** 条目资料 + 热门短评。任意一半失败都返回能拿到的那部分。 */
export async function getDoubanSubject(id: string, reviewCount = 3): Promise<DoubanSubject | null> {
  if (!/^\d{4,12}$/.test(id)) return null
  const referer = `https://m.douban.com/movie/subject/${id}/`
  const count = Math.min(10, Math.max(0, Math.floor(reviewCount)))
  const [subject, interests] = await Promise.all([
    getJson<RawSubject>(`https://m.douban.com/rexxar/api/v2/movie/${id}`, referer),
    count > 0
      ? getJson<RawInterests>(
          `https://m.douban.com/rexxar/api/v2/movie/${id}/interests?count=${count}&order_by=hot`,
          referer,
        )
      : Promise.resolve(null),
  ])
  if (!subject || !subject.title) return null

  const reviews = (interests?.interests ?? [])
    .filter(item => Boolean(item?.comment && item.comment.trim()))
    .slice(0, count)
    .map(item => ({
      author: item.user?.name?.trim() || '豆瓣用户',
      rating: typeof item.rating?.value === 'number' ? item.rating.value : undefined,
      comment: String(item.comment).trim().slice(0, 220),
      time: item.create_time?.slice(0, 10),
    }))

  return {
    id: String(subject.id ?? id),
    title: subject.title,
    year: subject.year || undefined,
    intro: subject.intro?.trim() || undefined,
    rating: typeof subject.rating?.value === 'number' ? subject.rating.value : undefined,
    ratingCount: typeof subject.rating?.count === 'number' ? subject.rating.count : undefined,
    poster: subject.pic?.large || subject.pic?.normal || undefined,
    genres: Array.isArray(subject.genres) ? subject.genres.slice(0, 3) : undefined,
    durations: Array.isArray(subject.durations) ? subject.durations.slice(0, 1) : undefined,
    release: Array.isArray(subject.pubdate) ? subject.pubdate[0] : undefined,
    url: subject.url || `https://movie.douban.com/subject/${id}/`,
    reviews,
  }
}
