#!/usr/bin/env node
/**
 * 离线为首页精选片单补齐 TMDB 元数据（海报/横图/简介/评分/类型）。
 * 走生产 /api/catalog/search（不接触 TMDB 密钥），结果直接写回 functions/lib/home-curated.json，
 * 让 /api/cms/home 运行时零上游请求、不受 Worker 单次 50 个子请求限制。
 */
import fs from 'node:fs'
const FILE = process.argv[2] || 'functions/lib/home-curated.json'
const OUT = process.argv[3] || FILE
const BASE = process.argv[4] || 'https://only-us-lite.pages.dev'
const items = JSON.parse(fs.readFileSync(FILE, 'utf8'))

const norm = s => String(s || '').toLowerCase().replace(/[\s\-_:：·,，.。!！?？'"“”‘’()（）[\]【】_/|\\]+/g, '')
  .replace(/(?:第[0-9一二三四五六七八九十百]+(?:季|部)|season[0-9]+|s[0-9]{1,2})$/i, '')
  .replace(/^(?:新|后宫)(?=.)/, '')
const yearOf = y => { const h = String(y || '').match(/\d{4}/); return h ? Number(h[0]) : undefined }

async function search(q) {
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 20000)
  try {
    const res = await fetch(`${BASE}/api/catalog/search?q=${encodeURIComponent(q)}`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: ctrl.signal })
    if (!res.ok) return []
    const data = await res.json()
    return Array.isArray(data.results) ? data.results : []
  } catch { return null } finally { clearTimeout(timer) }
}

function pick(results, item) {
  const base = norm(item.name)
  const cmsYear = yearOf(item.year)
  let best = null
  for (const r of results) {
    const mediaType = r.mediaType === 'tv' ? 'tv' : r.mediaType === 'movie' ? 'movie' : null
    if (!mediaType || !r.tmdbId) continue
    const title = norm(r.title || '')
    if (!title) continue
    const exact = title === base
    const contains = title.includes(base) || base.includes(title)
    if (!exact && !contains) continue
    if (!exact && title.length > base.length + 3) continue
    if (/(幕后|特别篇|剧场版|花絮|预告|解说)/.test(r.title || '')) continue
    const candYear = yearOf(r.year)
    const diff = cmsYear && candYear ? Math.abs(cmsYear - candYear) : -1
    const maxDiff = mediaType === 'tv' ? (exact ? 25 : 8) : 2
    if (diff >= 0 && diff > maxDiff) continue
    const typeMatch = (item.episodeCount || 1) > 1 ? mediaType === 'tv' : mediaType === 'movie'
    let score = exact ? 100 : 45
    if (diff === 0) score += 40; else if (diff > 0) score += Math.max(0, 20 - diff * 6)
    if (typeMatch) score += 25
    if (!best || score > best.score) best = { score, r, mediaType }
  }
  return best
}

const enriched = []
for (const item of items) {
  const query = item.name.replace(/(?:第[0-9一二三四五六七八九十百]+(?:季|部)|season\s*[0-9]+)/ig, '').trim() || item.name
  let results = await search(query)
  for (let attempt = 0; attempt < 3 && results === null; attempt += 1) { await new Promise(r => setTimeout(r, 800 * (attempt + 1))); results = await search(query) }
  results = results || []
  const hit = pick(results, item)
  if (!hit) { console.log('MISS', item.name); continue }
  const r = hit.r
  if (!r.poster || !r.overview) { console.log('NODATA', item.name); continue }
  enriched.push({
    ...item,
    tmdb: {
      tmdbId: r.tmdbId,
      tmdbMediaType: hit.mediaType,
      title: r.title || item.name,
      poster: r.poster,
      ...(r.backdrop ? { backdrop: r.backdrop.replace('/w780/', '/w1280/') } : {}),
      overview: r.overview,
      ...(typeof r.voteAverage === 'number' && r.voteAverage > 0 ? { voteAverage: r.voteAverage } : {}),
      genres: Array.isArray(r.genres) ? r.genres : [],
    },
  })
  console.log('OK', item.name, '=>', r.title, r.year, hit.mediaType, r.voteAverage)
  await new Promise(r => setTimeout(r, 500))
}
fs.writeFileSync(OUT, JSON.stringify(enriched, null, 2))
const cats = {}
for (const e of enriched) { const key = e.tmdb.tmdbMediaType; cats[key] = (cats[key] || 0) + 1 }
console.log(`enriched=${enriched.length}/${items.length}`, cats)
