import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CHANGELOG } from '../lib/changelog'

type Props = {
  open: boolean
  onClose: () => void
  version: string
  /** 首页里的 18+ 专区入口收进设置：点开后才回首页渲染成人内容。 */
  onOpenAdultZone?: () => void
}

function formatDate(value?: string): string {
  if (!value) return ''
  const [year, month, day] = value.split('-').map(Number)
  if (!year || !month || !day) return value
  return `${year}年${month}月${day}日`
}

export function SettingsSheet({ open, onClose, version, onOpenAdultZone }: Props) {
  const sheetRef = useRef<HTMLElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const [rendered, setRendered] = useState(open)
  const closing = !open
  const latest = CHANGELOG[0]
  const older = CHANGELOG.slice(1, 8)

  // 关闭时保留 200ms 播退出动画，再真正卸载；系统减弱动态效果时立即卸载。
  useEffect(() => {
    if (open) {
      setRendered(true)
      return
    }
    if (!rendered) return
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    const timer = window.setTimeout(() => setRendered(false), reduced ? 0 : 200)
    return () => window.clearTimeout(timer)
  }, [open, rendered])

  useEffect(() => {
    if (!open) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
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
        closeRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const sheet = sheetRef.current
      if (!sheet) return
      const focusable = Array.from(sheet.querySelectorAll<HTMLElement>(focusableSelector)).filter(
        element => element.getClientRects().length > 0,
      )
      if (focusable.length === 0) {
        event.preventDefault()
        sheet.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const current = document.activeElement as HTMLElement | null
      if (!current || !sheet.contains(current)) {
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
    const focusTimer = window.setTimeout(() => sheetRef.current?.focus({ preventScroll: true }), 0)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', handleKeyDown)
      window.clearTimeout(focusTimer)
      previousFocus?.focus({ preventScroll: true })
    }
  }, [open])

  if (!rendered) return null

  return createPortal(
    <div
      className={`settings-backdrop${closing ? ' is-closing' : ''}`}
      onMouseDown={event => {
        if (closing) return
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className={`settings-sheet${closing ? ' is-closing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        ref={sheetRef}
        tabIndex={-1}
      >
        <span className="settings-grabber" aria-hidden="true" />
        <header className="settings-head">
          <div className="settings-heading">
            <strong>设置</strong>
            <span className="settings-eyebrow">ONLY US</span>
          </div>
          <button className="settings-close" type="button" onClick={onClose} aria-label="关闭设置">
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <path d="M3.2 3.2 12.8 12.8M12.8 3.2 3.2 12.8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            </svg>
          </button>
        </header>
        <div className="settings-body">
          <section className="set-about" aria-label="Only Us">
            <span className="set-app-icon" aria-hidden="true">
              <svg viewBox="0 0 32 32" width="27" height="27">
                <rect x="4" y="7" width="18" height="13" rx="3" fill="currentColor" opacity=".94" />
                <rect x="20" y="13" width="8" height="12" rx="3" fill="currentColor" opacity=".58" />
                <circle cx="9" cy="13.5" r="1.6" fill="#0b0c13" />
                <circle cx="17" cy="13.5" r="1.6" fill="#0b0c13" />
              </svg>
            </span>
            <div className="set-about-text">
              <strong>Only Us</strong>
              <span>两个人的私人影院</span>
            </div>
          </section>

          <dl className="set-list">
            <div className="set-row">
              <dt>版本</dt>
              <dd>V{version}</dd>
            </div>
            <div className="set-row">
              <dt>动效</dt>
              <dd>跟随系统</dd>
            </div>
            <div className="set-row">
              <dt>数据</dt>
              <dd>只存本机</dd>
            </div>
            {onOpenAdultZone && (
              <div className="set-row">
                <dt>18+ 专区</dt>
                <dd>
                  <button
                    type="button"
                    className="set-link-btn"
                    onClick={() => {
                      onOpenAdultZone()
                      onClose()
                    }}
                  >
                    去查看
                  </button>
                </dd>
              </div>
            )}
          </dl>
          <p className="set-footnote">
            片库与进度只保存在这台设备，不上传服务器；动效跟随系统「减弱动态效果」。
          </p>

          {latest && (
            <section className="set-updates" aria-labelledby="set-updates-title">
              <h3 className="set-section-title" id="set-updates-title">最近更新</h3>
              <article className="set-release">
                <header>
                  <strong>V{latest.version}</strong>
                  {latest.date ? <time dateTime={latest.date}>{formatDate(latest.date)}</time> : null}
                </header>
                <ul>
                  {latest.items.map(item => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </article>
              {older.length > 0 && (
                <details className="set-history">
                  <summary>
                    <span>历史版本</span>
                    <i className="set-history-caret" aria-hidden="true" />
                  </summary>
                  <div className="set-history-inner">
                    {older.map(entry => (
                      <article className="set-release is-old" key={entry.version}>
                        <header>
                          <strong>V{entry.version}</strong>
                          {entry.date ? <time dateTime={entry.date}>{formatDate(entry.date)}</time> : null}
                        </header>
                        <ul>
                          {entry.items.map(item => (
                            <li key={item}>{item}</li>
                          ))}
                        </ul>
                      </article>
                    ))}
                  </div>
                </details>
              )}
            </section>
          )}

          <p className="set-sign">只属于你们两个人的私人影院</p>
        </div>
      </section>
    </div>,
    document.body,
  )
}