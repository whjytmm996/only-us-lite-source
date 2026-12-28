// 滚动显现：只用 IntersectionObserver，不挂 scroll 监听，每个元素只播一次。
// 约定（写在 JSX 上）：
//   data-reveal="block"   文字 / 信息区块：淡入 + 12px 上移
//   data-reveal="card"    海报卡片：translateY(24px) scale(.985) blur(6px) → 清晰；封面图从模糊过渡到清晰
//   data-reveal="stagger" 容器内直接子元素按阅读顺序依次进入（--n 控制延迟）
//   data-reveal-delay="1" 同一行并排的区块错开 60ms，避免整行同时动
// 触发条件：元素约 30% 进入视口。浏览器不支持 IO 或用户开启「减少动态效果」时，
// 不加 html.motion，CSS 里的初始隐藏态不生效，内容直接可见。

const REVEAL_SELECTOR = '[data-reveal="block"], [data-reveal="card"], [data-reveal="stagger"]'
const COVER_SELECTOR = '.catalog-cover.catalog-open'
const TRIGGER_RATIO = 0.3
// 0 起步、5% 一档：高区块（不足 30% 面积但已占 30% 视口）也能及时触发。
const THRESHOLDS = Array.from({ length: 21 }, (_, index) => index * 0.05)

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

/** 站内「减少动效」开关挂在 html.reduce-motion 上（见 lib/prefs.ts）。 */
function motionDisabled(root: HTMLElement): boolean {
  return prefersReducedMotion() || root.classList.contains('reduce-motion')
}

export function initMotion(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (!('IntersectionObserver' in window)) return

  const root = document.documentElement
  const syncRootFlag = () => {
    // html.motion 只负责启用 CSS 里的初始隐藏态：减少动效时撤掉它，内容直接可见。
    root.classList.toggle('motion', !motionDisabled(root))
  }
  syncRootFlag()
  // 站内偏好异步读出来后才加 html.reduce-motion；切开关时同步撤掉 / 恢复。
  new MutationObserver(syncRootFlag).observe(root, { attributes: true, attributeFilter: ['class'] })

  const observers = new WeakMap<Element, IntersectionObserver>()
  const seen = new WeakSet<Element>()
  const seenCovers = new WeakSet<Element>()
  // 海报未加载时的微光只在靠近视口时运行：离屏卡片暂停，不空转 GPU。
  const coverObserver = new IntersectionObserver(
    entries => {
      for (const entry of entries) {
        if (entry.target instanceof HTMLElement) entry.target.dataset.shimmer = entry.isIntersecting ? '1' : '0'
      }
    },
    { rootMargin: '120px 0px', threshold: 0 },
  )

  const revealedEnough = (entry: IntersectionObserverEntry): boolean => {
    if (!entry.isIntersecting) return false
    if (entry.intersectionRatio >= TRIGGER_RATIO) return true
    const viewport = window.innerHeight || root.clientHeight
    const targetHeight = Math.min(entry.boundingClientRect.height, viewport)
    return targetHeight > 0 && entry.intersectionRect.height / targetHeight >= TRIGGER_RATIO
  }

  const watch = (el: Element) => {
    if (seen.has(el)) return
    seen.add(el)
    if (el.getAttribute('data-reveal') === 'stagger') {
      Array.from(el.children).forEach((child, index) => {
        if (child instanceof HTMLElement) child.style.setProperty('--n', String(Math.min(index, 8)))
      })
    }
    const io = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (!revealedEnough(entry)) continue
          entry.target.classList.add('is-in')
          io.unobserve(entry.target)
          observers.delete(entry.target)
        }
      },
      { threshold: THRESHOLDS },
    )
    observers.set(el, io)
    io.observe(el)
  }

  const scan = () => {
    document.querySelectorAll(REVEAL_SELECTOR).forEach(watch)
    document.querySelectorAll(COVER_SELECTOR).forEach(el => {
      if (seenCovers.has(el)) return
      seenCovers.add(el)
      coverObserver.observe(el)
    })
  }

  scan()

  // 搜索结果、详情页、展开全部卡片都是动态插入的：只做轻量的增量扫描。
  let scheduled = false
  const mutation = new MutationObserver(() => {
    if (scheduled) return
    scheduled = true
    window.requestAnimationFrame(() => {
      scheduled = false
      scan()
    })
  })
  mutation.observe(document.body, { childList: true, subtree: true })
}