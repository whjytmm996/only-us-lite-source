/**
 * 1.3.46 回归：直连 / 代理两条通道的分流。
 *
 * 场景 manifest：线路 A 的直连清单被源站拒（403）——
 *   期望先试站内代理（/api/hls?h=A 至少 1 次），代理也被拒才判死换线。
 * 场景 frag：清单正常、分片被拒（403）——
 *   期望完全不走代理（/api/hls 命中 0 次），直接换到线路 B 出帧。
 *   这是本次改动的核心：分片能播到中途说明 CORS 是通的，换出口只会换来一个更差的 IP。
 *
 * 用法：BASE=https://only-us-lite.pages.dev node scripts/audit/channel-split.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.BASE || 'http://127.0.0.1:8788').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const SHOT_DIR = process.env.SHOT_DIR || '.'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const randCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let s = ''
  for (let i = 0; i < 6; i += 1) s += chars[Math.floor(Math.random() * chars.length)]
  return s
}

const search = await (await fetch(`${BASE}/api/cms/search?wd=${encodeURIComponent('流浪地球')}`)).json()
const film = (search.films || []).find(f => (f.lines || []).length >= 2)
if (!film) throw new Error('没搜到多线路影片')

// A：随便一条能拿到直连+代理的线；B：优先金鹰（已知对浏览器可达），保证换线后真能出帧。
const collect = []
for (const line of film.lines) {
  const ep = (line.episodes || [])[0]
  if (!ep?.url || !ep?.proxy) continue
  const host = new URL(ep.url).hostname
  if (collect.some(item => item.host === host)) continue
  collect.push({ line, ep, host })
}
const A = collect.find(item => !/kuktxu/.test(item.host))
const B = collect.find(item => /kuktxu/.test(item.host) && item.host !== A?.host) ?? collect.find(item => item.host !== A?.host)
if (!A || !B) throw new Error('需要两条不同域名的线路')
console.log(`线路 A：${A.line.sourceName} (${A.host})`)
console.log(`线路 B：${B.line.sourceName} (${B.host})`)

const ref = (item, useProxy = false) => ({
  id: `cms-${item.line.id}-e1`,
  name: `${item.line.sourceName} · ${item.ep.name}`,
  url: useProxy ? BASE + item.ep.proxy : item.ep.url,
  proxyUrl: BASE + item.ep.proxy,
  directUrl: item.ep.url,
})

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

const fakePlaylist = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:4.0,
https://${A.host}/probe-frag/1.ts
#EXTINF:4.0,
https://${A.host}/probe-frag/2.ts
#EXTINF:4.0,
https://${A.host}/probe-frag/3.ts
#EXT-X-ENDLIST
`

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': '*',
  'cache-control': 'no-store',
}

async function run(mode) {
  const code = randCode()
  const clientId = `probe-seed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  // direct 场景：一开始就在代理地址上（proxyOnly 线路的常态），验证代理被拒后能不能回退直连。
  const startUrl = mode === 'direct' ? BASE + A.ep.proxy : A.ep.url
  const state = {
    url: startUrl,
    filmId: 'cms-probe-film',
    sourceId: ref(A).id,
    sourceList: [ref(A, mode === 'direct'), ref(B)],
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

  // serviceWorkers: 'block' —— 否则 5 分钟内的导航会直接吃旧壳，测到的不是刚构建的版本。
  const context = await browser.newContext({
    viewport: { width: 430, height: 932 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  })
  const page = await context.newPage()

  let directHits = 0
  let proxyHits = 0
  let fragHits = 0
  const hitHosts = []

  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    // 站内代理：只计数，真实响应由服务端给（场景里通常是被拒的 403）。
    if (url.pathname === '/api/hls') {
      proxyHits += 1
      hitHosts.push(`${url.searchParams.get('h') || '无h'}${url.searchParams.has('sig') ? '+sig' : ''}`)
      if (mode === 'direct') return route.fulfill({ status: 403, headers: CORS, body: 'blocked' })
      return route.continue()
    }
    if (url.pathname.startsWith('/probe-frag/')) {
      fragHits += 1
      return route.fulfill({ status: 403, headers: CORS, body: 'blocked' })
    }
    if (url.pathname.endsWith('.m3u8') && url.hostname === A.host) {
      directHits += 1
      if (mode === 'manifest') {
        return route.fulfill({ status: 403, headers: CORS, body: 'blocked' })
      }
      return route.fulfill({
        status: 200,
        headers: { ...CORS, 'content-type': 'application/vnd.apple.mpegurl' },
        body: fakePlaylist,
      })
    }
    return route.continue()
  })

  const t0 = Date.now()
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })

  let firstFrameAt = 0
  let notice = ''
  for (let i = 0; i < 50; i += 1) {
    const snap = await page.evaluate(() => {
      const v = document.querySelector('video')
      const text = document.body.innerText.replace(/\s+/g, ' ')
      return {
        rs: v ? v.readyState : 0,
        notice: (text.match(/已自动换线|已切到「[^」]+」|没加载成功，已切到备用源「[^」]+」|改回直连|改走站内代理/) || [''])[0],
      }
    })
    if (snap.notice) notice = snap.notice
    if (snap.rs >= 2) {
      firstFrameAt = Date.now() - t0
      break
    }
    await sleep(500)
  }

  await page.screenshot({ path: `${SHOT_DIR}/channel-${mode}.png` }).catch(() => {})
  await context.close()

  return {
    mode,
    firstFrameAt,
    directHits,
    proxyHits,
    fragHits,
    hitHosts,
    notice,
    pass:
      firstFrameAt > 0 &&
      firstFrameAt <= 30000 &&
      (mode === 'manifest' ? proxyHits >= 1 : mode === 'frag' ? proxyHits === 0 : proxyHits >= 1 && directHits >= 1),
  }
}

const results = [await run('manifest'), await run('frag'), await run('direct')]
for (const r of results) {
  console.log(
    `\n[${r.pass ? 'PASS' : 'FAIL'}] ${r.mode}：首帧 ${r.firstFrameAt || '-'}ms，直连 ${r.directHits} 次，代理 ${r.proxyHits} 次(${r.hitHosts.join(',') || '-'})，分片 ${r.fragHits} 次，提示「${r.notice || '无'}」`,
  )
}
console.log('\n规则：manifest 必须走过代理（≥1）；frag 必须一次代理都没碰（=0）；direct 必须回退过直连（≥1）。')
await browser.close()
if (results.some(r => !r.pass)) process.exit(1)
