import { createPortal } from 'react-dom'
import { useNativeDialog } from '../lib/use-native-dialog'

type Props = {
  title: string
  timeLabel: string
  onContinue: () => void
  onRestart: () => void
  onCancel: () => void
}

/**
 * 有旧进度时的续播询问：明确让用户选「继续上次 / 从头看」，不默认直接跳到旧时间点。
 * 原生 <dialog> 负责焦点圈定、背景 inert 和 Esc 取消。
 */
export function ResumePromptDialog({ title, timeLabel, onContinue, onRestart, onCancel }: Props) {
  const dialogRef = useNativeDialog<HTMLDialogElement>()
  return createPortal(
    <dialog
      ref={dialogRef}
      className="line-gate-backdrop"
      aria-label="续播选择"
      onCancel={event => {
        event.preventDefault()
        onCancel()
      }}
    >
      <section className="line-gate-card" role="alertdialog" aria-labelledby="resume-prompt-title" aria-describedby="resume-prompt-desc">
        <strong id="resume-prompt-title" className="line-gate-title">
          接着上次看，还是从头开始？
        </strong>
        <p id="resume-prompt-desc" className="line-gate-desc">
          《{title}》上次看到 {timeLabel}。继续上次会从 {timeLabel} 接着播；从头看从 0:00 开始，双方进度保持一致。
        </p>
        <div className="line-gate-actions">
          <button type="button" className="line-gate-switch" onClick={onRestart}>
            从头看
          </button>
          <button type="button" className="line-gate-confirm" onClick={onContinue} autoFocus>
            继续上次（{timeLabel}）
          </button>
        </div>
      </section>
    </dialog>,
    document.body,
  )
}
