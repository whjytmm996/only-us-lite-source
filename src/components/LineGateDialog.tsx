import { createPortal } from 'react-dom'
import { useNativeDialog } from '../lib/use-native-dialog'

type Props = {
  sourceName: string
  cleanliness: 'unknown' | 'dirty'
  onConfirm: () => void
  onSwitch: () => void
  onClose: () => void
}

/**
 * 未抽检 / 已标水印线路开播前的最后一道诚实提示。
 * 不阻止播放，但不让用户在看清楚之前被直接带进有博彩/推广水印的线路。
 */
export function LineGateDialog({ sourceName, cleanliness, onConfirm, onSwitch, onClose }: Props) {
  const dialogRef = useNativeDialog<HTMLDialogElement>()
  const dirty = cleanliness === 'dirty'
  return createPortal(
    <dialog
      ref={dialogRef}
      className="line-gate-backdrop"
      aria-label="线路提示"
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
    >
      <section className="line-gate-card" role="alertdialog" aria-labelledby="line-gate-title" aria-describedby="line-gate-desc">
        <strong id="line-gate-title" className="line-gate-title">
          {dirty ? '这条线路可能有水印，首帧可能含水印' : '这条线路还没抽检，首帧可能含水印'}
        </strong>
        <p id="line-gate-desc" className="line-gate-desc">
          「{sourceName}」{dirty ? '之前被标记过画面水印，' : '没有抽检记录，'}首帧可能带博彩或推广水印。没有已验证干净的线路时，请先选择换线或继续。
        </p>
        <div className="line-gate-actions">
          <button type="button" className="line-gate-switch" onClick={onSwitch}>
            换一条线路
          </button>
          <button type="button" className="line-gate-confirm" onClick={onConfirm}>
            继续播放
          </button>
        </div>
      </section>
    </dialog>,
    document.body,
  )
}