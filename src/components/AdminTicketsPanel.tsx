import { useCallback, useEffect, useState } from 'react'
import { adminApi, type AdminTicket } from '../lib/admin-client'
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog'

const TYPE_LABEL: Record<string, string> = {
  watermark: '有水印',
  unplayable: '播不了',
  wrong_episode: '集序错',
  poster_wrong: '海报错',
  other: '其他',
}
const ACTION_LABEL: Record<string, string> = {
  block_line: '拉黑线路',
  dirty_source: '标脏片源',
  hide_title: '隐藏片目',
  ignore: '忽略',
}
const STATUS_LABEL: Record<string, string> = { open: '待处理', resolved: '已处置', ignored: '已忽略' }

export function AdminTicketsPanel() {
  const [status, setStatus] = useState('open')
  const [tickets, setTickets] = useState<AdminTicket[]>([])
  const [openCount, setOpenCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const result = await adminApi.listTickets(status)
      setTickets(result.tickets)
      setOpenCount(result.openCount)
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取工单失败')
    } finally {
      setLoading(false)
    }
  }, [status])

  useEffect(() => { void load() }, [load])

  const executeResolve = async (ticket: AdminTicket, action: string) => {
    setBusyId(ticket.id)
    setError('')
    try {
      await adminApi.resolveTicket(ticket.id, action)
      setMessage(`工单 #${ticket.id} 已${action === 'ignore' ? '忽略' : '处置'}：${ACTION_LABEL[action]}`)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '处置失败')
    } finally {
      setBusyId(null)
    }
  }

  const resolve = (ticket: AdminTicket, action: string) => {
    if (action === 'ignore') {
      void executeResolve(ticket, action)
      return
    }
    setConfirm({
      title: `处置工单 #${ticket.id}`,
      description: `确认对工单 #${ticket.id} 执行「${ACTION_LABEL[action]}」？`,
      confirmLabel: ACTION_LABEL[action],
      danger: action !== 'ignore',
      onConfirm: () => executeResolve(ticket, action),
    })
  }

  return (
    <section className="admin-panel">
      <div className="admin-panel-head">
        <h2>反馈工单</h2>
        <span>前台「有水印 / 播不了」一键进入这里 · 待处理 {openCount} 条</span>
      </div>
      <div className="admin-inline admin-title-filters">
        {(['open', 'all', 'resolved'] as const).map(item => (
          <button key={item} type="button" className={status === item ? 'admin-switch on' : ''} onClick={() => setStatus(item)}>
            {item === 'open' ? `待处理 ${openCount}` : item === 'all' ? '全部' : '已处置'}
          </button>
        ))}
        <button type="button" onClick={() => void load()} disabled={loading}>刷新</button>
      </div>
      {message && <div className="admin-ok">{message}</div>}
      {error && <div className="admin-error">{error}</div>}
      {loading ? (
        <p className="admin-empty">正在读取工单…</p>
      ) : tickets.length === 0 ? (
        <p className="admin-empty">当前没有{status === 'open' ? '待处理' : ''}工单。</p>
      ) : (
        <table className="admin-table">
          <thead>
            <tr><th>#</th><th>类型</th><th>上下文</th><th>备注</th><th>时间</th><th>状态</th><th>处置</th></tr>
          </thead>
          <tbody>
            {tickets.map(ticket => (
              <tr key={ticket.id}>
                <td>#{ticket.id}</td>
                <td>{TYPE_LABEL[ticket.type] ?? ticket.type}</td>
                <td>
                  <div className="admin-muted-inline">片目：{ticket.title_name ?? ticket.title_id ?? '—'}</div>
                  <div className="admin-muted-inline">片源：{ticket.source_name ?? ticket.source_id ?? '—'}</div>
                  <div className="admin-muted-inline">线路：{ticket.line_id ?? '—'}</div>
                  {ticket.checkpoint && (
                    <div className="admin-muted-inline">
                      水印位置：{ticket.checkpoint === 'start' ? '片头' : ticket.checkpoint === 'mid' ? '中段' : '片尾'}
                      {typeof ticket.time_sec === 'number' ? ` · ${ticket.time_sec}s` : ''}
                    </div>
                  )}
                </td>
                <td>{ticket.note ?? '—'}</td>
                <td>{new Date(ticket.at).toLocaleString()}</td>
                <td>{STATUS_LABEL[ticket.status] ?? ticket.status}{ticket.resolution_action ? ` · ${ACTION_LABEL[ticket.resolution_action] ?? ticket.resolution_action}` : ''}</td>
                <td>
                  {ticket.status === 'open' ? (
                    <div className="admin-inline">
                      {ticket.line_id && <button type="button" disabled={busyId === ticket.id} onClick={() => void resolve(ticket, 'block_line')}>拉黑线路</button>}
                      {ticket.source_id && <button type="button" disabled={busyId === ticket.id} onClick={() => void resolve(ticket, 'dirty_source')}>标脏片源</button>}
                      {ticket.title_name && <button type="button" disabled={busyId === ticket.id} onClick={() => void resolve(ticket, 'hide_title')}>隐藏片目</button>}
                      <button type="button" className="admin-ghost" disabled={busyId === ticket.id} onClick={() => void resolve(ticket, 'ignore')}>忽略</button>
                    </div>
                  ) : (
                    <span className="admin-muted-inline">{ticket.resolved_at ? new Date(ticket.resolved_at).toLocaleString() : '—'}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ConfirmDialog request={confirm} onOpenChange={next => { if (!next) setConfirm(null) }} />
    </section>
  )
}
