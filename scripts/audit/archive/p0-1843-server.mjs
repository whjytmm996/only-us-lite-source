/**
 * 1.8.43 P0-2 服务端首页分桶回归（离线 mock 采集站响应）：
 * - 9.9/10.0 且缺海报或缺年份的条目不进首页推荐池（普通桶/成人桶都不进）；
 * - 补全海报+年份的满分条目正常保留；
 * - 成人片源与「深夜视频」类型条目只进 adultFilms，普通「深夜食堂」不被误伤。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const temp = mkdtempSync(join(tmpdir(), 'only-us-cms-home-'))
const bundle = join(temp, 'cms.mjs')
try {
  execFileSync(
    join(root, 'node_modules', '.bin', 'esbuild'),
    ['functions/lib/cms.ts', '--bundle', '--format=esm', '--platform=node', '--loader:.json=json', `--outfile=${bundle}`],
    { cwd: root, stdio: 'pipe' },
  )
  const { browseCmsHome } = await import(pathToFileURL(bundle).href)
  const rows = [
    { id: 'normal-src', name: '普通源', api: 'https://normal.example/api.php', is_adult: 0 },
    { id: 'adult-src', name: '成人源', api: 'https://adult.example/api.php', is_adult: 1 },
  ]
  const env = {
    ROOM_DB: {
      prepare() {
        return { all: async () => ({ results: rows }) }
      },
    },
  }
  const film = (name, extra = {}) => ({
    vod_name: name,
    vod_year: '2024',
    type_name: '剧情片',
    vod_remarks: 'HD',
    vod_pic: 'https://img.example/poster.jpg',
    vod_score: '8.4',
    vod_time: '2026-12-26 10:00:00',
    vod_play_from: '默认线路',
    vod_play_url: '正片$https://cdn.example/ok.m3u8',
    ...extra,
  })
  const pages = {
    'https://normal.example': {
      list: [
        film('正常电影'),
        film('满分无海报', { vod_score: '10.0', vod_pic: '' }),
        film('满分无年份', { vod_score: '9.9', vod_year: '' }),
        film('满分完整', { vod_score: '10.0' }),
        film('深夜视频测试', { type_name: '深夜视频' }),
        film('深夜食堂', { type_name: '电视剧' }),
      ],
    },
    'https://adult.example': {
      list: [film('纯成人源内容'), film('满分无海报成人', { vod_score: '10.0', vod_pic: '' })],
    },
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async input => {
    const url = String(input)
    const key = Object.keys(pages).find(prefix => url.startsWith(prefix))
    if (!key) return new Response('not found', { status: 404 })
    return new Response(JSON.stringify(pages[key]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const results = []
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: Boolean(ok) })
    console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ` · ${detail}` : ''}`)
  }
  try {
    const home = await browseCmsHome(env)
    const normal = home.films.map(item => item.name)
    const adult = home.adultFilms.map(item => item.name)
    check('普通桶保留正常评分条目与补全海报年份的满分条目', normal.includes('正常电影') && normal.includes('满分完整'), normal.join(' / '))
    check('满分缺海报或缺年份的条目不进普通推荐池', !normal.includes('满分无海报') && !normal.includes('满分无年份'), normal.join(' / '))
    check('成人片源与深夜视频类型不进普通推荐池', !normal.includes('纯成人源内容') && !normal.includes('深夜视频测试'), normal.join(' / '))
    check('普通电视剧「深夜食堂」不被成人类型规则误伤', normal.includes('深夜食堂'), normal.join(' / '))
    check('成人桶保留成人条目并过滤缺海报的满分脏条目', adult.includes('纯成人源内容') && adult.includes('深夜视频测试') && !adult.includes('满分无海报成人'), adult.join(' / '))
    const passed = results.filter(item => item.ok).length
    console.log(`\nSUMMARY ${passed}/${results.length} PASS`)
    if (passed !== results.length) process.exitCode = 1
  } finally {
    globalThis.fetch = originalFetch
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
