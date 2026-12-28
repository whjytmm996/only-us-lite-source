#!/usr/bin/env node
/**
 * 构建首页精选片库：只保留两个人都认得的经典/高分/热门片，每条都来自可用的普通采集站。
 * 结果写入 functions/lib/home-curated.json，由 /api/cms/home 在运行时做 TMDB 元数据补齐。
 * 用法：node scripts/build-home-curated.mjs [sources.json] [out.json]
 */
import fs from 'node:fs'
import path from 'node:path'

const SOURCES = process.argv[2] || '/tmp/pool-sources.json'
const OUT = process.argv[3] || 'functions/lib/home-curated.json'
const SEEDS = [
  // 电影
  '肖申克的救赎','霸王别姬','阿甘正传','泰坦尼克号','你的名字','千与千寻','让子弹飞','流浪地球','疯狂动物城','盗梦空间','星际穿越','楚门的世界','这个杀手不太冷','美丽人生','龙猫','无间道','寻梦环游记','复仇者联盟4','哪吒之魔童降世','满江红','你好李焕英','唐人街探案','夏洛特烦恼','功夫','大话西游','我不是药神','消失的她','周处除三害','奥本海默','沙丘','蝙蝠侠：黑暗骑士','教父','飞驰人生2','热辣滚烫',
  // 剧集
  '琅琊榜','甄嬛传','西游记','武林外传','父母爱情','亮剑','庆余年','梦华录','开端','狂飙','漫长的季节','三体','隐秘的角落','沉默的真相','白夜追凶','人民的名义','都挺好','请回答1988','权力的游戏','绝命毒师','老友记','生活大爆炸','神探夏洛克','怪奇物语','鱿鱼游戏','黑镜',
  // 动漫
  '火影忍者','海贼王','进击的巨人','鬼灭之刃','咒术回战','间谍过家家','名侦探柯南','哆啦A梦','灌篮高手','一拳超人','死亡笔记','蜡笔小新',
  // 综艺
  '奔跑吧','极限挑战','向往的生活','明星大侦探','快乐大本营','天天向上','中国好声音','我是歌手','乘风破浪的姐姐','奇葩说','脱口秀大会','令人心动的offer','圆桌派','十三邀','非诚勿扰',
]

const norm = s => String(s || '').toLowerCase().replace(/[\s\-_:：·,，.。!！?？'"“”‘’()（）[\]【】_/|\\]+/g, '')
const keepTitle = title => !/(预告|花絮|特辑|彩蛋|解说|片段|抢先看|幕后)/.test(title)
const sources = JSON.parse(fs.readFileSync(SOURCES, 'utf8'))

async function fetchJson(url, timeoutMs = 8000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' }, signal: ctrl.signal })
    if (!res.ok) return null
    return await res.json()
  } catch { return null } finally { clearTimeout(timer) }
}

function parseLines(source, playFrom, playUrl) {
  const groups = String(playUrl || '').split('$$$')
  const froms = String(playFrom || '').split('$$$')
  const lines = []
  groups.forEach((group, index) => {
    const eps = []
    for (const item of group.split('#')) {
      const entry = item.trim(); if (!entry) continue
      const at = entry.indexOf('$')
      const url = (at >= 0 ? entry.slice(at + 1) : entry).trim()
      if (!/\.m3u8(?:[?#]|$)/i.test(url)) continue
      eps.push(url)
    }
    if (eps.length) lines.push({ from: froms[index]?.trim() || `line${index + 1}`, count: eps.length })
  })
  return lines
}

async function querySource(source, seed) {
  const api = new URL(source.api)
  api.searchParams.set('ac', 'detail'); api.searchParams.set('wd', seed)
  const data = await fetchJson(api.toString())
  return Array.isArray(data?.list) ? data.list : []
}

async function buildSeed(seed) {
  const results = await Promise.all(sources.map(async source => ({ source, list: await querySource(source, seed) })))
  const base = norm(seed)
  const byName = new Map()
  for (const { source, list } of results) {
    for (const vod of list) {
      const name = String(vod.vod_name || '').trim()
      const year = String(vod.vod_year || '').trim().replace(/[^0-9]/g, '').slice(0, 4)
      if (!name || !keepTitle(name)) continue
      const n = norm(name)
      if (n !== base && !(n.startsWith(base) && n.length <= base.length + 6)) continue
      const lines = parseLines(source, vod.vod_play_from, vod.vod_play_url)
      if (!lines.length) continue
      const key = `${n}|${year}`
      let entry = byName.get(key)
      if (!entry) { entry = { name, year, type: String(vod.type_name || '').trim(), poster: String(vod.vod_pic || '').trim(), remarks: String(vod.vod_remarks || '').trim(), sites: new Map(), episodes: 0, exact: n === base }; byName.set(key, entry) }
      if (!entry.poster && vod.vod_pic) entry.poster = String(vod.vod_pic).trim()
      if (!entry.type && vod.type_name) entry.type = String(vod.type_name).trim()
      const maxEp = Math.max(...lines.map(l => l.count))
      entry.episodes = Math.max(entry.episodes, maxEp)
      entry.sites.set(source.id, { name: source.name, lines: lines.length })
    }
  }
  const ranked = [...byName.values()].sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0) || b.sites.size - a.sites.size || b.episodes - a.episodes)
  const best = ranked[0]
  if (!best) return { seed, film: null }
  return { seed, film: { name: best.name, year: best.year, type: best.type, remarks: best.remarks, poster: best.poster, lineCount: [...best.sites.values()].reduce((s, v) => s + v.lines, 0), siteCount: best.sites.size, episodeCount: best.episodes } }
}

async function withLimit(items, limit, fn) {
  const out = new Array(items.length); let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]) }
  }))
  return out
}

const built = await withLimit(SEEDS, 6, buildSeed)
const films = built.filter(x => x.film).map(x => x.film)
fs.writeFileSync(OUT, JSON.stringify(films, null, 2))
console.log(`seeds=${SEEDS.length} matched=${films.length} -> ${OUT}`)
for (const x of built) console.log(x.film ? `OK  ${x.seed} => ${x.film.name} (${x.film.year}) sites=${x.film.siteCount} eps=${x.film.episodeCount}` : `MISS ${x.seed}`)
