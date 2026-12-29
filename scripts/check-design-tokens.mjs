/**
 * 设计 token 防回退检查（1.8.12 · A1 第二步；1.8.21 起覆盖 design-system.css）
 *
 * 四件事：
 * 1) design-system.css :root 必须存在 DESIGN.md 规定的新设计令牌（唯一权威）；
 * 2) index.css :root 旧兼容 token 必须保留原值，防止旧组件/回滚层缺变量；
 * 3) 源码里已经迁移过的颜色/字号/圆角，不得再在 index.css 或 design-system.css 写回硬编码字面量（必须用 var(--*)）；
 * 4) 存量设计债（hex 种类、字号种类、圆角种类、毛玻璃、keyframes）不得超过预算，防止越改越多。
 *
 * 用法：node scripts/check-design-tokens.mjs
 * 退出码：0 通过；1 发现回退/超预算。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import postcss from 'postcss'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const FILES = ['src/index.css', 'src/design-system.css']

/* 1.8.21 收敛后：design-system.css 的 :root 是视觉令牌唯一权威。 */
const DESIGN_REQUIRED_TOKENS = {
  '--bg-0': '#0c0c0f',
  '--bg-1': '#16161a',
  '--bg-2': '#1e1e22',
  '--bg-3': '#28282e',
  '--bg-4': '#323239',
  '--bg-warm': '#131209',
  '--ink-1': '#ffffff',
  '--ink-strong': '#f5f7fb',
  '--ink-title-end': '#98a1b3',
  '--ink-2': 'rgba(255, 255, 255, 0.72)',
  '--ink-3': 'rgba(255, 255, 255, 0.52)',
  '--ink-4': 'rgba(255, 255, 255, 0.36)',
  '--ink-action': '#e2e5ee',
  '--ink-sub': '#8c96a8',
  '--white-hover': '#e8e8e8',
  '--bg-input': '#18181d',
  '--gold': '#f2c14e',
  '--badge-cool': '#d9e4ff',
  '--badge-adult': '#ffd8cf',
  '--danger-text': '#ff9d96',
  '--danger-soft': '#ffb4ae',
  '--brand-deep': '#b93a3f',
  '--action-bg': '#1c1c1f',
  '--action-bg-hover': '#26262a',
  '--action-ink-soft': '#cce8ff',
  '--hairline': 'rgba(255, 255, 255, 0.08)',
  '--hairline-strong': 'rgba(255, 255, 255, 0.16)',
  '--surface-1': 'var(--bg-1)',
  '--surface-2': 'var(--bg-2)',
  '--surface-float': 'rgba(24, 24, 24, 0.72)',
  '--brand': '#e5484d',
  '--brand-strong': '#ff7b80',
  '--brand-soft': 'rgba(229, 72, 77, 0.16)',
  '--brand-line': 'rgba(229, 72, 77, 0.52)',
  '--ok': '#4ade80',
  '--warn': '#fbbf24',
  '--danger': '#ff6b63',
  '--text-xs': '0.75rem',
  '--text-sm': '0.875rem',
  '--text-base': '1rem',
  '--text-lg': '1.125rem',
  '--text-xl': '1.25rem',
  '--text-2xl': '1.5rem',
  '--text-3xl': '1.875rem',
  '--text-4xl': '2.25rem',
  '--text-5xl': '3rem',
  '--text-6xl': '3.75rem',
  '--s-0': '0px',
  '--s-1': '2px',
  '--s-2': '4px',
  '--s-3': '8px',
  '--s-4': '12px',
  '--s-5': '16px',
  '--s-6': '24px',
  '--s-7': '32px',
  '--s-8': '40px',
  '--s-9': '48px',
  '--s-10': '64px',
  '--s-11': '80px',
  '--s-12': '96px',
  '--r-xs': '4px',
  '--r-sm': '4px',
  '--r-md': '8px',
  '--r-lg': '8px',
  '--r-xl': '12px',
  '--r-2xl': '16px',
  '--r-3xl': '24px',
  '--r-full': '9999px',
  '--ease-out': 'cubic-bezier(0.22, 1, 0.36, 1)',
  '--dur-fast': '150ms',
  '--dur-base': '220ms',
  '--enter-step': '60ms',
  '--dur-hover': '240ms',
  '--dur-move': '280ms',
  '--dur-reveal': '280ms',
  '--bg': 'var(--bg-0)',
  '--surface': 'var(--bg-1)',
  '--border': 'var(--hairline)',
  '--primary': 'var(--brand)',
  '--info': '#5b8def',
  '--accent-violet': '#8b7cff',
  '--shadow-card': '0 16px 40px -16px rgba(0, 0, 0, 0.72)',
  '--shadow-lift': '0 24px 56px -18px rgba(0, 0, 0, 0.85)',
  '--shadow-pop': '0 32px 80px -24px rgba(0, 0, 0, 0.9)',
  '--muted': 'var(--ink-2)',
  '--muted-2': 'var(--ink-3)',
  '--line': 'var(--hairline)',
  '--panel': 'var(--bg-2)',
  '--panel-strong': 'var(--bg-3)',
  '--accent': 'var(--brand)',
  '--accent-2': '#5eead4',
}

