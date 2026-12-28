/**
 * 1.3.61 回归：房间里任何人切线路，两端播放器都必须真的换源。
 *
 * 曾经的 bug：本机账本里只认老线路时，房主点另一条线，房间状态和右侧 chip 都变了，
 * 但 Player 里的 preferLocalSource() 又把它拽回老线路——对方换了源，自己这边一动不动。
 *
 * 这里给「房主」预置一份只认 A 线路的健康账本，再让房主点 B：
 * 断言本端 <video> 的 blob 地址变了、B 的 chip 高亮；对端也跟着变。
 * 反向再来一次（对端点 A），确认双向都成立。
 *
 * 只校验「换没换」，不校验新线路能不能出帧——源站可用性由 prod-audit 守。
 *
 * 用法：BASE=https://only-us-lite.pages.dev node scripts/audit/line-switch-follow.mjs
 */
import { chromium } from 'playwright-core'

const BASE = (process.env.BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const CHROME = process.env.CHROME_PATH
  ?? (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/local/bin/chromium')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const randCode = () => Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('')
let failed = 0
const check = (name, ok, detail = '') => {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` · ${detail}` : ''}`)
  if (!ok) failed++
}

const search = await (await fetch(`${BASE}/api/cms/search?wd=${encodeURIComponent(process.env.FILM || '流浪地球')}`)).json()
const film = (search.films || []).find(item => (item.lines || []).length >= 2)
if (!film) throw new Error('采集站没有两条线路的片，换一部再跑')
const pool = []
for (const line of film.lines) {
  const episode = (line.episodes || [])[0]
  if (!episode?.proxy) continue
  const host = new URL(episode.url).hostname
  if (pool.some(item => item.host === host)) continue
  pool.push({ line, episode, host, url: BASE + episode.proxy })
}
if (pool.length < 2) throw new Error('需要两条不同域名的线路')
// 这两条线必须真能出帧：本用例测的是「跟随」，不是「死线换线」。
// 挑已知能过的采集站，避免把「B 线本身挂了」误判成跟随失效。
const GOOD_LINES = (process.env.AUDIT_GOOD_LINES ?? '金鹰,量子,艾旦,魔都,爱坤,360').split(',').filter(Boolean)
const good = pool.filter(item => GOOD_LINES.some(name => item.line.sourceName.includes(name)))
const [A, B] = (good.length >= 2 ? good : pool).slice(0, 2)
console.log(`线路 A：${A.line.sourceName} (${A.host})`)
console.log(`线路 B：${B.line.sourceName} (${B.host})`)

const code = randCode()
const seedId = `e2e-seed-${Date.now()}`
const hostId = `${seedId}-h`.slice(0, 64)
const peerId = `${seedId}-p`.slice(0, 64)
const ref = item => ({ id: `cms-${item.line.id}-e1`, name: `${item.line.sourceName} · ${item.episode.name}`, url: item.url })
const seedState = {
  url: A.url,
  filmId: 'cms-probe-film',
  sourceId: ref(A).id,
  sourceList: [ref(A), ref(B)],
  title: film.name,
  event: 'load',
  time: 10,
  paused: false,
  playbackRate: 1,
  by: seedId,
  clock: 500,
  seq: 1,
  ts: Date.now(),
}
const made = await fetch(`${BASE}/api/room/${code}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ clientId: seedId, create: true, state: seedState, presence: { ready: true, buffering: false } }),
})
if (made.status !== 200 && made.status !== 201) throw new Error(`建房失败 ${made.status}`)
await fetch(`${BASE}/api/room/${code}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ clientId: seedId, leave: true, final: false }),
})

const br = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] })

const open = async (id, ledger) => {
  const ctx = await br.newContext({ viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(({ id, ledger }) => {
    window.sessionStorage.setItem('onlyus.lite.clientId', id)
    if (ledger) window.localStorage.setItem('only-us-line-health', JSON.stringify(ledger))
    // 账本有内存缓存，刷新页面也要保持同一份
  }, { id, ledger })
  const page = await ctx.newPage()
  await page.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.locator('.line-chip').first().waitFor({ state: 'visible', timeout: 20000 })
  return { ctx, page }
}

const snap = page => page.evaluate(() => {
  const video = document.querySelector('video')
  return {
    src: (video?.currentSrc || '').slice(-28),
    rs: video?.readyState ?? -1,
    chips: [...document.querySelectorAll('.line-chip')].map(node => ({
      text: node.textContent.replace(/\s+/g, ' ').trim(),
      current: node.classList.contains('is-current'),
    })),
  }
})

// 房主：本机账本只认 A 能放；B 从没测过。
const host = await open(hostId, { [A.line.id]: { fail: 0, slow: 0, at: Date.now(), ok: 3, ms: 900 } })
await sleep(4000)
const peer = await open(peerId, null)
await sleep(4000)

const hostInit = await snap(host.page)
const peerInit = await snap(peer.page)
check('初始两端都站在 A 线路', hostInit.chips.some(c => c.text.includes(A.line.sourceName) && c.current) &&
  peerInit.chips.some(c => c.text.includes(A.line.sourceName) && c.current), `host=${hostInit.src} peer=${peerInit.src}`)

const clickLine = async (page, name) => {
  const chip = page.locator('.line-chip').filter({ hasText: name }).first()
  await chip.click()
  return chip
}

// 房主 → B
await clickLine(host.page, B.line.sourceName)
let hostAfter = hostInit
let peerAfter = peerInit
for (let i = 0; i < 20; i++) {
  await sleep(1000)
  hostAfter = await snap(host.page)
  peerAfter = await snap(peer.page)
  if (hostAfter.src !== hostInit.src && peerAfter.src !== peerInit.src) break
}
check('房主切 B：本端播放器真的换源', hostAfter.src !== hostInit.src, `${hostInit.src} → ${hostAfter.src}`)
check('房主切 B：chip 高亮跟手', hostAfter.chips.some(c => c.text.includes(B.line.sourceName) && c.current))
check('房主切 B：对端也换源', peerAfter.src !== peerInit.src, `${peerInit.src} → ${peerAfter.src}`)
check('房主切 B：对端 chip 高亮一致', peerAfter.chips.some(c => c.text.includes(B.line.sourceName) && c.current))

// 对端 → A（反向）
await clickLine(peer.page, A.line.sourceName)
let hostBack = hostAfter
let peerBack = peerAfter
for (let i = 0; i < 20; i++) {
  await sleep(1000)
  hostBack = await snap(host.page)
  peerBack = await snap(peer.page)
  if (hostBack.src !== hostAfter.src && peerBack.src !== peerAfter.src) break
}
check('对端切回 A：对端自己换源', peerBack.src !== peerAfter.src, `${peerAfter.src} → ${peerBack.src}`)
check('对端切回 A：房主也跟着换源', hostBack.src !== hostAfter.src, `${hostAfter.src} → ${hostBack.src}`)

await host.page.screenshot({ path: 'shots/probe/line-switch-host.png' }).catch(() => {})
await peer.page.screenshot({ path: 'shots/probe/line-switch-peer.png' }).catch(() => {})
await br.close()
console.log(failed === 0 ? `规则：换线双向跟随（${A.line.sourceName} ⇄ ${B.line.sourceName}），播放器地址确实变化。` : `${failed} 项未过`)
process.exit(failed === 0 ? 0 : 1)