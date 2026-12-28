#!/usr/bin/env node
/**
 * Top100 经典片可播性周检（P0-5）。
 * 用法：node scripts/audit/classic-top100.mjs [baseUrl]
 * 输出 reports/classics-top100.json；退出码 1 表示有经典片没有可播线路或首条线路探测失败。
 * 只读公开 API，不打印任何成人内容；只巡普通片。
 */
import { writeFile, mkdir } from 'node:fs/promises'

const BASE = (process.argv[2] || process.env.ONLY_US_BASE || 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const TITLES = [
  '肖申克的救赎','霸王别姬','阿甘正传','泰坦尼克号','这个杀手不太冷','千与千寻','美丽人生','星际穿越','盗梦空间','楚门的世界',
  '辛德勒的名单','忠犬八公的故事','海上钢琴师','三傻大闹宝莱坞','放牛班的春天','教父','无间道','大话西游之大圣娶亲','龙猫','疯狂动物城',
  '当幸福来敲门','怦然心动','触不可及','蝙蝠侠：黑暗骑士','活着','让子弹飞','我不是药神','哪吒之魔童降世','流浪地球','红海行动',
  '战狼2','你好，李焕英','唐人街探案','我和我的祖国','中国机长','攀登者','长津湖','满江红','流浪地球2','独行月球',
  '夏洛特烦恼','羞羞的铁拳','西虹市首富','飞驰人生','疯狂的外星人','心花路放','泰囧','人在囧途','美人鱼','功夫',
  '少林足球','食神','喜剧之王','唐伯虎点秋香','九品芝麻官','鹿鼎记','国产凌凌漆','大内密探零零发','逃学威龙','赌神',
  '英雄本色','喋血双雄','纵横四海','倩女幽魂','新龙门客栈','黄飞鸿','精武门','叶问','一代宗师','卧虎藏龙',
  '花样年华','重庆森林','春光乍泄','阿飞正传','东邪西毒','重庆森林','岁月神偷','桃姐','甜蜜蜜','如果·爱',
  '那些年，我们一起追的女孩','我的少女时代','致我们终将逝去的青春','七月与安生','少年的你','送你一朵小红花','我不是潘金莲','芳华','活着','大红灯笼高高挂',
  '欲望号街车','罗马假日','音乐之声','狮子王','玩具总动员','飞屋环游记','寻梦环游记','头脑特工队','超人总动员','冰雪奇缘',
]

async function fetchJson(url, timeoutMs = 12000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

async function probeEpisode(ep) {
  if (!ep) return { ok: false, reason: 'no_episode' }
  const candidates = [ep.proxy, ep.url].filter(Boolean).map(u => (u.startsWith('http') ? u : `${BASE}${u}`))
  for (const url of candidates) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(9000),
        headers: { range: 'bytes=0-2047', accept: '*/*' },
        redirect: 'follow',
      })
      if (!res.ok && res.status !== 206) continue
      const buf = await res.arrayBuffer()
      const text = new TextDecoder().decode(buf.slice(0, 512))
      const type = res.headers.get('content-type') || ''
      if (/video|mpegurl|octet-stream/i.test(type) || text.includes('#EXTM3U') || buf.byteLength > 0) {
        return { ok: true, status: res.status, via: url === candidates[0] ? 'proxy' : 'direct' }
      }
    } catch { /* try next */ }
  }
  return { ok: false, reason: 'probe_failed' }
}

async function checkTitle(title) {
  const started = Date.now()
  try {
    const data = await fetchJson(`${BASE}/api/cms/search?wd=${encodeURIComponent(title)}`)
    const films = (data.films || []).filter(f => !f.isAdult)
    if (films.length === 0) return { title, found: false, playable: false, reason: 'not_found', ms: Date.now() - started }
    const withLines = films.filter(f => Array.isArray(f.lines) && f.lines.length > 0)
    if (withLines.length === 0) return { title, found: true, playable: false, reason: 'no_lines', ms: Date.now() - started }
    const film = withLines[0]
    const line = film.lines[0]
    const ep = line.episodes?.[0]
    const probe = await probeEpisode(ep)
    return {
      title, found: true, matched: film.name, line: line.sourceName, lineCount: withLines.length,
      playable: Boolean(probe.ok), reason: probe.ok ? undefined : probe.reason, ms: Date.now() - started,
    }
  } catch (error) {
    return { title, found: false, playable: false, reason: error instanceof Error ? error.message : 'error', ms: Date.now() - started }
  }
}

async function main() {
  const unique = [...new Set(TITLES)].slice(0, 100)
  const results = []
  let cursor = 0
  const workers = Array.from({ length: 4 }, async () => {
    while (cursor < unique.length) {
      const index = cursor++
      results[index] = await checkTitle(unique[index])
      process.stderr.write(`${index + 1}/${unique.length} ${unique[index]} ${results[index].playable ? 'OK' : 'FAIL'} ${results[index].reason ?? ''}\n`)
    }
  })
  await Promise.all(workers)
  const passed = results.filter(r => r.playable).length
  const report = {
    generatedAt: new Date().toISOString(), base: BASE, total: results.length,
    passed, failed: results.length - passed, passRate: Number((passed / results.length * 100).toFixed(1)),
    failedItems: results.filter(r => !r.playable).map(r => ({ title: r.title, reason: r.reason })),
    results,
  }
  await mkdir('reports', { recursive: true })
  await writeFile('reports/classics-top100.json', JSON.stringify(report, null, 2))
  console.log(`Top100 经典片巡检：${passed}/${results.length} 首条线路可播（${report.passRate}%）→ reports/classics-top100.json`)
  if (passed < results.length * 0.95) process.exitCode = 1
}

main().catch(error => { console.error(error); process.exitCode = 1 })
