import * as Dialog from '@radix-ui/react-dialog'
import { Play, RotateCcw } from 'lucide-react'

type Props = {
  title: string
  timeLabel: string
  onContinue: () => void
  onRestart: () => void
  onCancel: () => void
}

/** 有旧进度时的续播询问：Radix Dialog 负责焦点圈定、背景 inert 和 Esc 取消。 */
export function ResumePromptDialog({ title, timeLabel, onContinue, onRestart, onCancel }: Props) {
  return (
    <Dialog.Root open onOpenChange={next => { if (!next) onCancel() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="line-gate-backdrop" />
        <Dialog.Content className="line-gate-card is-unknown" aria-labelledby="resume-prompt-title" aria-describedby="resume-prompt-desc">
          <Dialog.Title asChild>
            <strong id="resume-prompt-title" className="line-gate-title">接着上次看，还是从头开始？</strong>
          </Dialog.Title>
          <Dialog.Description asChild>
            <p id="resume-prompt-desc" className="line-gate-desc">
              《{title}》上次看到 {timeLabel}。继续上次会从 {timeLabel} 接着播；从头看从 0:00 开始，双方进度保持一致。
            </p>
          </Dialog.Description>
          <div className="line-gate-actions">
            <button type="button" className="line-gate-switch" onClick={onRestart}>
              <RotateCcw size={15} aria-hidden="true" />
              从头看
            </button>
            <button type="button" className="line-gate-confirm" onClick={onContinue} autoFocus>
              <Play size={15} aria-hidden="true" />
              继续上次（{timeLabel}）
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
