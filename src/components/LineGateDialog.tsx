import { useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle, ArrowRightLeft, Play } from 'lucide-react'

type Props = {
  sourceName: string
  cleanliness: 'unknown' | 'dirty'
  onConfirm: (remember: boolean) => void
  onSwitch: (remember: boolean) => void
  onClose: () => void
}

/**
 * 未抽检 / 已标水印线路开播前的唯一确认：Radix Dialog + 明确语义色。
 * 默认勾选「记住选择」，同一线路确认后不再重复弹；用户取消勾选才会下次再问。
 */
export function LineGateDialog({ sourceName, cleanliness, onConfirm, onSwitch, onClose }: Props) {
  const [remember, setRemember] = useState(true)
  const dirty = cleanliness === 'dirty'
  return (
    <Dialog.Root open onOpenChange={next => { if (!next) onClose() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="line-gate-backdrop" />
        <Dialog.Content
          className={`line-gate-card${dirty ? ' is-dirty' : ' is-unknown'}`}
          aria-labelledby="line-gate-title"
          aria-describedby="line-gate-desc"
        >
          <span className="line-gate-icon" aria-hidden="true"><AlertTriangle size={22} /></span>
          <Dialog.Title asChild>
            <strong id="line-gate-title" className="line-gate-title">
              {dirty ? '这条线路已标水印，首帧可能带推广水印' : '这条线路还没抽检，首帧可能带水印'}
            </strong>
          </Dialog.Title>
          <Dialog.Description asChild>
            <p id="line-gate-desc" className="line-gate-desc">
              「{sourceName}」{dirty ? '之前被标记过画面水印，' : '没有抽检记录，'}首帧可能带博彩或推广水印。可以换一条已验证线路，或确认后继续播放。
            </p>
          </Dialog.Description>
          <label className="line-gate-remember">
            <input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />
            <span>记住选择，这条线路不再提示</span>
          </label>
          <div className="line-gate-actions">
            <button type="button" className="line-gate-switch" onClick={() => onSwitch(remember)}>
              <ArrowRightLeft size={15} aria-hidden="true" />
              换一条线路
            </button>
            <button type="button" className="line-gate-confirm" onClick={() => onConfirm(remember)}>
              <Play size={15} aria-hidden="true" />
              继续播放
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
