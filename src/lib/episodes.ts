import type { CmsEpisodeRef } from './library'

export type EpisodeUnit = '集' | '期' | '话' | '回'

export type EpisodeRow = {
  index: number
  episode: CmsEpisodeRef
  derived: boolean
  explicit: boolean
  number: number
  unit: EpisodeUnit
  /** 集号紧邻的分 P 标记（上/中/下/终/前篇/后篇/partN）；无分 P 为 null。 */
  part: string | null
}

export type LineEpisodeMeta = {
  mainRows: EpisodeRow[]
  extraRows: EpisodeRow[]
  /** 正片「期/集」数：按集号去重（同一期的上/下只算一期），用于线路对比、缺集、跳集上限。 */
  mainCount: number
  /** 可播放分段数：含同一期的上/下等独立分段，用于选集网格、分组与连播。 */
  segmentCount: number
  maxNumber: number
  allExplicit: boolean
  unit: EpisodeUnit
}

export const DERIVED_EPISODE_RE = /(预告|花絮|特辑|彩蛋|解说|片段|幕后|抢先看)/
export const EMPTY_LINE_META: LineEpisodeMeta = {
  mainRows: [],
  extraRows: [],
  mainCount: 0,
  segmentCount: 0,
  maxNumber: 0,
  allExplicit: false,
  unit: '集',
}
const MAX_REASONABLE_EPISODE = 5000

/**
 * 集号之后紧邻的分 P 标记。只认「第 N 期」后面直接跟上/中/下/终/前篇/后篇/partN，
 * 不把「加更上」「会员版」等异名当成同集分 P（那些是否保留属产品口径，不在此推断）。
 */
