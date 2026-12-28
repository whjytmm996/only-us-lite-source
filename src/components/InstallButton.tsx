import { useEffect, useState } from 'react'

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const DISMISS_KEY = 'only-us-install-dismissed'

function isStandalone(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  )
}

// 添加到桌面。入口常驻首页（已安装 / 用户关闭后不再出现），不依赖 Chrome 何时触发 beforeinstallprompt：
// 有原生弹窗就走原生；没有（iOS / 事件未触发）就给出对应浏览器的操作指引。
export function InstallButton() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null)
  const [installed, setInstalled] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [ios, setIos] = useState(false)
  const [showHint, setShowHint] = useState(false)

  useEffect(() => {
    setInstalled(isStandalone())
    setDismissed(localStorage.getItem(DISMISS_KEY) === '1')
    // iPadOS 13+ 的 UA 伪装成 Mac，靠触控点数识别。
    setIos(/iphone|ipad|ipod/i.test(navigator.userAgent) || (/mac/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1))
    const onPrompt = (event: Event) => {
      event.preventDefault()
      setDeferred(event as BeforeInstallPromptEvent)
    }
    const onInstalled = () => {
      setInstalled(true)
      setDeferred(null)
    }
    window.addEventListener('beforeinstallprompt', onPrompt)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  if (installed || dismissed) return null

  const onClick = async () => {
    if (deferred) {
      await deferred.prompt()
      const choice = await deferred.userChoice
      if (choice.outcome === 'accepted') setInstalled(true)
      setDeferred(null)
      return
    }
    setShowHint(value => !value)
  }

  const dismiss = () => {
    setDismissed(true)
    setShowHint(false)
    localStorage.setItem(DISMISS_KEY, '1')
  }

  return (
    <div className="install-wrap">
      <button className="install-btn" type="button" onClick={onClick} aria-expanded={showHint}>
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
          <path d="M12 3v10m0 0 4-4m-4 4-4-4M5 17v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span>添加到桌面</span>
      </button>
      <button className="install-dismiss" type="button" onClick={dismiss} aria-label="不再提示">
        <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
          <path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
      {showHint && (
        <div className="install-hint" role="status">
          {ios ? (
            <>点 Safari 底部的 <b>分享</b> 按钮，选 <b>添加到主屏幕</b>，就能像 App 一样全屏使用。</>
          ) : (
            <>打开浏览器菜单（桌面在地址栏右侧，安卓在右上角 <b>⋮</b>），选 <b>安装应用</b> 或 <b>添加到主屏幕</b>。</>
          )}
          <button type="button" onClick={() => setShowHint(false)}>知道了</button>
          {/* 手机顶栏原来挂着一个小 X 表示「不再提示」，没人看得懂那是什么。
             收到气泡里变成明确的文字按钮，顶栏只留一个安装图标。 */}
          <button type="button" className="install-hint-dismiss" onClick={dismiss}>
            不再提示
          </button>
        </div>
      )}
    </div>
  )
}