/* index.css 旧兼容层：保留旧组件引用的语义 token 原值，作为 legacy 层回滚兜底。 */
const LEGACY_REQUIRED_TOKENS = {
  '--color-bg': '#07080c',
  '--color-bg-deep': '#08090d',
  '--color-surface-solid': '#14161d',
  '--color-text': '#f5f7fb',
  '--color-text-muted': '#98a1b3',
  '--color-text-subtle': '#8791a3',
  '--color-text-strong': '#ffffff',
  '--color-scrim': '#000000',
  '--color-accent': '#8b7cff',
  '--color-accent-soft': '#5eead4',
  '--color-line': 'rgba(255, 255, 255, 0.09)',
  '--color-panel': 'rgba(255, 255, 255, 0.055)',
  '--color-panel-strong': 'rgba(255, 255, 255, 0.085)',
  '--color-rating': '#f5c451',
  '--color-success': '#5eead4',
  '--color-warning': '#f5c76b',
  '--color-danger': '#ff7b7b',
  '--text-display': '44px',
  '--text-h1': '28px',
  '--text-h2': '20px',
  '--text-title': '16px',
  '--text-body': '15px',
  '--text-body-sm': '13px',
  '--text-caption': '12px',
  '--text-micro': '11px',
  '--text-mono': 'var(--text-caption)',
  '--radius-sm': '8px',
  '--radius-md': '12px',
  '--radius-lg': '16px',
  '--radius-pill': '9999px',
  '--motion-fast': '150ms',
  '--motion-base': '220ms',
  '--ease-out': 'cubic-bezier(0.2, 0.8, 0.2, 1)',
  '--muted': 'var(--color-text-muted)',
  '--muted-2': 'var(--color-text-subtle)',
  '--line': 'var(--color-line)',
  '--panel': 'var(--color-panel)',
  '--panel-strong': 'var(--color-panel-strong)',
  '--accent': 'var(--color-accent)',
  '--accent-2': 'var(--color-accent-soft)',
}

const COLOR_MAP = {
  '#f5f7fb': '--color-text',
  '#8b7cff': '--color-accent',
  '#5eead4': '--color-accent-soft',
  '#f5c451': '--color-rating',
  '#ff7b7b': '--color-danger',
  '#98a1b3': '--color-text-muted',
  '#8791a3': '--color-text-subtle',
  '#07080c': '--color-bg',
  '#08090d': '--color-bg-deep',
  '#14161d': '--color-surface-solid',
  '#ffffff': '--color-text-strong',
  '#fff': '--color-text-strong',
  '#000000': '--color-scrim',
  '#000': '--color-scrim',
}
const FONT_MAP = {
  '11px': '--text-micro',
  '12px': '--text-caption',
  '13px': '--text-body-sm',
  '15px': '--text-body',
  '16px': '--text-title',
  '20px': '--text-h2',
  '28px': '--text-h1',
  '44px': '--text-display',
}
const RADIUS_MAP = {
  '10px': '--radius-sm',
  '14px': '--radius-md',
  '22px': '--radius-lg',
  '999px': '--radius-pill',
}