function parsePartAfter(rest: string): string | null {
  const match = /^\s*[（(]?\s*(前篇|后篇|前编|后编|上|中|下|终|part\s*0*(\d+)|p\s*0*(\d+))/i.exec(rest)
  if (!match) return null
  if (match[1]) {
    const word = match[1]
    if (word === '前编') return '前篇'
    if (word === '后编') return '后篇'
    return word
  }
  const n = match[2] ?? match[3]
  return n ? `part${Number(n)}` : null
}

/** 同集号内的分段排序：无后缀（完整/主版本）最前，再按上→中→下→终，partN 靠后。 */
function partRank(part: string | null): number {
  if (!part) return 0
  switch (part) {
    case '上':
    case '前篇':
      return 1
    case '中':
      return 2
    case '下':
    case '后篇':
      return 3
    case '终':
      return 4
    default: {
      const m = /^part(\d+)$/i.exec(part)
      return m ? 100 + Number(m[1]) : 50
    }
  }
}

/** 从真实集名解析集号：支持「第1集 / 第01集 / 第3期 / EP12 / 12」；解析失败返回 null，由调用方按位置兜底。 */
export function parseEpisodeNumber(rawName: string): { number: number; unit: EpisodeUnit; part: string | null } | null {
  const name = String(rawName ?? '').trim()
  if (!name) return null
  const numbered = /第\s*0*(\d+)\s*([集期话回])/u.exec(name)
  let number = numbered ? Number(numbered[1]) : 0
  let unit = numbered ? (numbered[2] as EpisodeUnit) : '集'
  let rest = ''
  if (numbered) {
    rest = name.slice(numbered.index + numbered[0].length)
  } else {
    const english = /(?:^|[^A-Za-z])(?:EP?|Episode)\s*0*(\d+)\b/i.exec(name)
    const tail = /^0*(\d+)\s*([集期话回])?$/u.exec(name)
    const match = english ?? tail
    if (match) {
      number = Number(match[1])
      unit = ((match[2] as EpisodeUnit | undefined) ?? '集')
      rest = name.slice(match.index + match[0].length)
    }
  }
  if (!Number.isInteger(number) || number < 1 || number > MAX_REASONABLE_EPISODE) return null
  return { number, unit, part: parsePartAfter(rest) }
}

/**
 * 全站唯一集数口径：正片按真实集号排序并去重（同集号只留原始顺序第一条），
 * 预告/花絮等衍生单独归档，不计入正片集数。详情页、房内选集、卡片集数都必须走这里。
 */
export function buildLineEpisodeMeta(line: { episodes?: CmsEpisodeRef[] } | undefined): LineEpisodeMeta {
  const episodes = line?.episodes ?? []
  const rows: EpisodeRow[] = episodes.map((episode, index) => {
    const derived = DERIVED_EPISODE_RE.test(episode.name ?? '')
    const parsed = derived ? null : parseEpisodeNumber(episode.name ?? '')
    return {
      index,
      episode,
      derived,
      explicit: Boolean(parsed),
      number: parsed?.number ?? index + 1,
      unit: parsed?.unit ?? '集',
      part: parsed?.part ?? null,
    }
  })
  // 去重键是「期号 + 紧邻分 P」：同一期的上/下是独立 URL 的分段，必须都保留；
  // 只有同号且同分 P（或同号无分 P）的重复镜像才只留第一条。
  const seenKeys = new Set<string>()
  const mainRows = rows
    .filter(row => {
      if (row.derived) return false
      if (!row.explicit) return true
      const key = `${row.number}#${row.part ?? ''}`
      if (seenKeys.has(key)) return false
      seenKeys.add(key)
      return true
    })
    .sort((a, b) => a.number - b.number || partRank(a.part) - partRank(b.part) || a.index - b.index)
  const extraRows = rows.filter(row => row.derived).sort((a, b) => a.index - b.index)
  const explicitRows = mainRows.filter(row => row.explicit)
  // 期数按集号去重（同一期的上/下只算一期）；无明确集号的条目仍逐条计入，与后端口径一致。
  const periodNumbers = new Set<number>()
  let unnumbered = 0
  for (const row of mainRows) {
    if (row.explicit) periodNumbers.add(row.number)
    else unnumbered += 1
  }
  const maxNumber = explicitRows.length > 0
    ? Math.max(...explicitRows.map(row => row.number))
    : mainRows.length
  const allExplicit = mainRows.length > 0 && explicitRows.length === mainRows.length
  return {
    mainRows,
    extraRows,
    mainCount: periodNumbers.size + unnumbered,
    segmentCount: mainRows.length,
    maxNumber,
    allExplicit,
    unit: explicitRows[0]?.unit ?? '集',
  }
}

/** 全剧集数：取所有线路里最大的正片集号，详情头部、房内标题共用。 */
export function seriesEpisodeTotal(lines: Array<{ episodes?: CmsEpisodeRef[] }>): number {
  let max = 0
  for (const line of lines) max = Math.max(max, buildLineEpisodeMeta(line).maxNumber)
  return max
}

/** 全剧实际可播正片集数：按真实集号跨线路取并集，只算有播放地址的正片；不再拿元数据声称的集数凑数。 */
export function seriesPlayableEpisodeCount(lines: Array<{ episodes?: CmsEpisodeRef[] }>): number {
  const explicitNumbers = new Set<number>()
  const unnumberedKeys = new Set<string>()
  let hasAnyPlayable = false
  for (const line of lines) {
    const meta = buildLineEpisodeMeta(line)
    for (const row of meta.mainRows) {
      if (!row.episode?.url) continue
      hasAnyPlayable = true
      if (row.explicit) explicitNumbers.add(row.number)
      else unnumberedKeys.add(row.episode.name.trim() || `#${row.index}`)
    }
  }
  if (explicitNumbers.size === 0) return hasAnyPlayable ? Math.max(1, unnumberedKeys.size) : 0
  // 有明确集号时，正片集数 = 实际存在 URL 的不同集号；无集号附加段按名称去重后计入。
  return explicitNumbers.size + unnumberedKeys.size
}

/** 缺集对照全剧最大集号计算；只有整条线所有正片都有明确集号时才计算。 */
export function missingNumbersForMeta(meta: LineEpisodeMeta, seriesMax: number): number[] {
  const ceiling = Math.max(meta.maxNumber, seriesMax, 0)
  if (!meta.allExplicit || meta.mainCount === 0 || ceiling > 1000) return []
  const present = new Set(meta.mainRows.map(row => row.number))
  const missing: number[] = []
  for (let number = 1; number <= ceiling; number += 1) {
    if (!present.has(number)) missing.push(number)
  }
  return missing
}

export function formatEpisodeNumber(number: number, unit: EpisodeUnit, part?: string | null): string {
  return `第 ${number} ${unit}${part ? ` ${part}` : ''}`
}

export function formatMissingNumbers(numbers: number[], unit: EpisodeUnit): string {
  const shown = numbers.slice(0, 6)
  const label = `第 ${shown.join('、')} ${unit}`
  return numbers.length > shown.length ? `缺 ${numbers.length} ${unit}（如${label}）` : `缺${label}`
}
