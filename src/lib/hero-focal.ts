import type { CSSProperties } from 'react'

/**
 * Hero 背景每片一份焦点（focal point）。
 *
 * 首页 Hero 是 5:1 左右的横幅窗口，16:9 剧照会被上下裁掉一大段；统一 28% 会把
 * 人脸（吞噬星空 / 你的名字。）或画面主体（复仇者联盟5）直接裁没。
 * 新增 Hero 片目时在这里补一条；没有记录的片回退到安全默认值：纵向 32%、居中、不缩放。
 *
 * y：object-position 纵向百分比（0 顶部，100 底部）
 * zoom：背景图宽度倍率，>=1（>1 时从左侧裁右侧，避免左侧文字区出现空白）
 * shiftX：整张背景向右平移的宽度百分比（>=0；左侧由同图模糊层补位，文字区压暗）
 */
type HeroFocal = {
  y: number
  zoom?: number
  shiftX?: number
  note?: string
}

const HERO_FOCAL_POINTS: Record<string, HeroFocal> = {
  铁拳教育: {
    y: 0,
    zoom: 1,
    shiftX: 0,
    note: '三人头部都贴着画面上沿（0%-22%），默认 32% 会把女生和右侧男教师头顶切掉；焦点压到顶部，标题落在左侧墙面',
  },
  复仇者联盟5: {
    y: 64,
    zoom: 1.05,
    shiftX: 0,
    note: '主体人物在画面中下方（约 61%-86%），28% 只能看到彩窗、人物被整体裁掉；标题结束 x≈715，人物落在 x≈1010',
  },
  沙丘3: {
    y: 15,
    zoom: 1.06,
    shiftX: 10,
    note: '左右两人下半身站位、人脸在 24%-26%；原 28% 顶到额头上沿，右移 10% 让左侧人物离开标题',
  },
  吞噬星空: {
    y: 4,
    zoom: 1,
    shiftX: 0,
    note: '主角人脸贴近画面上沿（约 13%），28% 起始裁切直接切头；焦点提到顶部保住整张脸',
  },
  '你的名字。': {
    y: 8.5,
    zoom: 1,
    shiftX: 16.5,
    note: '两人头部在 6%-26%；右移 16.5% 把左侧男生脸移出标题文字区，女生仍完整在右侧',
  },
  '哆啦A梦：大雄与龙骑士': {
    y: 32,
    zoom: 1,
    shiftX: 8,
    note: '大雄脸在原图横向约 76%（x≈970），默认居中时标题末尾正压住脸；右移 8% 把脸移出 560px 标题区，右侧哆啦A梦仍保留大半',
  },
  '蜘蛛侠：崭新之日': {
    y: 60,
    zoom: 1.04,
    shiftX: 0,
    note: '5:1 窗口装不下上下两个头：保住右侧真人脸（约 64%），标题落在左侧战衣上而不是脸上',
  },
}

function normalizeTitle(title: string): string {
  return title.replace(/[\s\u200b-\u200d\ufeff]/g, '').trim()
}

export function heroFocalFor(title: string): HeroFocal {
  return HERO_FOCAL_POINTS[normalizeTitle(title)] ?? { y: 32, zoom: 1, shiftX: 0 }
}

export function heroFocalStyle(title: string): CSSProperties {
  const focal = heroFocalFor(title)
  const zoom = Math.max(1, focal.zoom ?? 1)
  const shiftX = Math.max(0, focal.shiftX ?? 0)
  return {
    ['--hero-focal-y' as string]: `${focal.y}%`,
    ['--hero-zoom' as string]: String(zoom),
    ['--hero-shift-x' as string]: `${shiftX}%`,
    ['--hero-focal-title' as string]: `"${normalizeTitle(title)}"`,
  }
}
