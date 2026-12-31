import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle } from 'lucide-react'

export type ConfirmRequest = {
  title: string
  description: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  onConfirm: () => void | Promise<unknown>
}

export function ConfirmDialog({
  request,
  onOpenChange,
}: {
  request: ConfirmRequest | null
  onOpenChange: (open: boolean) => void
}) {
  const open = Boolean(request)
  const handleConfirm = () => {
    const current = request
    onOpenChange(false)
    if (current) void current.onConfirm()
  }
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="confirm-backdrop" />
        <Dialog.Content className="confirm-card" aria-describedby="confirm-desc">
          <div className="confirm-head">
            <span className={`confirm-icon${request?.danger ? ' is-danger' : ''}`} aria-hidden="true">
              <AlertTriangle size={18} />
            </span>
            <Dialog.Title asChild>
              <strong className="confirm-title">{request?.title ?? '确认操作'}</strong>
            </Dialog.Title>
          </div>
          <Dialog.Description asChild>
            <p id="confirm-desc" className="confirm-desc">{request?.description}</p>
          </Dialog.Description>
          <div className="confirm-actions">
            <Dialog.Close asChild>
              <button type="button" className="confirm-cancel">{request?.cancelLabel ?? '取消'}</button>
            </Dialog.Close>
            <button
              type="button"
              className={`confirm-ok${request?.danger ? ' is-danger' : ''}`}
              onClick={handleConfirm}
            >
              {request?.confirmLabel ?? '确认'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
