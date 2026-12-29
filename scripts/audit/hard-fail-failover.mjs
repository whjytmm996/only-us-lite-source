/**
 * 1.3.45 回归：源站硬拒绝 / 首帧卡死时的换线行为。
 *
 * 场景 A（blocked）：线路 A 的代理返回 403（上游 444 映射）——
 *   期望不重试三轮，A 最多请求 3 次以内就切到线路 B 并出帧。
 * 场景 B（hang）：线路 A 的代理一直不回（首帧永远不来）——
 *   期望 8 秒自动换线到 B 并出帧（不依赖上层 cms 换线回调）。
 *
 * 用法：BASE=http://127.0.0.1:8788 CHROME_PATH=/usr/local/bin/chromium node scripts/audit/hard-fail-failover.mjs
 */
import { chromium } from 'playwright-core'
import { Agent, ProxyAgent, setGlobalDispatcher } from 'undici'

// 本机调试常挂系统代理；Node 的 fetch 不读 HTTP_PROXY，必须显式装 dispatcher。
const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY
if (proxy) setGlobalDispatcher(new ProxyAgent(proxy))
// 虚拟机出口 IPv6 偶发不可达；直连时强制 IPv4，避免每日体检偶发 ENETUNREACH。
else setGlobalDispatcher(new Agent({ connect: { family: 4 } }))

const BASE = process.env.BASE || 'http://127.0.0.1:8788'
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i += 1) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}

const wanted = process.env.CMS_FILM || '流浪地球'
let search = await (await fetch(`${BASE}/api/cms/search?wd=${encodeURIComponent(wanted)}`)).json()
let film = (search.films || []).find(f => (f.lines || []).find(line => (line.episodes || []).some(ep => ep.proxy)))
if (!film || !(film.lines || []).some(line => /kuktxu/.test((() => { try { return new URL((line.episodes || []).find(ep => ep.proxy)?.url || '').hostname } catch { return '' } })()))) {
  // 本地回环 / 单源瞬时超时时换一部多线路影片，避免把「上游线路暂时不全」误判成换线逻辑失败。
  for (const name of ['你的名字', '吞噬星空剧场版 血洛大陆']) {
    const alt = await (await fetch(`${BASE}/api/cms/search?wd=${encodeURIComponent(name)}`)).json().catch(() => null)
    const altFilm = (alt?.films || []).find(f => {
      const hosts = (f.lines || []).map(line => { try { return new URL((line.episodes || []).find(ep => ep.proxy)?.url || '').hostname } catch { return '' } })
      return hosts.some(h => /kuktxu/.test(h)) && hosts.some(h => h && !/kuktxu/.test(h))
    })
    if (altFilm) { film = altFilm; search = alt; break }
  }
}
if (!film) throw new Error('找不到至少两条带代理线路的影片')
const pool = []
for (const line of film.lines) {
  const ep = (line.episodes || [])[0]
  if (!ep?.proxy) continue
  const host = new URL(ep.url).hostname
  if (pool.some(item => item.host === host)) continue
  pool.push({ line, ep, host, url: BASE + ep.proxy })
}
// B 优先金鹰：换线必须换到一条真的能出帧的线，否则测的是「B 也不通」，不是换线逻辑。
let fallback = pool.find(item => /kuktxu/.test(item.host)) || pool[0]
let primary = pool.find(item => item.host !== fallback?.host)
if ((!primary || !fallback) && process.env.LOCAL_SYNTHETIC_A === '1' && fallback) {
  // 仅本机 wrangler 回环（upstream 单源瞬时不全）时用合成 A 线验证确认层，不用于生产门禁。
  const fakeLine = { id: 'local-blocked-a', sourceName: '本地阻塞测试线', episodes: [{ name: '第1集', url: 'https://blocked.invalid/stream.m3u8', proxy: `/api/hls?url=${encodeURIComponent('https://blocked.invalid/stream.m3u8')}` }] }
  primary = { line: fakeLine, ep: fakeLine.episodes[0], host: 'blocked.invalid', url: BASE + fakeLine.episodes[0].proxy }
}
if (!primary || !fallback) throw new Error('需要两条不同域名的线路')
const A = primary
const B = fallback
console.log(`线路 A：${A.line.sourceName} (${A.host})`)
console.log(`线路 B：${B.line.sourceName} (${B.host})`)

const ref = (item, index) => ({
  id: `cms-${item.line.id}-e${index + 1}`,
  name: `${item.line.sourceName} · ${item.ep.name}`,
  url: item.url,
})

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

