#!/usr/bin/env node
/**
 * 评分池回归：用内存 SQLite + 模拟 TMDB/豆瓣 验证
 * 1) 只增不减（降分/缺海报/查不到都不删行）
 * 2) 过期降权（新鲜条目排在过期高分之前）
 * 3) 定时复核（批次轮转、24h 内不重复占用批次、刷新时间可查）
 * 4) 缓存补池收所有真实评分（>0）且有海报的条目，高分读取仍按 ≥7.0 过滤
 */
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(new URL('..', import.meta.url).pathname)
const source = readFileSync(path.join(root, 'functions/lib/cms-enrich.ts'), 'utf8')
if (/DELETE\s+FROM\s+cms_rating_pool\b/i.test(source)) throw new Error('评分池源码仍含 DELETE，违反只增不减')

const outDir = mkdtempSync(path.join(tmpdir(), 'rating-pool-check-'))
const outFile = path.join(outDir, 'cms-enrich.mjs')
await build({
  entryPoints: [path.join(root, 'functions/lib/cms-enrich.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: outFile,
  logLevel: 'silent',
})
const { readRatedPool, refreshRatingPool, getRatingPoolStatus } = await import(pathToFileURL(outFile).href)

function wrapDb(db) {
  return {
    prepare(sql) {
      let params = []
      const stmt = {
        bind(...args) { params = args; return stmt },
        async all() { return { results: db.prepare(sql).all(...params) } },
        async first() { return db.prepare(sql).get(...params) ?? null },
        async run() {
          const res = db.prepare(sql).run(...params)
          return { success: true, meta: { changes: Number(res.changes || 0) } }
        },
      }
      return stmt
    },
  }
}

const DAY = 24 * 60 * 60 * 1000
const now = Date.now()
const db = new DatabaseSync(':memory:')
db.exec(`
CREATE TABLE cms_rating_pool (pool_key TEXT PRIMARY KEY, rating REAL NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE cms_tmdb_cache (cache_key TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL);
`)
const env = { ROOM_DB: wrapDb(db), TMDB_API_KEY: 'test', TMDB_API_BASE: 'https://tmdb.test/3' }

function entry(name, rating, updatedAt, poster = 'https://img.test/p.jpg', year = '2026') {
  return {
    key: name.toLowerCase().replace(/\s+/g, ''),
    name,
    sourceName: name,
    year,
    episodeCount: 1,
    lineCount: 1,
    siteCount: 1,
    enrichment: {
      source: 'tmdb',
      tmdbId: Math.abs([...name].reduce((n, c) => n * 31 + c.charCodeAt(0), 7)) % 999999,
      poster,
      overview: '',
      year: Number(year),
      voteAverage: rating,
      voteCount: 200,
      genres: ['剧情'],
      title: name,
    },
    updatedAt,
  }
}
function insertPool(row) {
  const key = `v3:${row.sourceName.toLowerCase()}|${row.year}`
  db.prepare('INSERT INTO cms_rating_pool (pool_key, rating, data, updated_at) VALUES (?, ?, ?, ?)')
    .run(key, row.enrichment.voteAverage, JSON.stringify(row), row.updatedAt)
}
function insertCache(name, rating, poster) {
  const row = entry(name, rating, now, poster ?? 'https://img.test/p.jpg')
  const key = `v3:${name.toLowerCase()}|${row.year}`
  db.prepare('INSERT INTO cms_tmdb_cache (cache_key, data, expires_at) VALUES (?, ?, ?)')
    .run(key, JSON.stringify({ tmdbChecked: true, tmdb: row.enrichment }), now + 30 * DAY)
}

// 池子初始：1 条过期高分、2 条新鲜达标、1 条无海报（历史遗留）
insertPool(entry('Old Classic', 9.4, now - 200 * DAY))
insertPool(entry('Fresh Film', 7.2, now - 5 * DAY))
insertPool(entry('Drop Film', 8.6, now - 190 * DAY))
insertPool(entry('No Poster Film', 8.0, now - 2 * DAY, ''))
// 缓存：1 条达标、1 条低分、1 条无海报
insertCache('Cache Add', 8.1)
insertCache('Cache Low', 6.4)
insertCache('Cache No Poster', 8.8, '')

// 读取：新鲜 7.2 应排在过期 9.4 前面，且无海报条目不返回
const before = await readRatedPool(env, 7.0, 10)
if (before.length !== 3) throw new Error(`readRatedPool 预期 3 条（无海报过滤），实际 ${before.length}`)
if (before[0].name !== 'Fresh Film' || before.at(-1).name !== 'Drop Film') {
  throw new Error(`过期降权排序不符：${before.map(x => x.name).join(' > ')}`)
}

// 模拟上游：Old Classic 复核 9.5 达标；Drop Film 复核降到 6.1；No Poster Film 上游失败
const calls = []
globalThis.fetch = async url => {
  const text = String(url)
  calls.push(text)
  if (text.startsWith('https://tmdb.test/3/search/multi')) {
    const q = new URL(text).searchParams.get('query') || ''
    if (q === 'Old Classic') {
      return new Response(JSON.stringify({ results: [{ id: 101, media_type: 'movie', title: 'Old Classic', release_date: '2026-01-01', vote_average: 9.5, vote_count: 500, poster_path: '/old.jpg', overview: '' }] }), { status: 200 })
    }
    if (q === 'Drop Film') {
      return new Response(JSON.stringify({ results: [{ id: 102, media_type: 'movie', title: 'Drop Film', release_date: '2026-05-01', vote_average: 6.1, vote_count: 300, poster_path: '/drop.jpg', overview: '' }] }), { status: 200 })
    }
    return new Response(JSON.stringify({ results: [] }), { status: 200 })
  }
  return new Response('', { status: 503 })
}

// 第一轮：batch=1，应先复核最旧的 Old Classic；同时缓存补池
const run1 = await refreshRatingPool(env, { batchSize: 1, scanCache: true })
if (run1.added !== 2) throw new Error(`缓存补池预期 +2（达标 + 低分都入库），实际 ${run1.added}`)
if (run1.checked !== 1 || run1.refreshed !== 1) throw new Error(`首轮复核预期 checked=1 refreshed=1，实际 ${JSON.stringify(run1)}`)
if (run1.total !== 6) throw new Error(`池子行数应只增不减（4+2=6），实际 ${run1.total}`)

// 第二轮：batch=2，应复核最旧的 Drop Film（降分）与 Cache Add（上游失败），都不删行
const dropBefore = db.prepare("SELECT rating, updated_at FROM cms_rating_pool WHERE pool_key = 'v3:drop film|2026'").get()
const run2 = await refreshRatingPool(env, { batchSize: 2, scanCache: true })
if (run2.checked !== 2 || run2.kept !== 1 || run2.failed !== 1) {
  throw new Error(`第二轮应 checked=2 kept=1 failed=1，实际 ${JSON.stringify(run2)}`)
}
if (run2.total !== 6) throw new Error(`失败/降分不得删行，实际总数 ${run2.total}`)
const dropAfter = db.prepare("SELECT rating, updated_at FROM cms_rating_pool WHERE pool_key = 'v3:drop film|2026'").get()
if (dropAfter.rating !== dropBefore.rating || dropAfter.updated_at !== dropBefore.updated_at) {
  throw new Error('降分条目被改写了原行（应只记核对、保留原行降权）')
}

// 第三轮：补核对剩余三条（No Poster Film / Cache Add / Cache Low）
const run3 = await refreshRatingPool(env, { batchSize: 4, scanCache: true })
if (run3.checked !== 3 || run3.total !== 6) throw new Error(`第三轮应 checked=3 且总行数不变，实际 ${JSON.stringify(run3)}`)

// 第四轮：24h 内所有候选都核对过，不应再外呼
const callsBefore = calls.length
const run4 = await refreshRatingPool(env, { batchSize: 4, scanCache: true })
if (run4.checked !== 0) throw new Error(`24h 内不应重复复核，实际 checked=${run4.checked}`)
if (calls.length !== callsBefore) throw new Error('无候选时仍发出了外网请求')

const status = await getRatingPoolStatus(env)
if (status.total !== 6 || status.lastRefreshAt !== run4.lastRefreshAt || !status.lastRefreshAt) {
  throw new Error(`状态接口字段不符：${JSON.stringify(status)}`)
}
if (status.qualifying !== 4) throw new Error(`达标数预期 4（Old/Drop 原行/Fresh/Cache Add），实际 ${status.qualifying}`)
if (status.stale !== 1) throw new Error(`过期数预期 1（Drop Film 降分保留原行），实际 ${status.stale}`)

console.log(JSON.stringify({
  ok: true,
  poolRows: status.total,
  qualifying: status.qualifying,
  stale: status.stale,
  addedByCache: run1.added,
  checkedRuns: [run1.checked, run2.checked, run3.checked, run4.checked],
  lastRefreshAt: new Date(status.lastRefreshAt).toISOString(),
  noDeleteInSource: true,
}, null, 2))
rmSync(outDir, { recursive: true, force: true })
