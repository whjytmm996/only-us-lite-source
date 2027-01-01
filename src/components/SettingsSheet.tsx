import * as Dialog from '@radix-ui/react-dialog'
import { Bell, Database, Film, MonitorPlay, Sparkles, X } from 'lucide-react'
import { toast } from 'sonner'
import { CHANGELOG } from '../lib/changelog'
import { DuoMark } from './DuoMark'
import { usePreferences, type AppPreferences } from '../lib/prefs'

type Props = {
  open: boolean
  onClose: () => void
  version: string
}

function formatDate(value?: string): string {
  if (!value) return ''
  const [year, month, day] = value.split('-').map(Number)
  if (!year || !month || !day) return value
  return `${year}年${month}月${day}日`
}

const TOGGLES: Array<{
  key: keyof AppPreferences
  title: string
  hint: string
  icon: typeof MonitorPlay
}> = [
  { key: 'preferHighQuality', title: '画质偏好', hint: '自动选最高清晰度，播放器里仍可手动改', icon: Sparkles },
  { key: 'autoFailover', title: '自动换线', hint: '起播失败按测速/可用顺序自动换，最多试 3 条', icon: MonitorPlay },
  { key: 'syncNotice', title: '同步提示', hint: '换线、接管等房间同步过程给出提示', icon: Bell },
]

export function SettingsSheet({ open, onClose, version }: Props) {
  const [prefs, updatePrefs] = usePreferences()
  const latest = CHANGELOG[0]
  const older = CHANGELOG.slice(1, 8)

  return (
    <Dialog.Root open={open} onOpenChange={next => { if (!next) onClose() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="settings-backdrop" />
        <Dialog.Content className="settings-sheet" aria-label="设置">
          <span className="settings-grabber" aria-hidden="true" />
          <header className="settings-head">
            <div className="settings-heading">
              <Dialog.Title asChild><strong>设置</strong></Dialog.Title>
              <span className="settings-eyebrow">ONLY US</span>
            </div>
            <Dialog.Close asChild>
              <button className="settings-close" type="button" aria-label="关闭设置">
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            </Dialog.Close>
          </header>
          <div className="settings-body">
            <section className="set-about" aria-label="Only Us">
              <span className="set-app-icon" aria-hidden="true"><DuoMark size={30} /></span>
              <div className="set-about-text">
                <strong>Only Us</strong>
                <span>两个人的私人影院</span>
              </div>
            </section>

            <section className="set-prefs" aria-label="播放偏好">
              <h3 className="set-section-title">偏好</h3>
              <ul className="set-list">
                {TOGGLES.map(item => {
                  const Icon = item.icon
                  const checked = prefs[item.key]
                  const switchId = `pref-${item.key}`
                  return (
                    <li className="set-row is-switch" key={item.key}>
                      <span className="set-row-icon" aria-hidden="true"><Icon size={17} /></span>
                      <label className="set-row-text" htmlFor={switchId}>
                        <strong>{item.title}</strong>
                        <span>{item.hint}</span>
                      </label>
                      <span className="set-switch-state" aria-hidden="true">{checked ? '已开启' : '已关闭'}</span>
                      <button
                        id={switchId}
                        type="button"
                        role="switch"
                        aria-checked={checked}
                        aria-label={item.title}
                        className={`set-switch${checked ? ' is-on' : ''}`}
                        onClick={() => {
                          updatePrefs({ [item.key]: !checked })
                          toast.success(`${item.title}已${!checked ? '开启' : '关闭'}`)
                        }}
                      >
                        <span className="set-switch-thumb" aria-hidden="true" />
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>

            <section className="set-info" aria-label="应用信息">
              <h3 className="set-section-title">应用信息</h3>
              <dl className="set-list">
                <div className="set-row is-static">
                  <span className="set-row-icon" aria-hidden="true"><Film size={17} /></span>
                  <dt>版本</dt>
                  <dd>V{version}</dd>
                </div>
                <div className="set-row is-static">
                  <span className="set-row-icon" aria-hidden="true"><Sparkles size={17} /></span>
                  <dt>动效</dt>
                  <dd>跟随系统</dd>
                </div>
                <div className="set-row is-static">
                  <span className="set-row-icon" aria-hidden="true"><Database size={17} /></span>
                  <dt>数据</dt>
                  <dd>只存本机</dd>
                </div>
              </dl>
            </section>
            <p className="set-footnote">
              片库、偏好与进度只保存在这台设备，不上传服务器；动效跟随系统「减弱动态效果」。
            </p>

            {latest && (
              <section className="set-updates" aria-label="更新日志">
                {/* 更新日志整段默认折叠：不展开时只占一行，不再吃掉设置弹窗接近一半的高度。 */}
                <details className="set-history set-updates-fold">
                  <summary>
                    <span className="set-updates-summary">
                      <span>更新日志</span>
                      <em>当前 V{latest.version}</em>
                    </span>
                    <i className="set-history-caret" aria-hidden="true" />
                  </summary>
                  <div className="set-history-inner">
                    <article className="set-release">
                      <header>
                        <strong>V{latest.version}</strong>
                        {latest.date ? <time dateTime={latest.date}>{formatDate(latest.date)}</time> : null}
                      </header>
                      <ul>
                        {latest.items.map(item => <li key={item}>{item}</li>)}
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
                                {entry.items.map(item => <li key={item}>{item}</li>)}
                              </ul>
                            </article>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                </details>
              </section>
            )}

            <p className="set-sign">只属于你们两个人的私人影院</p>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