async function run(mode) {
  const code = randCode()
  const clientId = `probe-seed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const state = {
    url: A.url,
    filmId: 'cms-probe-film',
    sourceId: ref(A, 0).id,
    sourceList: [ref(A, 0), ref(B, 0)],
    title: film.name,
    event: 'load',
    time: 0,
    paused: false,
    playbackRate: 1,
    by: clientId,
    clock: 500,
    seq: 1,
    ts: Date.now(),
  }
  const made = await fetch(`${BASE}/api/room/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId, create: true, state, presence: { ready: true, buffering: false } }),
  })
  if (made.status !== 200 && made.status !== 201) throw new Error(`建房失败 ${made.status}`)
  await fetch(`${BASE}/api/room/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId, leave: true, final: false }),
  })

  const context = await browser.newContext({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true })
  const page = await context.newPage()
  let hitsA = 0
  let hitsB = 0
  let sawNotice = ''
  let confirmed = false
  let confirmAt = 0
  let confirmText = ''
  let silentBeforeConfirm = 0
  await page.route('**/api/hls**', async route => {
    const u = new URL(route.request().url())
    // 两种代理格式都要认：签名部署是 ?h=host&sig=...，未配密钥的部署是 ?url=<encoded>。
    let h = u.searchParams.get('h') || ''
    if (!h) {
      const target = u.searchParams.get('url') || ''
      try {
        h = new URL(target).hostname
      } catch {
        h = ''
      }
    }
    if (h === A.host) {
      hitsA += 1
      if (mode === 'blocked') {
        return route.fulfill({
          status: 403,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ error: '上游返回 HTTP 444', code: 'hls_proxy_error', upstream: 444, blocked: true }),
        })
      }
      return // hang：永不响应，模拟「首帧永远不来」
    }
    if (h === B.host) {
      hitsB += 1
      if (!confirmed) silentBeforeConfirm += 1
    }
    return route.continue()
  })

  const t0 = Date.now()
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })

  let firstFrameAt = 0
  for (let i = 0; i < 80; i += 1) {
    const snap = await page.evaluate(() => {
      const v = document.querySelector('video')
      const text = document.body.innerText.replace(/\s+/g, ' ')
      const notice = (text.match(/已自动换线|已换到「[^」]+」|已切到「[^」]+」|没加载成功，已切到备用源「[^」]+」|首帧可能含水印/) || [''])[0]
      const overlay = document.querySelector('.room-failure-veil')
      const btn = overlay ? [...overlay.querySelectorAll('button')].find(b => /换到未抽检线路|换到可能有水印线路/.test(b.innerText)) : null
      return { rs: v ? v.readyState : 0, notice, overlay: (overlay?.innerText || '').replace(/\s+/g, ' ').trim(), btnText: btn?.innerText?.trim() || '' }
    })
    if (snap.notice) sawNotice = snap.notice
    if (snap.overlay && snap.btnText) confirmText = snap.overlay
    if (snap.btnText && !confirmed) {
      confirmed = true
      confirmAt = Date.now() - t0
      await page.getByRole('button', { name: /换到(?:未抽检|可能有水印)线路/ }).first().click().catch(() => {})
      await sleep(300)
      continue
    }
    if (snap.rs >= 2 && confirmed) {
      firstFrameAt = Date.now() - t0
      break
    }
    await sleep(500)
  }

  await page
    .screenshot({ path: `${process.env.SHOTS || '/home/user/shots/daily'}/failover-${mode}.png` })
    .catch(() => {})
  await context.close()

  // 1.9.4 P0-2：A 死线后不许静默跳到未抽检/已标水印的 B；停在确认层「首帧可能含水印」，
  // 用户点「换到未抽检/可能有水印线路」后才真正请求 B 并出帧。
  const pass = firstFrameAt > 0 && hitsB > 0 && confirmed && silentBeforeConfirm === 0 && /首帧可能含水印/.test(confirmText)
  return {
    mode,
    pass,
    firstFrameAt,
    confirmAt,
    hitsA,
    hitsB,
    sawNotice,
    confirmText,
    silentBeforeConfirm,
    rule: 'A 失败后不静默切未抽检/脏线，先确认「首帧可能含水印」，确认后 25 秒内出帧',
    budgetOk: pass && firstFrameAt - confirmAt <= 25000,
  }
}

// SCENARIOS=blocked 只跑一个场景：每日体检要快，blocked 已经覆盖「源站硬拒绝→换线」这条主路径。
const only = (process.env.SCENARIOS || '').split(',').map(s => s.trim()).filter(Boolean)
const modes = only.length ? only : ['blocked', 'hang']
const results = []
for (const mode of modes) results.push(await run(mode))
for (const r of results) {
  console.log(
    `\n[${r.pass && r.budgetOk ? 'PASS' : 'FAIL'}] ${r.mode}：首帧 ${r.firstFrameAt || '-'}ms（确认时点 ${r.confirmAt || '-'}ms），A 请求 ${r.hitsA} 次，B 请求 ${r.hitsB} 次（确认前静默 ${r.silentBeforeConfirm} 次），确认块「${r.confirmText || '无'}」，提示「${r.sawNotice || '无'}」`,
  )
}
await browser.close()
if (results.some(r => !r.pass || !r.budgetOk)) process.exit(1)
