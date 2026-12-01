// 逐条检查 cms-sources.json 里的采集站：能不能取到数据、有没有 .m3u8 线路、延迟多少。
// 用法：node scripts/check-cms.mjs [片名]
// 只读接口，不写任何文件；换站就改 functions/lib/cms-sources.json。

import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sources = JSON.parse(await readFile(resolve(root, 'functions/lib/cms-sources.json'), 'utf8'))
const query = (process.argv[2] ?? '行尸走肉').trim()
const TIMEOUT_MS = 8000
const M3U8 = /\.m3u8(?:[?#]|$)/i

/** 按 $$$ 分线路、# 分剧集、$ 分集名和地址，统计纯 .m3u8 的线路与集数。 */
function inspect(playFrom, playUrl) {
  const groups = String(playUrl ?? '').split('$$$')
  const froms = String(playFrom ?? '').split('$$$')
  const lines = []
  groups.forEach((group, index) => {
    let episodes = 0
    for (const item of group.split('#')) {
      const text = item.trim()
      if (!text) continue
      const at = text.indexOf('$')
      const url = (at >= 0 ? text.slice(at + 1) : text).trim()
      if (/^https?:\/\//i.test(url) && M3U8.test(url)) episodes += 1
    }
    if (episodes > 0) lines.push(`${froms[index]?.trim() || `line${index + 1}`}(${episodes})`)
  })
  return lines
}

async function check(source) {
  const api = new URL(source.api)
  api.searchParams.set('ac', 'detail')
  api.searchParams.set('wd', query)
  const started = Date.now()
  try {
    const response = await fetch(api.toString(), {
      headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const ms = Date.now() - started
    if (!response.ok) return { source, ms, ok: false, note: `HTTP ${response.status}` }
    const body = await response.json().catch(() => null)
    const list = Array.isArray(body?.list) ? body.list : []
    const usable = list
      .map(vod => ({ name: String(vod.vod_name ?? ''), lines: inspect(vod.vod_play_from, vod.vod_play_url) }))
      .filter(item => item.lines.length > 0)
    if (usable.length === 0) return { source, ms, ok: false, note: `返回 ${list.length} 条，没有 m3u8 线路` }
    return {
      source,
      ms,
      ok: true,
      note: `${usable.length} 部可播 · 示例「${usable[0].name}」${usable[0].lines.join(' / ')}`,
    }
  } catch (error) {
    return {
      source,
      ms: Date.now() - started,
      ok: false,
      note: error instanceof Error && error.name === 'TimeoutError' ? `${TIMEOUT_MS / 1000} 秒超时` : String(error?.message ?? error),
    }
  }
}

const results = await Promise.all(sources.map(check))
for (const item of results) {
  console.log(`${item.ok ? 'OK  ' : 'FAIL'} ${item.source.name.padEnd(6, '　')} ${String(item.ms).padStart(5)}ms  ${item.note}  ${item.source.api}`)
}

const failed = results.filter(item => !item.ok).length
console.log(`\n${results.length - failed}/${results.length} 个站可用（查询：${query}）`)
if (failed === results.length) {
  console.log('全部失败：先确认本机网络能访问这些域名，再考虑换站（编辑 functions/lib/cms-sources.json）。')
}
process.exit(failed === results.length ? 1 : 0)
