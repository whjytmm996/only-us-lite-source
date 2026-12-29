/**
 * 生产文案契约巡检（1.8.5 P0 人称统一 + 异常态分层；1.8.6 进房说明）
 *
 * 直接读生产页面与主 JS 产物，确认用户主提示不再出现工程黑话、人称统一，
 * 并确认技术详情入口已上线。防止后续版本回退到旧文案。
 *
 * 用法：
 *   node scripts/audit/copy-prod-smoke.mjs
 *   AUDIT_BASE=https://only-us-lite.pages.dev node scripts/audit/copy-prod-smoke.mjs --out /home/user/audit-reports/copy-prod-smoke.json
 *
 * 退出码：0 全过，1 有失败，2 探测失败
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const argv = process.argv.slice(2)
const outIndex = argv.indexOf('--out')
const OUT = outIndex >= 0 ? resolve(argv[outIndex + 1] ?? '') : ''
const BASE = (process.env.AUDIT_BASE || process.env.BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')

const results = []
const check = (id, name, ok, detail = '') => {
  results.push({ id, name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${id} · ${name}${detail ? ` · ${detail}` : ''}`)
}

async function fetchText(url) {
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`HTTP ${res.status} · ${url}`)
  return await res.text()
}

let exitCode = 0
try {
  const html = await fetchText(`${BASE}/?audit=${Date.now()}`)
  const assetPaths = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js[^"]*)"/g)].map(match => match[1]))]
  check('bundle', '页面引用了可读取的 JS 产物', assetPaths.length > 0, assetPaths.join(', ') || '无 /assets/*.js')

  let bundle = ''
  for (const path of assetPaths) {
    bundle += '\n' + (await fetchText(`${BASE}${path}`))
  }

  const required = [
    ['pronoun', 'TA 在缓冲，马上继续', '缓冲提示统一为 TA'],
    ['slow-swap', '8 秒没出帧，已自动换到「', '8 秒慢线提示含具体线路'],
    ['slow-swap-named', '没加载成功，已切到备用源「', '死线切换提示含备用线路'],
    ['cast-human', '投屏没成功。确认电视和电脑在同一 Wi-Fi', '投屏失败主提示去 HLS/CORS 术语'],
    ['tech-details', '技术详情', '播放器错误技术细节已折叠'],
    ['join-help', '6 位字母数字，在 TA 发来的邀请链接或消息里', '进房码输入说明已上线'],
  ]
  for (const [id, needle, name] of required) {
    check(id, name, bundle.includes(needle), needle)
  }

  const banned = [
    ['old-pronoun', '她在缓冲，马上继续', '残留女性人称缓冲文案'],
    ['old-slow', '这条线路 8 秒没出首帧', '残留首帧工程提示'],
    ['old-cast', 'HLS 投屏没起来', '残留 HLS 投屏黑话'],
  ]
  for (const [id, needle, name] of banned) {
    check(id, name, !bundle.includes(needle), needle)
  }
} catch (error) {
  console.error(`探测失败：${error instanceof Error ? error.message : String(error)}`)
  exitCode = 2
}

const failed = results.filter(item => !item.ok)
if (exitCode === 0) exitCode = failed.length ? 1 : 0
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS${failed.length ? ` · FAILED ${failed.length}` : ''}`)

if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(
    OUT,
    JSON.stringify({ base: BASE, at: new Date().toISOString(), exitCode, results }, null, 2) + '\n',
  )
}
process.exit(exitCode)