/* 存量设计债预算：只允许下降，不允许上升；下降后请同步收紧预算与 DESIGN.md。 */
/* 1.8.21：覆盖 index.css + design-system.css 两份样式表后的合并口径。 */
const BUDGET = {
  hexDecls: 0,
  hexUnique: 0,
  rawColorsOutsideRoot: 0,
  spaceLiterals: 0,
  fontSizeLiterals: 336,
  fontSizeUnique: 55,
  radiusLiterals: 0,
  radiusUnique: 0,
  backdropFilters: 87,
  keyframes: 64,
}
const SPACE_PROP = /^(margin|padding)(-(top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?$|^(gap|row-gap|column-gap)$/

const norm = v => String(v ?? '').trim().replace(/\s+/g, ' ')
const rootTokensByFile = new Map()
const violations = []
const hexSet = new Set()
const fontSet = new Set()
const radiusSet = new Set()
let hexDecls = 0
let fontSizeLiterals = 0
let radiusLiterals = 0
let backdropFilters = 0
let keyframes = 0
let rawColorDecls = 0
let rawColorOccurrences = 0
let spaceLiterals = 0

for (const relPath of FILES) {
  const cssPath = join(root, relPath)
  const raw = readFileSync(cssPath, 'utf8')
  const ast = postcss.parse(raw, { from: cssPath })
  const rootTokens = new Map()
  rootTokensByFile.set(relPath, rootTokens)

  ast.walkRules(rule => {
    const isRootRule = rule.selector.split(',').some(s => s.trim() === ':root')
    if (!isRootRule) return
    rule.walkDecls(d => {
      if (d.prop.startsWith('--')) rootTokens.set(d.prop, norm(d.value))
    })
  })
  ast.walkAtRules('keyframes', () => { keyframes++ })
  ast.walkDecls(decl => {
    const parent = decl.parent
    const isRootDecl = parent?.type === 'rule' && parent.selector.split(',').some(s => s.trim() === ':root')
    if (isRootDecl || decl.prop.startsWith('--')) return

    const value = norm(decl.value)
    const line = decl.source?.start?.line ?? '?'
    const colorMatches = [...value.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)]
    if (colorMatches.length) {
      rawColorDecls++
      rawColorOccurrences += colorMatches.length
      violations.push(`${relPath}:${line} 裸色值 ${colorMatches[0][0]} 必须走语义 CSS 变量（${decl.prop}: ${value}）`)
    }
    for (const m of value.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
      const hex = m[0].toLowerCase()
      hexDecls++
      hexSet.add(hex)
      if (COLOR_MAP[hex]) violations.push(`${relPath}:${line} 颜色 ${m[0]} 改用 var(${COLOR_MAP[hex]})（${decl.prop}: ${value}）`)
    }
    if (SPACE_PROP.test(decl.prop) && !decl.prop.startsWith('--')) {
      const isSr = parent?.type === 'rule' && /\.sr-only/.test(parent.selector)
      const cleaned = value.replace(/var\(--s-\d+\)/g, '').replace(/calc\([^)]*\)|max\([^)]*\)|min\([^)]*\)|clamp\([^)]*\)|env\([^)]*\)/g, '')
      for (const m of cleaned.matchAll(/-?\d*\.?\d+px/g)) {
        if (isSr && m[0] === '-1px') continue
        spaceLiterals++
        violations.push(`${relPath}:${line} 间距 ${m[0]} 不在 4px 刻度（${decl.prop}: ${value}）`)
      }
    }
    if (decl.prop === 'font-size' && !value.startsWith('var(')) {
      fontSizeLiterals++
      fontSet.add(value)
      if (FONT_MAP[value]) violations.push(`${relPath}:${line} 字号 ${value} 改用 var(${FONT_MAP[value]})`)
    }
    if (decl.prop === 'border-radius' && !value.startsWith('var(') && value !== '0' && !value.startsWith('0 ') && !['inherit', 'initial', 'unset'].includes(value)) {
      radiusLiterals++
      radiusSet.add(value)
      if (RADIUS_MAP[value]) violations.push(`${relPath}:${line} 圆角 ${value} 改用 var(${RADIUS_MAP[value]})`)
    }
    if (decl.prop.includes('backdrop-filter')) backdropFilters++
  })
}

