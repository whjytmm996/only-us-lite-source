import { useEffect, useMemo, useRef, useState } from 'react'
import type { Film, PlaybackSource } from '../lib/library'
import { buildCmsPlayable, cmsFilmId, searchCms, type CmsFilm, type CmsLine, type CmsSearchResponse } from '../lib/cms'
import type { PlaybackProgress } from '../lib/db'
import {
  episodeProbeTarget,
  isLineBad,
  isLineLocked,
  isLineWatermarked,
  lineHealthOf,
  noteLineResult,
  unlockLine,
  probeLine,
  setLineWatermarked,
  lineSpeedLabel,
  type LineSpeed,
} from '../lib/line-probe'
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
import { isLineBlocked, lineCleanlinessOf, lineTrustLabel, refreshLineCleanliness, registerLineSource, sourceKeyOfLineId, type LineCleanliness } from '../lib/line-cleanliness'
import { submitFeedback } from '../lib/feedback'
import { friendlyStorageError } from '../lib/user-error'
import { DERIVED_EPISODE_RE, EMPTY_LINE_META, buildLineEpisodeMeta, formatEpisodeNumber, formatMissingNumbers, missingNumbersForMeta, seriesEpisodeTotal, seriesPlayableEpisodeCount, type LineEpisodeMeta } from '../lib/episodes'
import {
  claimFilmLineProbe,
  filmLineTrustOf,
  hasFreshFirstFrameProbe,
  hasVerifiedFilmLine,
  isFilmLineCircuitBlocked,
  recordFilmLineFirstFrame,
  releaseFilmLineProbe,
  subscribeFilmTrust,
  syncFilmPlaybackHealth,
} from '../lib/playback-trust'
import { abortFirstFrameProbes, probeCmsFirstFrame } from '../lib/first-frame-probe'

type Props = {
  /** 详情页片名；聚合接口按这个名字查。 */
  title: string
  /** TMDB 年份，用来在同名条目里挑最接近的那一部。 */
  year?: number
  /** 本机观看进度：多集剧默认续看最近一集，没有进度才从第 1 集开始。 */
  progress?: PlaybackProgress[]
  onPlay: (film: Film, source?: PlaybackSource) => void
  /** 详情页「自己先看」：直通单人播放，不创建双人邀请流程。 */
  onPlaySolo?: (film: Film, source?: PlaybackSource) => void
  onSaveFilm: (film: Film) => Promise<Film>
  /** 把「只有预告片」「只有相近结果」这两个判断交给上层：详情页顶部的主按钮文案要跟真实内容一致。 */
  onCatalogState?: (state: {
    trailerOnly: boolean
    unmatchedCount: number
    allLinesFailed?: boolean
    recommendedLineName?: string
    recommendedLineClean?: boolean
    recommendedLineState?: LineCleanliness
    episodeCount?: number
    updateStatus?: string
  }) => void
  /** 详情页顶部那颗大按钮要能一键顶到这颗真按钮上，别再让人滚下去点第二次。 */
  goButtonRef?: React.RefObject<HTMLButtonElement | null>
  goSoloButtonRef?: React.RefObject<HTMLButtonElement | null>
}

function sourceGroupName(line: CmsLine): string {
  return line.sourceName?.trim() || '其他线路'
}

/** 采集站名字常有「360 资源」「360资源站」这种空格/后缀差异，归组时忽略掉。 */
function sourceGroupKey(line: CmsLine): string {
  return sourceGroupName(line).replace(/\s+/g, '').replace(/(资源站|资源)$/u, '') || '其他线路'
}

function matchLabel(film: CmsFilm, title: string): string {
  const score = cmsTitleMatch(film.name, title)
  return score === 3 ? '同名' : score > 0 ? '相近' : '不同名'
}

/** 采集站的 remarks 多数是「正片」这种废话，只有真画质标签才值得占一行位置。 */
function qualityLabel(remarks: string): string {
  const hit = /(2160p|1080p|720p|480p|4k|8k|hd|高清|超清|蓝光|原画)/i.exec(remarks)
  return hit ? hit[1].toUpperCase() : ''
}

