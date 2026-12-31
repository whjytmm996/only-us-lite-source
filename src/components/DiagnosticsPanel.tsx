import { useCallback, useEffect, useState } from 'react'
import { clearDiagnostics, listDiagnostics, type DiagnosticRecord } from '../lib/db'
import { APP_VERSION } from '../version'
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog'

const SCOPE_LABEL: Record<string, string> = {
  player: '播放',
  app: '界面',
  network: '网络',
  room: '房间',
}

const STAGE_LABEL: Record<string, string> = {
  probe: '探测源',
  manifest: '清单',
  playlist: '播放列表',
  fragment: '分片',
  key: '密钥',
  decode: '解码',
  native: '原生播放',
  network: '网络',
  runtime: '脚本',
  request: '请求',
  socket: '连接',
}

const SCOPE_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'player', label: '播放' },
  { id: 'app', label: '界面' },
  { id: 'network', label: '网络' },
  { id: 'room', label: '房间' },
] as const

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function clockOf(at: number): string {
  const d = new Date(at)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fullOf(at: number): string {
  const d = new Date(at)
  const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}-`
  return `${year}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clockOf(at)}`
}

function durationOf(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds)) return ''
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

/** 老 Safari / 非安全上下文没有 navigator.clipboard，退回临时 textarea 选中复制。 */
function fallbackCopy(text: string): boolean {
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

function scopeOf(row: DiagnosticRecord): string {
  return row.scope ?? 'player'
}

/** 一条记录压成给人看的两三行，粘到微信里不用再解释。 */
function lineOf(row: DiagnosticRecord, index: number): string {
  const head = `[${index + 1}] ${fullOf(row.at)} · ${SCOPE_LABEL[scopeOf(row)] ?? scopeOf(row)} · ${
    STAGE_LABEL[row.stage] ?? row.stage
  }${row.httpStatus ? ` ${row.httpStatus}` : ''}`
  const who = [row.filmTitle, row.sourceName].filter(Boolean).join(' · ')
  const pos = row.position ? `播到 ${durationOf(row.position)}${row.duration ? `/${durationOf(row.duration)}` : ''}` : ''
  const tail = [who, pos, row.roomCode ? `房 ${row.roomCode}` : '', row.reason].filter(Boolean).join(' | ')
  const detail = row.detail ? `\n    ${row.detail}` : ''
  return `${head}\n    ${tail}${detail}`
}

function toText(rows: DiagnosticRecord[]): string {
  const header = [
    `Only Us 诊断 · V${APP_VERSION} · ${fullOf(Date.now())}`,
    `UA: ${navigator.userAgent}`,
    `共 ${rows.length} 条（新 → 旧）`,
    '',
  ].join('\n')
  return header + rows.map(lineOf).join('\n\n')
}

function toJson(rows: DiagnosticRecord[]): string {
  return JSON.stringify(
    {
      app: 'only-us-lite',
      version: APP_VERSION,
      exportedAt: new Date().toISOString(),
      ua: navigator.userAgent,
      records: rows,
    },
    null,
    2,
  )
}

/**
 * 诊断日志。只在后台控制台出现——放播放端一是没人看，二是把内部字段摊给普通用户，
 * 只会让"这次怎么又卡了"变成"这一堆英文是什么"。
 */
export function DiagnosticsPanel({ onOpenSecurity }: { onOpenSecurity?: () => void } = {}) {
  // null = 还没读完，区别于"读到了但是空的"
  const [rows, setRows] = useState<DiagnosticRecord[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [scope, setScope] = useState<string>('all')
  const [notice, setNotice] = useState('')
  const [openId, setOpenId] = useState('')
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)

  const load = useCallback(async () => {
    try {
      setRows(await listDiagnostics(500))
    } catch {
      setRows([])
      setNotice('读不到本机日志')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const reload = async () => {
    setBusy(true)
    await load()
    setBusy(false)
  }

  const all = rows ?? []
  const visible = scope === 'all' ? all : all.filter(row => scopeOf(row) === scope)

  const copyAll = async () => {
    const text = toText(visible)
    try {
      await navigator.clipboard.writeText(text)
      setNotice(`已复制 ${visible.length} 条`)
    } catch {
      setNotice(fallbackCopy(text) ? `已复制 ${visible.length} 条` : '复制被浏览器拦了，改用「导出 JSON」')
    }
  }

  const exportFile = () => {
    const blob = new Blob([toJson(visible)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    const d = new Date()
    link.href = url
    link.download = `onlyus-diagnostics-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(
      d.getHours(),
    )}${pad(d.getMinutes())}.json`
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    setNotice('已导出 JSON')
  }

  const wipe = () => {
    setConfirm({
      title: '清除本机诊断日志',
      description: `清除本机保存的 ${all.length} 条诊断日志？只删日志，不动片库和观看进度。`,
      confirmLabel: '清除日志',
      danger: true,
      onConfirm: async () => {
        try {
          await clearDiagnostics()
          setRows([])
          setOpenId('')
          setNotice('已清除本机日志')
        } catch {
          setNotice('清除失败')
        }
      },
    })
  }

  return (
    <div className="diag-board">
      <div className="diag-actions">
        <div className="diag-filters">
          {SCOPE_FILTERS.map(item => {
            const count = item.id === 'all' ? all.length : all.filter(row => scopeOf(row) === item.id).length
            return (
              <button
                key={item.id}
                type="button"
                className={scope === item.id ? 'active' : ''}
                onClick={() => setScope(item.id)}
              >
                {item.label}
                {count > 0 && <em>{count}</em>}
              </button>
            )
          })}
        </div>
        <div className="diag-tools">
          <button type="button" className="admin-ghost" onClick={() => void reload()} disabled={busy}>
            {busy ? '读取中…' : '刷新'}
          </button>
          <button type="button" className="admin-ghost" onClick={() => void copyAll()} disabled={visible.length === 0}>
            复制
          </button>
          <button type="button" className="admin-ghost" onClick={exportFile} disabled={visible.length === 0}>
            导出 JSON
          </button>
          <button type="button" className="admin-ghost is-danger" onClick={() => void wipe()} disabled={all.length === 0}>
            清空
          </button>
        </div>
      </div>

      {notice && <p className="diag-notice">{notice}</p>}

      {visible.length === 0 ? (
        <>
          <p className="admin-muted">
            {rows === null
              ? '正在读取…'
              : all.length === 0
                ? '这个浏览器还没有本机诊断日志。只有当这台设备播放出错或脚本报错时才会写入；全站服务端事件看上方「服务端事件」或「安全」页。'
                : '这个分类下没有记录。'}
          </p>
          {rows !== null && all.length === 0 && onOpenSecurity && (
            <div className="diag-empty-actions">
              <button type="button" className="admin-ghost" onClick={onOpenSecurity}>
                查看服务端安全事件
              </button>
            </div>
          )}
        </>
      ) : (
        <ul className="diag-rows">
          {visible.map(row => (
            <li key={row.id}>
              <button type="button" className="diag-row" onClick={() => setOpenId(openId === row.id ? '' : row.id)}>
                <time>{fullOf(row.at)}</time>
                <span className={`diag-chip is-${scopeOf(row)}`}>{SCOPE_LABEL[scopeOf(row)] ?? scopeOf(row)}</span>
                <strong className={row.filmTitle ? '' : 'is-empty'}>
                  {row.filmTitle || (scopeOf(row) === 'player' ? '未知影片' : '—')}
                </strong>
                <span className="diag-stage">{STAGE_LABEL[row.stage] ?? row.stage}</span>
                <span className="diag-reason">{row.reason}</span>
                <span className="diag-carets">{openId === row.id ? '收起' : '详情'}</span>
              </button>
              {openId === row.id && (
                <dl className="diag-detail">
                  <dt>影片</dt>
                  <dd>{row.filmTitle || '未记录'}</dd>
                  <dt>片源</dt>
                  <dd>{row.sourceName || row.sourceId || '未记录'}</dd>
                  <dt>环节</dt>
                  <dd>
                    {SCOPE_LABEL[scopeOf(row)] ?? scopeOf(row)} / {STAGE_LABEL[row.stage] ?? row.stage}
                    {row.httpStatus ? ` · HTTP ${row.httpStatus}` : ''}
                  </dd>
                  {row.position ? (
                    <>
                      <dt>出错位置</dt>
                      <dd>
                        {durationOf(row.position)}
                        {row.duration ? ` / ${durationOf(row.duration)}` : ''}
                      </dd>
                    </>
                  ) : null}
                  {row.roomCode ? (
                    <>
                      <dt>放映室</dt>
                      <dd>{row.roomCode}</dd>
                    </>
                  ) : null}
                  <dt>原始信息</dt>
                  <dd className="diag-raw">{row.reason}</dd>
                  {row.detail ? (
                    <>
                      <dt>附加</dt>
                      <dd className="diag-raw">{row.detail}</dd>
                    </>
                  ) : null}
                  {row.version ? (
                    <>
                      <dt>版本</dt>
                      <dd>{row.version}</dd>
                    </>
                  ) : null}
                  {row.ua ? (
                    <>
                      <dt>设备</dt>
                      <dd className="diag-raw">{row.ua}</dd>
                    </>
                  ) : null}
                </dl>
              )}
            </li>
          ))}
        </ul>
      )}

      {visible.length > 0 && (
        <p className="diag-foot">
          本机共 {all.length} 条{visible.length !== all.length ? `，当前筛选显示 ${visible.length} 条` : ''}，最多保留 500 条。同样的错误 1 分钟内只记一次，不会因为死循环把库写满。
        </p>
      )}
      <ConfirmDialog request={confirm} onOpenChange={next => { if (!next) setConfirm(null) }} />
    </div>
  )
}
