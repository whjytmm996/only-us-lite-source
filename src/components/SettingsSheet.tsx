import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CHANGELOG } from '../lib/changelog'

type Props = {
  open: boolean
  onClose: () => void
  version: string
  children: ReactNode
}

export function SettingsSheet({ open, onClose, version, children }: Props) {
  const sheetRef = useRef<HTMLElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    if (!open) return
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
    const focusTimer = window.setTimeout(() => sheetRef.current?.focus(), 0)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', handleKeyDown)
      window.clearTimeout(focusTimer)
    }
  }, [open])

  if (!open) return null

  return createPortal(
    <div
      className="settings-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="settings-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        ref={sheetRef}
        tabIndex={-1}
      >
        <header className="settings-head">
          <div>
            <strong>设置</strong>
          </div>
          <div className="settings-head-actions">
            <span className="settings-version">V{version}</span>
            <button className="ghost settings-close" type="button" onClick={onClose} aria-label="关闭设置">
              关闭
            </button>
          </div>
        </header>
        <div className="settings-body">
          {children}
          {/* 两个人的站不需要弹窗通告，但会想知道「又改了什么」。默认收起，点开才占地方。 */}
          <details className="settings-changelog">
            <summary>更新记录</summary>
            <ol>
              {CHANGELOG.map(entry => (
                <li key={entry.version}>
                  <h4>
                    V{entry.version}
                    {entry.date ? <time dateTime={entry.date}>{entry.date}</time> : null}
                  </h4>
                  <ul>
                    {entry.items.map(item => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </li>
              ))}
            </ol>
          </details>
        </div>
      </section>
    </div>,
    document.body,
  )
}
