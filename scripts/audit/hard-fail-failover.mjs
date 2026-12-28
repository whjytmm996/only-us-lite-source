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

const search = await (await fetch(`${BASE}/api/cms/search?wd=${encodeURIComponent('流浪地球')}`)).json()
const film = (search.films || []).find(f => (f.lines || []).length >= 2)
const pool = []
for (const line of film.lines) {
  const ep = (line.episodes || [])[0]
  if (!ep?.proxy) continue
  const host = new URL(ep.url).hostname
  if (pool.some(item => item.host === host)) continue
  pool.push({ line, ep, host, url: BASE + ep.proxy })
}
// B 优先金鹰：换线必须换到一条真的能出帧的线，否则测的是「B 也不通」，不是换线逻辑。
const fallback = pool.find(item => /kuktxu/.test(item.host))
const primary = pool.find(item => item.host !== fallback?.host)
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
    if (h === B.host) hitsB += 1
    return route.continue()
  })

  const t0 = Date.now()
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })

  let firstFrameAt = 0
  for (let i = 0; i < 60; i += 1) {
    const snap = await page.evaluate(() => {
      const v = document.querySelector('video')
      const text = document.body.innerText.replace(/\s+/g, ' ')
      const notice = (text.match(/已自动换线|已换到「[^」]+」|已切到「[^」]+」|没加载成功，已切到备用源「[^」]+」/) || [''])[0]
      return { rs: v ? v.readyState : 0, notice, t: v ? Math.round(v.currentTime * 10) / 10 : 0 }
    })
    if (snap.notice) sawNotice = snap.notice
    if (snap.rs >= 2) {
      firstFrameAt = Date.now() - t0
      break
    }
    await sleep(500)
  }

  await page
    .screenshot({ path: `${process.env.SHOTS || '/home/user/shots/daily'}/failover-${mode}.png` })
    .catch(() => {})
  await context.close()

  const pass = firstFrameAt > 0 && hitsB > 0
  return {
    mode,
    pass,
    firstFrameAt,
    hitsA,
    hitsB,
    sawNotice,
    // blocked 的上界取 25 秒：8 秒无首帧起换线 + 金鹰这条线冷启动实测 12–16 秒才出帧。
    // 早先按 15 秒卡，金鹰一冷就假失败（1.3.47 跑出 15435ms、1.3.48 跑出 16391ms，两次都是同一原因）。
    rule: mode === 'blocked' ? 'A 请求 ≤3 次 + 25 秒内出帧' : '8 秒起换线 + 20 秒内出帧',
    budgetOk: mode === 'blocked' ? hitsA <= 3 && firstFrameAt > 0 && firstFrameAt <= 25000 : hitsB > 0 && firstFrameAt > 0 && firstFrameAt <= 20000,
  }
}

// SCENARIOS=blocked 只跑一个场景：每日体检要快，blocked 已经覆盖「源站硬拒绝→换线」这条主路径。
const only = (process.env.SCENARIOS || '').split(',').map(s => s.trim()).filter(Boolean)
const modes = only.length ? only : ['blocked', 'hang']
const results = []
for (const mode of modes) results.push(await run(mode))
for (const r of results) {
  console.log(
    `\n[${r.pass && r.budgetOk ? 'PASS' : 'FAIL'}] ${r.mode}：首帧 ${r.firstFrameAt || '-'}ms，A 请求 ${r.hitsA} 次，B 请求 ${r.hitsB} 次，提示「${r.sawNotice || '无'}」`,
  )
}
await browser.close()
if (results.some(r => !r.pass || !r.budgetOk)) process.exit(1)
