import type { CmsEpisodeRef } from './library'

export type EpisodeUnit = '集' | '期' | '话' | '回'

export type EpisodeRow = {
  index: number
  episode: CmsEpisodeRef
  derived: boolean
  explicit: boolean
  number: number
  unit: EpisodeUnit
}

export type LineEpisodeMeta = {
  mainRows: EpisodeRow[]
  extraRows: EpisodeRow[]
  mainCount: number
  maxNumber: number
  allExplicit: boolean
  unit: EpisodeUnit
}

export const DERIVED_EPISODE_RE = /(预告|花絮|特辑|彩蛋|解说|片段|幕后|抢先看)/
export const EMPTY_LINE_META: LineEpisodeMeta = { mainRows: [], extraRows: [], mainCount: 0, maxNumber: 0, allExplicit: false, unit: '集' }
const MAX_REASONABLE_EPISODE = 5000

/** 从真实集名解析集号：支持「第1集 / 第01集 / 第3期 / EP12 / 12」；解析失败返回 null，由调用方按位置兜底。 */
export function parseEpisodeNumber(rawName: string): { number: number; unit: EpisodeUnit } | null {
  const name = String(rawName ?? '').trim()
  if (!name) return null
  const numbered = /第\s*0*(\d+)\s*([集期话回])/u.exec(name)
  let number = numbered ? Number(numbered[1]) : 0
  let unit = numbered ? (numbered[2] as EpisodeUnit) : '集'
  if (!numbered) {
    const english = /(?:^|[^A-Za-z])(?:EP?|Episode)\s*0*(\d+)\b/i.exec(name)
    const tail = /^0*(\d+)\s*([集期话回])?$/u.exec(name)
    const match = english ?? tail
    if (match) {
      number = Number(match[1])
      unit = ((match[2] as EpisodeUnit | undefined) ?? '集')
    }
  }
  if (!Number.isInteger(number) || number < 1 || number > MAX_REASONABLE_EPISODE) return null
  return { number, unit }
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
    }
  })
  const seenNumbers = new Set<number>()
  const mainRows = rows
    .filter(row => {
      if (row.derived) return false
      if (!row.explicit) return true
      if (seenNumbers.has(row.number)) return false
      seenNumbers.add(row.number)
      return true
    })
    .sort((a, b) => a.number - b.number || a.index - b.index)
  const extraRows = rows.filter(row => row.derived).sort((a, b) => a.index - b.index)
  const explicitRows = mainRows.filter(row => row.explicit)
  const maxNumber = explicitRows.length > 0
    ? Math.max(...explicitRows.map(row => row.number))
    : mainRows.length
  const allExplicit = mainRows.length > 0 && explicitRows.length === mainRows.length
  return {
    mainRows,
    extraRows,
    mainCount: mainRows.length,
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

export function formatEpisodeNumber(number: number, unit: EpisodeUnit): string {
  return `第 ${number} ${unit}`
}

export function formatMissingNumbers(numbers: number[], unit: EpisodeUnit): string {
  const shown = numbers.slice(0, 6)
  const label = `第 ${shown.join('、')} ${unit}`
  return numbers.length > shown.length ? `缺 ${numbers.length} ${unit}（如${label}）` : `缺${label}`
}