const designRoot = rootTokensByFile.get('src/design-system.css')
const legacyRoot = rootTokensByFile.get('src/index.css')

if (!designRoot.has('--font-sans') || !String(designRoot.get('--font-sans')).includes('Manrope')) {
  violations.push('design-system.css :root 缺少 Manrope --font-sans')
}
for (const [token, expected] of Object.entries(DESIGN_REQUIRED_TOKENS)) {
  if (!designRoot.has(token)) {
    violations.push(`design-system.css :root 缺少语义 token ${token}（期望 ${expected}）`)
  } else if (designRoot.get(token) !== norm(expected)) {
    violations.push(`design-system.css ${token} 被改为 ${designRoot.get(token)}，期望 ${norm(expected)}（改设计需先改 DESIGN.md 与本检查）`)
  }
}
for (const [token, expected] of Object.entries(LEGACY_REQUIRED_TOKENS)) {
  if (!legacyRoot.has(token)) {
    violations.push(`index.css :root 缺少旧兼容 token ${token}（期望 ${expected}）`)
  } else if (legacyRoot.get(token) !== norm(expected)) {
    violations.push(`index.css ${token} 被改为 ${legacyRoot.get(token)}，期望 ${norm(expected)}（旧兼容层请勿改值）`)
  }
}

const metrics = {
  hexDecls,
  rawColorsOutsideRoot: rawColorDecls,
  spaceLiterals,
  hexUnique: hexSet.size,
  fontSizeLiterals,
  fontSizeUnique: fontSet.size,
  radiusLiterals,
  radiusUnique: radiusSet.size,
  backdropFilters,
  keyframes,
}
for (const [key, budget] of Object.entries(BUDGET)) {
  if (metrics[key] > budget) violations.push(`设计债 ${key}=${metrics[key]} 超过预算 ${budget}（只许下降，不许上升）`)
}

if (violations.length) {
  console.error(`[design] FAIL · ${violations.length} 项违例：`)
  for (const v of violations.slice(0, 40)) console.error(` - ${v}`)
  if (violations.length > 40) console.error(` - … 其余 ${violations.length - 40} 项省略`)
  process.exit(1)
}

console.log(
  `[design] PASS · 覆盖 ${FILES.length} 份样式 · 设计 token ${designRoot.size} 个 / 旧兼容 token ${legacyRoot.size} 个 · 违禁字面量 0 · 设计债 ` +
  `hex ${hexDecls}处/${hexSet.size}种（预算 ${BUDGET.hexDecls}/${BUDGET.hexUnique}） · ` +
  `裸色值 ${rawColorDecls}处/${rawColorOccurrences}次（预算 ${BUDGET.rawColorsOutsideRoot}） · 间距刻度外 ${spaceLiterals}处（预算 ${BUDGET.spaceLiterals}） · ` +
  `字号字面量 ${fontSizeLiterals}处/${fontSet.size}种（预算 ${BUDGET.fontSizeLiterals}/${BUDGET.fontSizeUnique}） · ` +
  `圆角字面量 ${radiusLiterals}处/${radiusSet.size}种（预算 ${BUDGET.radiusLiterals}/${BUDGET.radiusUnique}） · ` +
  `backdrop ${backdropFilters} · keyframes ${keyframes}`,
)