/** 详情页里自动加载的在线播放源：进来就查，选好集数点一下就能看。 */
export function CmsSources({ title, year, progress, onPlay, onPlaySolo, onSaveFilm, onCatalogState, goButtonRef, goSoloButtonRef }: Props) {
  const cacheKey = cmsCacheKey(title, year)
  const [loading, setLoading] = useState(!getCachedCmsSearch(cacheKey))
  const [error, setError] = useState('')
  const [data, setData] = useState<CmsSearchResponse | null>(getCachedCmsSearch(cacheKey))
  const [filmKey, setFilmKey] = useState('')
  const [expandedCandidatesFor, setExpandedCandidatesFor] = useState<string | null>(null)
  const showAllCandidates = expandedCandidatesFor === title
  // 条目下拉默认只列同名/相近；不同名候选收进「更多候选」。18+ 候选不再过滤。
  const [expandedEntriesFor, setExpandedEntriesFor] = useState<string | null>(null)
  const showAllEntries = expandedEntriesFor === title
  const [lineId, setLineId] = useState('')
  // null = 没手选过：优先续看进度，否则第 1 集；手选（含「看最新集」）后保留，换片/换线清空重算。
  const [episodeChoice, setEpisodeChoice] = useState<number | null>(null)
  const [episodeGroup, setEpisodeGroup] = useState(0)
  const [episodeJump, setEpisodeJump] = useState('')
  const [episodeJumpNotice, setEpisodeJumpNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  // 同一采集站的线路折成一组：默认只看每组最快的一条，想看镜像线路再展开。
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})
  // 水印线路默认过滤掉；用户手动取消勾选才显示，方便核实或撤销标记。
  const [, refreshWatermark] = useState(0)
  // P0-3：详情页默认只露推荐 1 条 + 备选 2 条，其余收进「展开全部线路」。
  const [expandedLinesFor, setExpandedLinesFor] = useState<string | null>(null)
  const [watermarkNotice, setWatermarkNotice] = useState('')
  const [feedbackNotice, setFeedbackNotice] = useState('')
  const [checkpoint, setCheckpoint] = useState<'start' | 'mid' | 'end'>('start')
  // 线路速度：undefined=还没测出来，ok=false 是超时/拉不动。按片名分桶，换片天然失效。
  const [speedState, setSpeedState] = useState<{ film: string; map: Record<string, LineSpeed> }>({ film: '', map: {} })
  const speedsRef = useRef<Record<string, LineSpeed>>({})
  const userPickedRef = useRef(false)
  // 1.3.51：用户点开播就中断后台测速队列——冷门片 20-30 条线路，队列跑得比开播还久，
  // 会跟播放抢连接。已测出的结果照常记账，正在跑的直接放弃（不记失败）。
  const probeAbortRef = useRef<AbortController | null>(null)
  const [, setTrustTick] = useState(0)

  useEffect(() => subscribeFilmTrust(() => setTrustTick(value => value + 1)), [])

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

  useEffect(() => {
    void refreshLineCleanliness().then(() => refreshWatermark(value => value + 1))
  }, [])

  const rankedFilms = useMemo(() => (data ? rankCmsFilms(data.films, title, year) : []), [data, title, year])
  // 18+ 不再过滤：同名详情也能看到成人候选，保留 18+ 标识。
  const films = rankedFilms
  /** 名字对得上的候选（同档里预告片已排后）。一条都没有时不自动选中——宁可不播，也不播错片。 */
  const matched = useMemo(() => films.find(item => cmsTitleMatch(item.name, title) > 0) ?? null, [films, title])
  const picked = films.find(item => item.key === filmKey) ?? null
  const film = picked ?? matched
  const relevantFilms = useMemo(
    () => films.filter(item => cmsTitleMatch(item.name, title) > 0),
    [films, title],
  )
  const otherFilms = useMemo(() => films.filter(item => !relevantFilms.includes(item)), [films, relevantFilms])
  const entryFilms = useMemo(() => {
    const list = [...relevantFilms]
    // 当前已选条目（比如从「更多候选」里点进来的）始终保留，避免下拉值找不到对应项。
    if (film && !list.includes(film)) list.unshift(film)
    if (showAllEntries) {
      for (const item of otherFilms) {
        if (!list.includes(item)) list.push(item)
      }
    }
    return list
  }, [relevantFilms, otherFilms, film, showAllEntries])
  const speeds = useMemo(
    () => (speedState.film === (film?.key ?? '') ? speedState.map : {}),
    [speedState, film?.key],
  )
  // 先登记线路 → 源站名，源站级脏站名单（后台配置或本机标记）才能只凭 lineId 命中。
  const watermarkedIds = new Set<string>()
  if (film) {
    for (const item of film.lines) {
      registerLineSource(item.id, item.sourceName)
      if (isLineWatermarked(item.id)) watermarkedIds.add(item.id)
    }
  }
  const isDirtyLine = (item: { id: string; sourceName: string }) =>
    isLineWatermarked(item.id) || lineCleanlinessOf(item.id, item.sourceName, film?.name) === 'dirty'
  const allOrderedLines = useMemo(() => {
    if (!film) return []
    const available = film.lines.filter(item => !isLineBlocked(item.id))
    const position = new Map(available.map((item, index) => [item.id, index]))
    const dirtyOf = (item: { id: string; sourceName: string }) =>
      isLineWatermarked(item.id) || lineCleanlinessOf(item.id, item.sourceName, film?.name) === 'dirty'
    // 顺序固定：干净度 > 可播/历史状态 > 原始顺序；测速只更新耗时标签，不再把线路列表来回重排。
    return available.toSorted((a, b) => {
      const dirtyA = dirtyOf(a)
      const dirtyB = dirtyOf(b)
      if (dirtyA !== dirtyB) return dirtyA ? 1 : -1
      const verifiedA = !dirtyA && lineCleanlinessOf(a.id, a.sourceName, film?.name) === 'clean'
      const verifiedB = !dirtyB && lineCleanlinessOf(b.id, b.sourceName, film?.name) === 'clean'
      if (verifiedA !== verifiedB) return verifiedA ? -1 : 1
      const badA = isLineBad(a.id) || isLineLocked(a.id)
      const badB = isLineBad(b.id) || isLineLocked(b.id)
      if (badA !== badB) return badA ? 1 : -1
      return (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0)
    })
  }, [film, watermarkedIds])
  const cleanLines = allOrderedLines.filter(item => !isDirtyLine(item))
  const allLinesDirty = Boolean(film && allOrderedLines.length > 0 && cleanLines.length === 0)
  // 脏线不删：排序时放到干净线后面，默认折叠进「展开全部线路」，点开仍可主动选。
  const orderedLines = allOrderedLines
  // P0-2 稳定推荐：只从「已验证 + 未标水印 + 未封禁 + 未被健康账本判坏/锁定」的线路里，
  // 按条目原始顺序取第一条。不依赖瞬时测速回包，刷新/重开详情页不会跳线；无干净线时不给推荐。
  const verifiedCleanLines = film
    ? film.lines.filter(
        item =>
          !isLineBlocked(item.id) &&
          !watermarkedIds.has(item.id) &&
          !(film && isFilmLineCircuitBlocked(film.key, item.id)) &&
          lineCleanlinessOf(item.id, item.sourceName, film?.name) === 'clean',
      )
    : []
  // 1.9.18 默认线唯一规则：先挑近期真实播放成功（7 天内、之后无失败）里最快的；
  // 冷设备没有真实成功记录时，取本轮测速成功里最快的；测速前按固定顺序第一条（已验证干净优先）。
  // 候选人一律满足 未封禁 / 未锁 / 未坏 / 未水印，脏线永远不进默认位。
  const baseSelectableLines = film ? film.lines.filter(item => !isLineBlocked(item.id)) : []
  const originalOrder = new Map(baseSelectableLines.map((item, index) => [item.id, index]))
  const safePool = baseSelectableLines.filter(
    item =>
      !isDirtyLine(item) &&
      !(film && isFilmLineCircuitBlocked(film.key, item.id)),
  )
  const byOriginalOrder = (a: CmsLine, b: CmsLine) => (originalOrder.get(a.id) ?? 0) - (originalOrder.get(b.id) ?? 0)
  // 1.9.20 可播标签/默认线只认真实证据：本片 × 本线 72h 内 5 秒确认成功 > 本片冷启动主动拨测已出首帧。
  // 都还没有时仍保留固定回退（干净度 + 原始顺序），但标签显示「待验证」，不冒充可播。
  const filmVerifiedLines = film
    ? safePool
        .filter(item => hasVerifiedFilmLine(film.key, item.id))
        .sort((a, b) => {
          const ta = filmLineTrustOf(film.key, a.id)
          const tb = filmLineTrustOf(film.key, b.id)
          return ta.ms - tb.ms || byOriginalOrder(a, b)
        })
    : []
  const filmFirstFrameLines = film
    ? safePool
        .filter(item => hasFreshFirstFrameProbe(film.key, item.id))
        .sort((a, b) => filmLineTrustOf(film.key, a.id).firstFrameAt - filmLineTrustOf(film.key, b.id).firstFrameAt || byOriginalOrder(a, b))
    : []
  // 冷设备：等本轮测速全部落定才采用「最快成功线」，避免测速回包过程中推荐位/选中线来回跳；
  // 用户手动选线（lineId 已写）始终优先，不受这里影响。
  const probeCandidates = baseSelectableLines.filter(item => Boolean(item.episodes[0]?.url)).length
  const probeSettled = probeCandidates > 0 && Object.keys(speeds).length >= probeCandidates
  const measuredFastest = probeSettled
    ? safePool
        .filter(item => speeds[item.id]?.ok)
        .sort((a, b) => (speeds[a.id]?.ms ?? Number.MAX_SAFE_INTEGER) - (speeds[b.id]?.ms ?? Number.MAX_SAFE_INTEGER) || byOriginalOrder(a, b))
    : []
  const verifiedCleanLine = verifiedCleanLines[0]
  const preferredLine =
    filmVerifiedLines[0] ??
    filmFirstFrameLines[0] ??
    measuredFastest[0] ??
    verifiedCleanLine ??
    safePool[0] ??
    orderedLines.find(item => !isLineLocked(item.id) && !isLineBad(item.id)) ??
    orderedLines[0]
  // recommendedLine 仅表示「当前首推线路」；是否已验证由抽检状态单独渲染，不能再把未抽检线写成已验证。
  const recommendedLine = preferredLine && !isDirtyLine(preferredLine) ? preferredLine : undefined
  const recommendedLineId = preferredLine?.id ?? ''
  const line =
    orderedLines.find(item => item.id === lineId) ??
    preferredLine ??
    orderedLines[0]
  const episodes = line?.episodes ?? []
  // 集序治理：按真实集号排序与展示，预告/花絮/解说等衍生不进正片网格；默认续看，否则第 1 集。
  // 同一部片各线路集数可能不同（64/65/66 集），线路 chip 显示「本线/全剧」，详情头部统一用全剧最大集号。
  const lineMetaById = useMemo(() => {
    const map = new Map<string, LineEpisodeMeta>()
    if (film) for (const item of film.lines) map.set(item.id, buildLineEpisodeMeta(item))
    return map
  }, [film])
  const seriesEpisodeMax = useMemo(() => (film ? seriesEpisodeTotal(film.lines) : 0), [film])
  // 卡片/详情/选集/播放器统一读这一份「实际可播集数」：跨线路按真实集号取并集，缺集不算全量。
  const seriesEpisodeCount = useMemo(() => (film ? seriesPlayableEpisodeCount(film.lines) : 0), [film])
  const selectedMeta = line ? lineMetaById.get(line.id) ?? buildLineEpisodeMeta(line) : EMPTY_LINE_META
  const mainRows = selectedMeta.mainRows
  const selectedMissingNumbers = missingNumbersForMeta(selectedMeta, seriesEpisodeMax)
  const episodeCeiling = Math.max(1, selectedMeta.maxNumber, seriesEpisodeMax)
  const mainEpisodeIndices = mainRows.map(row => row.index)
  const extraEpisodeIndices = selectedMeta.extraRows.map(row => row.index)
  const firstEpisodeIndex = mainEpisodeIndices[0] ?? extraEpisodeIndices[0] ?? 0
  const latestEpisodeIndex = mainEpisodeIndices[mainEpisodeIndices.length - 1] ?? firstEpisodeIndex
  let resumeEpisode: { index: number; time: number; updatedAt: number } | null = null
  if (film && progress?.length) {
    const latestByFilm = new Map<string, PlaybackProgress>()
    for (const item of progress) {
      if (item.completed || !(item.duration > 0) || item.time < 3 || item.time >= item.duration - 5) continue
      const prev = latestByFilm.get(item.filmId)
      if (!prev || (Number(item.updatedAt) || 0) > (Number(prev.updatedAt) || 0)) latestByFilm.set(item.filmId, item)
    }
    for (const index of mainEpisodeIndices) {
      const episode = episodes[index]
      if (!episode) continue
      const hit = latestByFilm.get(cmsFilmId(film.key, episode.name))
      if (!hit) continue
      const stamp = Number(hit.updatedAt) || 0
      if (!resumeEpisode || stamp > resumeEpisode.updatedAt) {
        resumeEpisode = { index, time: hit.time, updatedAt: stamp }
      }
    }
  }
  const defaultEpisodeIndex = resumeEpisode?.index ?? firstEpisodeIndex
  const safeIndex =
    episodeChoice !== null && episodes[episodeChoice]
      ? episodeChoice
      : Math.min(defaultEpisodeIndex, Math.max(0, episodes.length - 1))
  const autoResume = episodeChoice === null && Boolean(resumeEpisode) && safeIndex === resumeEpisode?.index
  const selectedEpisode = episodes[safeIndex]
  const selectedIsExtra = DERIVED_EPISODE_RE.test(selectedEpisode?.name ?? '')
  const safeRow = mainRows.find(row => row.index === safeIndex)
  const currentEpisodeLabel = selectedIsExtra
    ? (selectedEpisode?.name ?? '')
    : formatEpisodeNumber(safeRow?.number ?? safeIndex + 1, safeRow?.unit ?? selectedMeta.unit, safeRow?.part)
  const latestRow = mainRows[mainRows.length - 1]
  const latestEpisodeLabel = latestRow
    ? formatEpisodeNumber(latestRow.number, latestRow.unit, latestRow.part)
    : formatEpisodeNumber(latestEpisodeIndex + 1, '集')
  // 选集按每 50 集分组：长剧不再把 256 个按钮平铺，当前集所在组自动展开并滚动可见。
  const EPISODE_GROUP_SIZE = 50
  const episodeGroupCount = Math.max(1, Math.ceil(mainEpisodeIndices.length / EPISODE_GROUP_SIZE))
  const activeEpisodeGroup = Math.min(Math.max(episodeGroup, 0), episodeGroupCount - 1)
  const episodeGroupStart = activeEpisodeGroup * EPISODE_GROUP_SIZE
  const visibleEpisodeIndices = mainEpisodeIndices.slice(episodeGroupStart, episodeGroupStart + EPISODE_GROUP_SIZE)
  const episodeGridRef = useRef<HTMLDivElement>(null)
  const revealEpisodeRef = useRef<number | null>(null)
  const chooseEpisode = (index: number) => {
    const position = mainEpisodeIndices.indexOf(index)
    if (position >= 0) setEpisodeGroup(Math.floor(position / EPISODE_GROUP_SIZE))
    setEpisodeChoice(index)
    setEpisodeJumpNotice('')
    revealEpisodeRef.current = index
  }
  const jumpToEpisode = () => {
    const raw = Number.parseInt(episodeJump.trim(), 10)
    if (!Number.isFinite(raw) || mainRows.length === 0) return
    if (raw < 1 || raw > episodeCeiling) {
      setEpisodeJumpNotice(`请输入 1–${episodeCeiling} 之间的集数`)
      return
    }
    const targetRow = mainRows.find(row => row.number === raw)
    if (!targetRow) {
      // 缺集不能静默按位置错跳：明确告诉用户缺的是哪一集，让用户选集或换线路。
      const unit = selectedMeta.unit
      setEpisodeJumpNotice(
        selectedMissingNumbers.includes(raw)
          ? `本线路缺${formatEpisodeNumber(raw, unit)}，可在下方选集里选，或换一条线路补看`
          : `本线路没有${formatEpisodeNumber(raw, unit)}，请从下方选集里选`,
      )
      return
    }
    chooseEpisode(targetRow.index)
    setEpisodeJump('')
  }
  useEffect(() => {
    const position = mainEpisodeIndices.indexOf(safeIndex)
    setEpisodeGroup(position >= 0 ? Math.floor(position / EPISODE_GROUP_SIZE) : 0)
    // 只在当前集/线路/条目变化时把分组跟到当前集；用户主动切分组标签时不被重置。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeIndex, line?.id, film?.key])
  useEffect(() => {
    const reveal = revealEpisodeRef.current
    if (reveal === null || reveal !== safeIndex) return
    const grid = episodeGridRef.current
    if (!grid) return
    revealEpisodeRef.current = null
    const frame = window.requestAnimationFrame(() => {
      grid.querySelector<HTMLElement>(`[data-episode-index="${reveal}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [safeIndex, line?.id, activeEpisodeGroup])
  const selectedProxyNeeded = Boolean(speeds[line?.id ?? '']?.ok && speeds[line?.id ?? '']?.path === 'proxy')
  const playable = useMemo(
    () => (film && line ? buildCmsPlayable(film, line.id, safeIndex, { preferProxy: selectedProxyNeeded }) : null),
    [film, line, safeIndex, selectedProxyNeeded],
  )
  const probeTotal = useMemo(() => {
    if (!film) return 0
    return film.lines.filter(item => {
      if (isLineBlocked(item.id)) return false
      const episode = item.episodes[0]
      return Boolean(episode?.url && episodeProbeTarget(episode))
    }).length
  }, [film])
  const probedCount = Object.keys(speeds).length
  const allLinesFailed = Boolean(
    film &&
      line &&
      probeTotal > 0 &&
      probedCount >= probeTotal &&
      !Object.values(speeds).some(speed => speed.ok),
  )
  const currentSpeed = line ? speeds[line.id] : undefined
  const currentLineFailed = Boolean(
    line && (isLineLocked(line.id) || (currentSpeed && !currentSpeed.ok)),
  )
  // 影牛式做法：预检测速只做推荐排序，不拦开播。浏览器预检会被 CORS/源站拒绝误判，只要拿到可播地址就让用户点；
  // 真播不了由播放器的换线/兜底接手，不能因为一次测速把整部片锁死。
  const canPlay = Boolean(playable)
  const otherLines = film && line ? orderedLines.filter(item => item.id !== line.id) : []
  const groupLines = (source: CmsLine[]) => {
    const groups = new Map<string, { name: string; lines: CmsLine[] }>()
    for (const item of source) {
      const key = sourceGroupKey(item)
      const bucket = groups.get(key)
      if (bucket) bucket.lines.push(item)
      else groups.set(key, { name: sourceGroupName(item), lines: [item] })
    }
    return [...groups.values()]
  }
  const allLineGroups = useMemo(() => groupLines(orderedLines), [orderedLines])
  const linesExpanded = Boolean(film && expandedLinesFor === film.key)
  // 有干净线时，默认预览只放干净线（当前线即使是脏线也保留）；只有全部线路都脏时才展示脏线。
  const previewPool =
    cleanLines.length > 0 ? orderedLines.filter(item => !watermarkedIds.has(item.id) || item.id === line?.id) : orderedLines
  const previewLines = (() => {
    if (previewPool.length <= 3) return previewPool
    const head = previewPool.slice(0, 3)
    if (line && !head.some(item => item.id === line.id)) return [...previewPool.slice(0, 2), line]
    return head
  })()
  const visibleLines = linesExpanded ? orderedLines : previewLines
  const visibleLineGroups = useMemo(() => groupLines(visibleLines), [visibleLines])

  const trailerOnly = Boolean(film && isCmsTrailerName(film.name))
  // 详情头部用跨线路统一的最大集号，不随选中线路 64/65/66 来回变。
  const episodeCount = seriesEpisodeCount
  const updateStatus = seriesEpisodeCount > 1 ? `全 ${seriesEpisodeCount} 集可播` : ''
  useEffect(() => {
    // 没有同名条目时上层要能说清「这里只有相近结果」，不然主按钮一直写着「选片源」却点不出东西。
    onCatalogState?.({
      trailerOnly,
      unmatchedCount: film ? 0 : films.length,
      allLinesFailed,
      recommendedLineName: preferredLine?.sourceName,
      recommendedLineClean: Boolean(preferredLine && lineCleanlinessOf(preferredLine.id, preferredLine.sourceName, film?.name) === 'clean'),
      recommendedLineState: preferredLine ? lineCleanlinessOf(preferredLine.id, preferredLine.sourceName, film?.name) : undefined,
      episodeCount,
      updateStatus,
    })
  }, [
    trailerOnly,
    film,
    films.length,
    allLinesFailed,
    preferredLine,
    watermarkedIds,
    episodeCount,
    updateStatus,
    onCatalogState,
  ])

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

  // 线路测速：全量测，5 并发，只用于标签展示和排序参考，不再用测速回包自动改默认选中线路（避免推荐/选中来回跳）。
  // 只测前几条的话后面永远是盲区，坏线也等不到被重测解锁；5 路并行把 25 条线路的最坏等待从 ~42s 压到 ~25s。
  // 量的是「这台设备此刻拉这条线首个分片」的耗时，结果落 localStorage，进房直接复用。
  useEffect(() => {
    if (!film || film.lines.length === 0) return
    let cancelled = false
    const controller = new AbortController()
    probeAbortRef.current = controller
    speedsRef.current = {}
    userPickedRef.current = false
    const queue = [...film.lines]
    const worker = async () => {
      while (queue.length > 0 && !cancelled) {
        const item = queue.shift()
        if (!item) break
        const episode = item.episodes[0]
        if (!episode?.url) continue
        const routeTag = episode.proxyOnly ? 'p' : episode.direct ? 'd' : 'a'
        const key = `${film.key}:${item.id}:${episode.url}:${routeTag}`
        const target = episodeProbeTarget(episode)
        if (!target) continue
        let speed: LineSpeed
        try {
          speed = await probeLine(key, target, 5000, controller.signal)
        } catch {
          // 用户已经开播，这条探测被主动掐断：不记账、不参与排序，直接收手。
          return
        }
        if (cancelled) return
        // 测速结果（含 30 分钟缓存命中）都写回同一本机账本：缓存命中只更新最近快照，
        // 不重复累加 slow/fail；详情、房内、本机片源三处都从 lineSpeedLabel 读这一份数据。
        noteLineResult(item.id, speed)
        speedsRef.current = { ...speedsRef.current, [item.id]: speed }
        setSpeedState({ film: film.key, map: speedsRef.current })
      }
    }
    void Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker))
    return () => {
      cancelled = true
      controller.abort()
      if (probeAbortRef.current === controller) probeAbortRef.current = null
    }
  }, [film])

  // 服务端 24h 聚合回填本机账本：换设备/清缓存后仍能读到真实的成功/熔断记录。
  useEffect(() => {
    if (!film?.key) return
    const controller = new AbortController()
    void syncFilmPlaybackHealth(film.key, controller.signal)
    return () => controller.abort()
  }, [film?.key])

  // 冷启动新片主动拨测首帧：只放行默认线，不写「可播」5 秒成功；用户一点开播/离开详情立即 abort。
  useEffect(() => {
    if (!film?.key) return
    const controller = new AbortController()
    let cancelled = false
    const orderedTargets = [...film.lines].sort((a, b) => {
      const aClean = !isLineBlocked(a.id) && !isLineWatermarked(a.id) && lineCleanlinessOf(a.id, a.sourceName, film.name) === 'clean'
      const bClean = !isLineBlocked(b.id) && !isLineWatermarked(b.id) && lineCleanlinessOf(b.id, b.sourceName, film.name) === 'clean'
      if (aClean !== bClean) return aClean ? -1 : 1
      return 0
    })
    const hasAnyEvidence = film.lines.some(
      item => hasVerifiedFilmLine(film.key, item.id) || hasFreshFirstFrameProbe(film.key, item.id),
    )
    if (hasAnyEvidence) return () => controller.abort()
    const targets = orderedTargets
      .filter(
        item =>
          !isLineBlocked(item.id) &&
          !isLineWatermarked(item.id) &&
          !isDirtyLine(item) &&
          !isFilmLineCircuitBlocked(film.key, item.id) &&
          Boolean(item.episodes[0]?.url),
      )
      .slice(0, 3)
    if (targets.length === 0) return () => controller.abort()
    void (async () => {
      for (const target of targets) {
        if (cancelled || controller.signal.aborted) break
        if (!claimFilmLineProbe(film.key, target.id)) continue
        let keepClaim = false
        try {
          const result = await probeCmsFirstFrame(film.key, target.id, target.episodes[0], controller.signal, 7000)
          if (cancelled || controller.signal.aborted) break
          if (result.ok) {
            recordFilmLineFirstFrame(film.key, target.id, result.ms)
            keepClaim = true
            break
          }
        } finally {
          if (!keepClaim) releaseFilmLineProbe(film.key, target.id)
        }
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
    // 只跟随影片 key：线路脏净/字面字段变化由同一 key 的重新挂载或本地证据驱动，避免 effect 每次渲染重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [film?.key])

  const pickFilm = (key: string) => {
    setFilmKey(key)
    setLineId('')
    setEpisodeChoice(null)
    setEpisodeJumpNotice('')
    setExpandedLinesFor(null)
    setWatermarkNotice('')
  }

  const pickLine = (id: string) => {
    userPickedRef.current = true
    setLineId(id)
    setEpisodeChoice(null)
    setEpisodeJumpNotice('')
    setWatermarkNotice('')
  }

  /** 点「当前线路有水印」：记下该线路/源站，并自动换到推荐干净线（若还有）。 */
  const flagCurrentLineWatermark = () => {
    if (!film || !line) return
    const marked = isLineWatermarked(line.id)
    if (marked) {
      // 只允许撤销本机刚点的标记提示；源站若在后台名单里仍会保持过滤。
      setLineWatermarked(line.id, false, line.sourceName)
      refreshWatermark(value => value + 1)
      setWatermarkNotice('已撤销这条线路的水印标记')
      return
    }
    setLineWatermarked(line.id, true, line.sourceName)
    refreshWatermark(value => value + 1)
    // 同时把水印反馈送到后台工单：管理员可在后台一键拉黑该线路/把片源标脏，前台刷新即生效。
    const checkpointLabel = checkpoint === 'start' ? '片头' : checkpoint === 'mid' ? '中段' : '片尾'
    void submitFeedback({
      type: 'watermark',
      titleId: film.key,
      titleName: film.name,
      lineId: line.id,
      sourceId: sourceKeyOfLineId(line.id),
      checkpoint,
      note: `片名：${film.name} · 线路：${sourceGroupName(line)} · 水印位置：${checkpointLabel}`,
    }).then(result => setFeedbackNotice(result.ok ? '水印已反馈到后台工单' : ''))
    const currentSourceId = line.id.split(':')[0]
    // 只自动换到已验证且同站之外的第一条；没有就停手，让用户手动选线，不拿未抽检线凑数。
    const next = film.lines.find(
      item =>
        item.id !== line.id &&
        item.id.split(':')[0] !== currentSourceId &&
        !isLineBlocked(item.id) &&
        !watermarkedIds.has(item.id) &&
        !isLineLocked(item.id) &&
        !isLineBad(item.id) &&
        lineCleanlinessOf(item.id, item.sourceName, film.name) === 'clean',
    )
    if (next) {
      setLineId(next.id)
      setEpisodeChoice(null)
      userPickedRef.current = true
      setWatermarkNotice(`已记录「${sourceGroupName(line)}」有水印，自动换到已验证干净的「${sourceGroupName(next)}」`)
    } else {
      setWatermarkNotice('已记录水印；目前没有其他已验证干净线路可选，请手动换线或换一部片')
    }
  }

  const play = async (solo = false) => {
    if (!film || !line || busy) return
    if (!canPlay) {
      setError('这条线路没有可用的播放地址，换一条线路或点「重新获取」')
      return
    }
    // 用户主动点播 = 重新给它一次机会：清掉之前的临时锁定，不再让旧账本拦住重试。
    unlockLine(line.id)
    const target = buildCmsPlayable(film, line.id, safeIndex, { preferProxy: selectedProxyNeeded })
    if (!target) {
      setError('这条线路没有可用的播放地址')
      return
    }
    setBusy(true)
    setError('')
    // 决定开播这一刻起，后台测速就没有意义了：剩下的线路让它排队只会跟首帧抢带宽。
    probeAbortRef.current?.abort()
    abortFirstFrameProbes(film.key)
    prefetchHls(target.source)
    try {
      const saved = await onSaveFilm(target.film)
      const source = saved.sources?.find(item => item.id === target.source.id) ?? target.source
      if (solo && onPlaySolo) onPlaySolo(saved, source)
      else onPlay(saved, source)
    } catch (err) {
      setError(friendlyStorageError(err, '片源保存失败，未开始播放'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cms-auto">
      <div className="cms-auto-head">
        <h3>
          在线片源
          {film?.isAdult && <em className="cms-auto-adult">18+</em>}
        </h3>
        <span className="cms-auto-meta">
          {loading
            ? '正在获取…'
            : !loading && !film && films.length > 0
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

      {loading && (
        <div className="cms-skeleton" aria-hidden="true">
          {[0, 1, 2].map(item => (
            <i key={item} />
          ))}
        </div>
      )}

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
            {(showAllCandidates ? films : films.slice(0, 3)).map(item => {
              // 这本机账本是跨片的：同一个采集站线路以前放过，就能给相近结果一个「这条我这台机器能放」的信号。
              const playableHere = item.lines.some(line => !isLineLocked(line.id) && (lineHealthOf(line.id)?.ok ?? 0) > 0)
              const allLocked = item.lines.length > 0 && item.lines.every(line => isLineLocked(line.id))
              return (
                <button key={item.key} type="button" className="cms-other-item" onClick={() => pickFilm(item.key)}>
                  <span>{[item.name, item.year].filter(Boolean).join(' · ')}</span>
                  <em>{item.lines.length} 条线路</em>
                  {playableHere && <em className="cms-other-badge is-ok">本机可放</em>}
                  {!playableHere && allLocked && <em className="cms-other-badge is-locked">已锁定</em>}
                </button>
              )
            })}
          </div>
          {films.length > 3 && (
            <button
              type="button"
              className="cms-other-more"
              aria-expanded={showAllCandidates}
              onClick={() => setExpandedCandidatesFor(showAllCandidates ? null : title)}
            >
              {showAllCandidates ? '收起相近结果' : `展开全部 ${films.length} 条`}
            </button>
          )}
        </div>
      )}

      {film && !line && (
        <p className="cms-empty">这个条目还没抓到任何可播线路，点「重新获取」再试一次。</p>
      )}

      {film && line && allLinesDirty && (
        <p className="cms-note is-warn cms-dirty-fallback" role="status">
          这个条目的线路都标记了可能有推广水印；当前先保留可用线路，建议换一部片或换一条条目。
        </p>
      )}

      {film && line && (
        <>
          {films.length > 1 && (
            <>
              <label className="cms-film-select">
                <span>条目</span>
                <select value={film.key} onChange={event => pickFilm(event.target.value)} aria-label="选择条目">
                  {entryFilms.map(item => (
                    <option key={item.key} value={item.key}>
                      {[item.name, item.year, matchLabel(item, title), item.isAdult ? '18+' : ''].filter(Boolean).join(' · ')}
                    </option>
                  ))}
                </select>
              </label>
              {otherFilms.length > 0 && (
                <button
                  type="button"
                  className="cms-other-more cms-entries-more"
                  aria-expanded={showAllEntries}
                  onClick={() => setExpandedEntriesFor(showAllEntries ? null : title)}
                >
                  {showAllEntries ? '收起更多条目' : `更多候选（${otherFilms.length}）`}
                </button>
              )}
            </>
          )}

          {isCmsTrailerName(film.name) && (
            <p className="cms-trailer-warn" role="status">
              这条是预告片，采集站还没上正片。换「条目」看看，或者过几天再来。
            </p>
          )}

          <div className="cms-play">
            <div className="cms-field cms-line-field">
              <span>
                播放线路
                {probedCount < probeTotal && (
                  <em className="cms-line-hint">
                    {probedCount === 0 ? '正在测速…' : `正在测速 ${probedCount}/${probeTotal}…`}
                  </em>
                )}
              </span>
              <div className="cms-line-chips" role="radiogroup" aria-label="选择线路">
                {visibleLineGroups.map(group => {
                  const open = Boolean(openGroups[group.name])
                  // 展开全部线路后，同站镜像仍可按站点折叠；默认预览就是推荐 1 条 + 备选 2 条。
                  const primary = group.lines.find(item => item.id === line.id) ?? group.lines[0]
                  const mirrors = group.lines.filter(item => item.id !== primary.id)
                  const visible = linesExpanded && !open ? [primary] : linesExpanded && open ? [primary, ...mirrors] : group.lines
                  return (
                    <div className="cms-src-group" key={group.name}>
                      {visible.map((item, index) => {
                        const speed = speeds[item.id]
                        const active = line.id === item.id
                        const trust = filmLineTrustOf(film.key, item.id)
                        const locked = trust.state === 'circuit_open'
                        const bad = !locked && trust.state === 'failing'
                        const speedTag = lineSpeedLabel(item.id, film.key) ?? { text: '检测中', tone: 'checking' as const }
                        const quality = qualityLabel(film.remarks)
                        const meta = lineMetaById.get(item.id)
                        const itemMainCount = meta?.mainCount ?? buildLineEpisodeMeta(item).mainCount
                        const itemMaxNumber = meta?.maxNumber ?? buildLineEpisodeMeta(item).maxNumber
                        // 线路集数：本线正片集数；与全剧最大集号不同时显示「本线/全剧」（如 64/66 集），避免 64/65/66 三个数字看着像 bug。
                        const episodeLabel = itemMainCount > 1
                          ? seriesEpisodeMax > itemMainCount
                            ? `${itemMainCount}/${seriesEpisodeMax} 集`
                            : `${itemMainCount} 集`
                          : ''
                        const lineMissing = meta ? missingNumbersForMeta(meta, seriesEpisodeMax) : []
                        const lineTitle = itemMainCount > 1
                          ? `本线路 ${itemMainCount} 集，全剧 ${seriesEpisodeMax || itemMaxNumber} 集${lineMissing.length > 0 ? `；${formatMissingNumbers(lineMissing, meta?.unit ?? '集')}` : ''}`
                          : undefined
                        const marked = isDirtyLine(item)
                        const recommended = item.id === recommendedLineId && !marked
                        const mirror = linesExpanded && index > 0
                        return (
                          <div className="cms-src-row" key={item.id}>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={active}
                              data-line-id={item.id}
                              className={`cms-line-chip${active ? ' is-active' : ''}${speed?.ok && speed.ms < 350 ? ' is-fast' : ''}${bad ? ' is-bad' : ''}${locked ? ' is-locked' : ''}${marked ? ' is-watermarked' : ''}${mirror ? ' is-mirror' : ''}`}
                              onClick={() => pickLine(item.id)}
                              title={lineTitle}
                            >
                              <span className="cms-line-main">
                                <strong>{mirror ? `镜像 ${index}` : group.name}</strong>
                                <span className="cms-line-tags">
                                  {(() => {
                                    const trust = lineTrustLabel(item.id, item.sourceName, film?.name)
                                    return (
                                      <span className={trust === '已验证' ? 'cms-line-clean' : trust === '未抽检' ? 'cms-line-unknown' : 'cms-line-dirty'}>
                                        {recommended ? `推荐 · ${trust}` : trust}
                                      </span>
                                    )
                                  })()}
                                  {quality && <span className="cms-line-quality">{quality}</span>}
                                  {episodeLabel && <span>{episodeLabel}</span>}
                                </span>
                              </span>
                              <span className="cms-line-right">
                                <span className={`cms-line-state is-${speedTag.tone}`} title={speed?.ok ? `${speed.ms}ms` : undefined}>{speedTag.text}</span>
                              </span>
                            </button>
                            {linesExpanded && index === 0 && mirrors.length > 0 && (
                              <button
                                type="button"
                                className={`cms-src-toggle${open ? ' is-open' : ''}`}
                                onClick={() => setOpenGroups(prev => ({ ...prev, [group.name]: !prev[group.name] }))}
                                aria-expanded={open}
                                aria-label={`${open ? '收起' : '展开'}${group.name}的 ${mirrors.length} 条镜像线路`}
                              >
                                <em>{open ? '收起' : `+${mirrors.length}`}</em>
                                <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
                                  <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
                                </svg>
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
              {line && (
                <div className="cms-line-feedback">
                  <select
                    className="cms-line-checkpoint"
                    aria-label="水印出现位置"
                    value={checkpoint}
                    onChange={event => setCheckpoint(event.target.value as 'start' | 'mid' | 'end')}
                    title="水印出现在片头 / 中段 / 片尾"
                  >
                    <option value="start">片头</option>
                    <option value="mid">中段</option>
                    <option value="end">片尾</option>
                  </select>
                  <button
                    type="button"
                    className={`cms-line-watermark${isLineWatermarked(line.id) ? ' is-on' : ''}`}
                    aria-pressed={isLineWatermarked(line.id)}
                    title="当前线路画面有博彩/推广水印？标记后记下该片源站，并自动换到下一条干净线"
                    onClick={flagCurrentLineWatermark}
                  >
                    {isLineWatermarked(line.id) ? '当前线路已标水印' : '当前线路有水印'}
                  </button>
                  <button
                    type="button"
                    className="cms-line-watermark"
                    title="这条线路点开播不了？提交给后台处置"
                    onClick={() => {
                      void submitFeedback({
                        type: 'unplayable',
                        titleId: film.key,
                        titleName: film.name,
                        lineId: line.id,
                        sourceId: sourceKeyOfLineId(line.id),
                        note: `片名：${film.name} · 线路：${sourceGroupName(line)} · 播不了反馈`,
                      }).then(result => setFeedbackNotice(result.ok ? '已反馈播不了，后台会处理' : '反馈提交失败，稍后再试'))
                    }}
                  >
                    播不了？反馈
                  </button>
                  {preferredLine ? (
                    <span className={`cms-line-recommend${isDirtyLine(preferredLine) ? ' is-unknown' : ''}`}>
                      {isDirtyLine(preferredLine) ? '暂无干净推荐线' : '推荐线路'} · {sourceGroupName(preferredLine)} · {lineTrustLabel(preferredLine.id, preferredLine.sourceName, film?.name)}
                      （{filmVerifiedLines[0]?.id === preferredLine.id
                        ? '本片近期真实 5 秒播放成功'
                        : filmFirstFrameLines[0]?.id === preferredLine.id
                          ? '冷启动主动拨测已出首帧'
                          : measuredFastest[0]?.id === preferredLine.id
                            ? '本轮测速成功中最快'
                            : '测速前按干净度与原始顺序'}；列表顺序固定，测速只更新标签）
                    </span>
                  ) : null}
                  {(watermarkNotice || feedbackNotice) && (
                    <span className="cms-line-notice" role="status">
                      {watermarkNotice || feedbackNotice}
                    </span>
                  )}
                </div>
              )}
              {orderedLines.length > previewLines.length && (
                <button
                  type="button"
                  className="cms-src-more"
                  aria-expanded={linesExpanded}
                  onClick={() => setExpandedLinesFor(linesExpanded ? null : film.key)}
                >
                  {linesExpanded ? '收起线路' : `展开全部 ${orderedLines.length} 条线路`}
                </button>
              )}
              <details className="cms-line-tech">
                <summary>线路信息</summary>
                <p>
                  {allLineGroups.length} 个站点 · {film.lines.length} 条线路 · 已验证 {allOrderedLines.filter(item => lineCleanlinessOf(item.id, item.sourceName, film?.name) === 'clean').length} 条 · 未抽检 {allOrderedLines.filter(item => lineCleanlinessOf(item.id, item.sourceName, film?.name) === 'unknown').length} 条 ·{' '}
                  {orderedLines.filter(item => lineSpeedLabel(item.id, film.key)?.tone === 'ok' || lineSpeedLabel(item.id, film.key)?.tone === 'fast').length} 条可播；列表顺序固定（干净度 &gt; 可播状态 &gt; 原始顺序），测速只显示耗时、不重排；默认线按「本片真实 5 秒成功 &gt; 主动拨测首帧 &gt; 本轮测速最快 &gt; 干净度与原始顺序」选取。
                </p>
              </details>
            </div>
            {episodes.length > 1 && (
              <div className="cms-field cms-episode-field">
                <div className="cms-episode-head">
                  <span>
                    选集 · 当前{selectedIsExtra ? ` ${currentEpisodeLabel}` : currentEpisodeLabel}{autoResume ? ' · 续看' : ''}
                  </span>
                  {latestEpisodeIndex !== safeIndex && (
                    <button
                      type="button"
                      className="set-link-btn cms-episode-latest"
                      onClick={() => chooseEpisode(latestEpisodeIndex)}
                    >
                      看最新集（{latestEpisodeLabel}）
                    </button>
                  )}
                </div>
                {selectedMissingNumbers.length > 0 && (
                  <p className="cms-note cms-episode-missing" role="status">
                    本线路 {selectedMeta.mainCount} 集 / 全剧 {Math.max(seriesEpisodeMax, selectedMeta.maxNumber)} 集，{formatMissingNumbers(selectedMissingNumbers, selectedMeta.unit)}；换线路可补看
                  </p>
                )}
                <div className="cms-episode-tools">
                  {episodeGroupCount > 1 && (
                    <div className="cms-episode-groups" role="tablist" aria-label="选集分组">
                      {Array.from({ length: episodeGroupCount }, (_, group) => {
                        const start = group * EPISODE_GROUP_SIZE
                        const end = Math.min(mainEpisodeIndices.length, start + EPISODE_GROUP_SIZE)
                        const firstRow = mainRows[start]
                        const lastRow = mainRows[end - 1]
                        const active = group === activeEpisodeGroup
                        return (
                          <button
                            key={group}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            className={`cms-episode-group-btn${active ? ' is-active' : ''}`}
                            onClick={() => setEpisodeGroup(group)}
                          >
                            {firstRow && lastRow ? `${firstRow.number}–${lastRow.number}` : `${start + 1}–${end}`}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  <div className="cms-episode-jump">
                    <label>
                      <span>跳集</span>
                      <input
                        type="number"
                        min={1}
                        max={episodeCeiling}
                        inputMode="numeric"
                        value={episodeJump}
                        placeholder={`1–${episodeCeiling}`}
                        aria-label={`跳转到第几${selectedMeta.unit}，至第 ${episodeCeiling} ${selectedMeta.unit}，本线路共 ${selectedMeta.mainCount} ${selectedMeta.unit}`}
                        onChange={event => {
                          setEpisodeJump(event.target.value)
                          if (episodeJumpNotice) setEpisodeJumpNotice('')
                        }}
                        onKeyDown={event => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            jumpToEpisode()
                          }
                        }}
                      />
                    </label>
                    <button type="button" className="cms-episode-jump-btn" onClick={jumpToEpisode}>
                      跳转
                    </button>
                    <em>
                      {selectedMeta.segmentCount === selectedMeta.mainCount
                        ? `共 ${selectedMeta.segmentCount} 集 · 每 ${EPISODE_GROUP_SIZE} 集一组`
                        : `共 ${selectedMeta.segmentCount} 个分段（${selectedMeta.mainCount} 期）· 每 ${EPISODE_GROUP_SIZE} 段一组`}
                    </em>
                  </div>
                </div>
                {episodeJumpNotice && (
                  <p className="cms-note is-warn cms-episode-jump-notice" role="status">
                    {episodeJumpNotice}
                  </p>
                )}
                <div className="cms-episode-grid" role="listbox" aria-label="选择集数" ref={episodeGridRef}>
                  {visibleEpisodeIndices.map(index => {
                    const episode = episodes[index]
                    const active = index === safeIndex
                    return (
                      <button
                        key={`${index}-${episode.url}`}
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-episode-index={index}
                        className={`cms-episode-btn${active ? ' is-active' : ''}`}
                        onClick={() => chooseEpisode(index)}
                      >
                        {episode.name}
                      </button>
                    )
                  })}
                </div>
                {extraEpisodeIndices.length > 0 && (
                  <details className="cms-episode-extra">
                    <summary>预告 / 花絮等衍生（{extraEpisodeIndices.length}）</summary>
                    <div className="cms-episode-grid" role="listbox" aria-label="衍生内容">
                      {extraEpisodeIndices.map(index => {
                        const episode = episodes[index]
                        return (
                          <button
                            key={`${index}-${episode.url}`}
                            type="button"
                            data-episode-index={index}
                            className={`cms-episode-btn${index === safeIndex ? ' is-active' : ''}`}
                            onClick={() => chooseEpisode(index)}
                          >
                            {episode.name}
                          </button>
                        )
                      })}
                    </div>
                  </details>
                )}
              </div>
            )}
            <div className="cms-play-actions">
              <button
                ref={goButtonRef}
                className="primary catalog-source-submit cms-play-go"
                type="button"
                disabled={busy || !canPlay}
                onClick={() => void play(false)}
              >
                {busy
                  ? '正在打开…'
                  : !playable
                    ? '这条线路暂无片源'
                    : isCmsTrailerName(film.name)
                      ? '看预告片 · 一起看'
                      : recommendedLine
                        ? '和 TA 一起看（推荐线路）'
                        : '和 TA 一起看'}
              </button>
              {onPlaySolo && (
                <button
                  ref={goSoloButtonRef}
                  className="catalog-source-submit cms-play-go is-solo"
                  type="button"
                  disabled={busy || !canPlay}
                  onClick={() => void play(true)}
                >
                  {busy
                    ? '正在打开…'
                    : !playable
                      ? '暂无片源'
                      : isCmsTrailerName(film.name)
                        ? '看预告片 · 自己看'
                        : '自己先看'}
                </button>
              )}
            </div>
          </div>

          {canPlay && (allLinesFailed || currentLineFailed) && (
            <div className="cms-note" role="status">
              {allLinesFailed
                ? '预检测速都没通，可能只是测速请求被源站拦了；不代表不能播，直接点「和 TA 一起看」，播不了会自动换线。'
                : '这条线预检/历史记录没通过，仍可点播放重试；真的播不了会在播放器里自动换线。'}
            </div>
          )}

          {!canPlay && (
            <div className="cms-note is-warn" role="status">
              <p>
                {episodes.length === 0
                  ? '这条线路没抓到可播地址。'
                  : '这条线路的地址解析不出来，可能是源站改了地址。'}
                {otherLines.length > 0
                  ? ` 换下面 ${otherLines.length} 条线路之一试试，或者点「重新获取」。`
                  : ' 点「重新获取」再抓一次。'}
              </p>
            </div>
          )}

          {canPlay && playable && (playable.film.sources?.length ?? 0) < film.lines.length && (
            <p className="cms-note">已对齐 {(playable.film.sources?.length ?? 0)} 条线路，其余线路播时会自动补上。</p>
          )}
        </>
      )}

      {error && <p className="form-error" role="alert">{error}<button type="button" className="ghost" onClick={() => window.location.reload()}>刷新重试</button></p>}
    </div>
  )
}
