/**
 * 1.9.26 首页首包快照（仅生产构建注入 index.html）
 *
 * 目标：全新浏览器首次访问时，不等 /api/cms/home + 多轮 /api/cms/recognize 才出卡片。
 * 做法：把仓库内的首页快照 JSON 直接内联到 index.html，并生成一份静态首屏预览
 * （带独立 fp-* 类名与内联关键 CSS，不参与现有审计选择器）。React 启动后读取
 * 同一份 JSON 作为初始状态，立即替换预览；后台再刷新 /api/cms/home 并写当日缓存。
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SNAPSHOT_PATH = join(ROOT, 'src', 'data', 'home-first-packet.json')
const SNAPSHOT_ID = 'only-us-home-snapshot'
const HOME_GENRES = ['动作', '喜剧', '科幻', '剧情', '爱情', '悬疑', '动画', '奇幻', '冒险', '犯罪', '惊悚', '恐怖', '战争', '家庭', '历史', '音乐', '纪录片']
const HOME_CATEGORIES = ['电影', '剧集', '综艺', '动漫']

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function reliableImage(value) {
  return Boolean(
    value &&
      (value.startsWith('/') ||
        /^https?:\/\/image\.tmdb\.org\/t\/p\//i.test(value) ||
        /^https?:\/\/img\d+\.doubanio\.com\/view\/photo\//i.test(value)),
  )
}

function proxyImage(value, size) {
  if (!value) return ''
  const douban = String(value).match(/^https?:\/\/(img\d+\.doubanio\.com)\/(view\/photo\/[a-z0-9_]+\/public\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp))(?:[?#].*)?$/i)
  if (douban) return `/api/poster?u=${encodeURIComponent(`douban:${douban[1]}/${douban[2]}`)}`
  const tmdb = String(value).match(/^(?:https:\/\/image\.tmdb\.org)?(\/t\/p\/[^/]+\/[^?#]+)$/)
  if (tmdb) {
    const path = size ? tmdb[1].replace(/^(\/t\/p\/)[^/]+/, `$1${size}`) : tmdb[1]
    return `/api/poster?u=${encodeURIComponent(path)}`
  }
  if (/^https?:\/\//i.test(String(value))) return `/api/poster?u=${encodeURIComponent(`cms:${value}`)}`
  return String(value)
}

function ratingLabel(film) {
  const source = film.voteSource && film.voteSource !== 'none' ? film.voteSource : film.verifiedBy
  if (typeof film.voteAverage === 'number' && film.voteAverage > 0) {
    return `${source === 'douban' ? '豆瓣' : 'TMDB'} ${film.voteAverage.toFixed(1)}`
  }
  return '暂无评分'
}

function metaLine(film) {
  const parts = []
  if (typeof film.voteAverage === 'number' && film.voteAverage > 0) {
    parts.push(`${film.voteSource === 'douban' || film.verifiedBy === 'douban' ? '豆瓣' : 'TMDB'} ${film.voteAverage.toFixed(1)}`)
  }
  if (film.year) parts.push(String(film.year).slice(0, 4))
  if (film.region) parts.push(film.region)
  if (Array.isArray(film.genres) && film.genres.length) parts.push(film.genres.slice(0, 2).join(' / '))
  return parts.join(' · ')
}

function subLine(film) {
  const year = film.year ? String(film.year).slice(0, 4) : ''
  const category = film.category || (film.type ? String(film.type).slice(0, 8) : '')
  const region = film.region || ''
  const genre = Array.isArray(film.genres) && film.genres.length ? film.genres[0] : ''
  return [year, category, region, genre].filter(Boolean).join(' · ')
}

function pickPreview(data) {
  const yearNow = new Date(Date.now() + 8 * 3600 * 1000).getUTCFullYear()
  const verified = (data.films ?? []).filter(film => {
    if (film.verifiedBy !== 'tmdb' && film.verifiedBy !== 'douban') return false
    const year = Number(String(film.year ?? '').slice(0, 4))
    return !Number.isFinite(year) || year <= yearNow
  })
  const rated = verified
    .filter(film => typeof film.voteAverage === 'number' && film.voteAverage >= 7 && (reliableImage(film.backdrop) || reliableImage(film.poster)))
    .sort((a, b) => (b.voteAverage ?? 0) - (a.voteAverage ?? 0) || String(a.name).localeCompare(String(b.name), 'zh-CN'))
  const hero = rated[0] ?? verified.find(film => reliableImage(film.poster)) ?? verified[0] ?? null
  const heroKey = hero?.key
  const heroTitle = hero?.name
  const tonight = verified
    .filter(film => film.key !== heroKey && film.name !== heroTitle)
    .filter(film => !(typeof film.voteAverage === 'number' && film.voteAverage >= 7))
    .slice(0, 6)
  const cards = tonight.length > 0 ? tonight : verified.filter(film => film.key !== heroKey).slice(0, 6)
  const genresPresent = new Set(verified.flatMap(film => film.genres ?? []))
  const genres = HOME_GENRES.filter(genre => genresPresent.has(genre))
  const categories = HOME_CATEGORIES.filter(cat => verified.some(film => film.category === cat))
  return { hero, cards, genres, categories }
}

function renderPreview(data) {
  const { hero, cards, genres, categories } = pickPreview(data)
  if (!hero && cards.length === 0) return ''
  const heroImg = hero ? proxyImage(hero.backdrop || hero.poster || '', 'w1280') : ''
  const heroOverview = hero?.overview ? String(hero.overview).replace(/\s+/g, ' ').trim() : ''
  const chips = [
    `<span class="fp-chip is-on">全部</span>`,
    ...categories.map(cat => `<span class="fp-chip">${escapeHtml(cat)}</span>`),
  ].join('')
  const genreChips = [`<span class="fp-chip is-on">全部题材</span>`, ...genres.map(genre => `<span class="fp-chip">${escapeHtml(genre)}</span>`)].join('')
  const cardHtml = cards
    .map(
      film => `<div class="fp-card" data-film-key="${escapeHtml(film.key ?? '')}" role="button" tabindex="0" aria-label="打开 ${escapeHtml(film.name)}">
  <div class="fp-card-poster">
    ${reliableImage(film.poster) ? `<img src="${escapeHtml(proxyImage(film.poster, 'w342'))}" alt="" loading="eager" decoding="async" />` : ''}
    <span class="fp-rating${typeof film.voteAverage === 'number' && film.voteAverage > 0 ? '' : ' is-empty'}">${escapeHtml(ratingLabel(film))}</span>
  </div>
  <div class="fp-card-title">${escapeHtml(film.name)}</div>
  <div class="fp-card-sub">${escapeHtml(subLine(film))}</div>
</div>`,
    )
    .join('\n')
  return `<div id="fp-home" class="fp-home" data-first-packet="1">
  <header class="fp-nav">
    <span class="fp-brand">▣ 一起看 <em>ONLY US</em></span>
    <span class="fp-nav-links">首页　搜索　今晚可看</span>
    <span class="fp-nav-right">设置</span>
  </header>
  ${
    hero
      ? `<section class="fp-hero">
    ${heroImg ? `<img class="fp-hero-bg" src="${escapeHtml(heroImg)}" alt="" loading="eager" decoding="async" />` : ''}
    <div class="fp-hero-copy">
      <span class="fp-kicker">今晚放映${hero.category ? ` · ${escapeHtml(hero.category)}` : ''}</span>
      <h1 class="fp-title">${escapeHtml(hero.name)}</h1>
      <div class="fp-meta">${escapeHtml(metaLine(hero))}</div>
      ${heroOverview ? `<p class="fp-overview">${escapeHtml(heroOverview)}</p>` : ''}
      <div class="fp-actions"><span class="fp-play">▶ 选片源，一起看</span><span class="fp-round">换一部 →</span></div>
    </div>
  </section>`
      : ''
  }
  <div class="fp-search">
    <span class="fp-search-box">搜索电影或剧集<span class="fp-search-btn">搜索</span></span>
    <span class="fp-join">TA 给了房码？ 直接进房</span>
  </div>
  <div class="fp-filters">
    <div class="fp-filter-row"><span class="fp-label">类型</span><div class="fp-chips">${chips}</div></div>
    <div class="fp-filter-row"><span class="fp-label">题材</span><div class="fp-chips">${genreChips}</div><span class="fp-more">更多 ›</span></div>
  </div>
  <section class="fp-rail">
    <div class="fp-rail-head">
      <h2>今晚可看</h2>
      <p>共 ${cards.length} 部</p>
    </div>
    <div class="fp-grid">
      ${cardHtml}
    </div>
  </section>
</div>`
}

const CRITICAL_CSS = `
html,body{margin:0;background:#0a0a0d;color:#fff}
body{font-family:Manrope,"PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
#fp-home,#fp-home *{box-sizing:border-box}
#fp-home{min-height:100vh;color:#fff;overflow:hidden;background:radial-gradient(1100px 560px at 50% -200px,rgba(229,72,77,.12),transparent 64%),radial-gradient(800px 460px at 92% 30%,rgba(96,110,255,.055),transparent 62%),linear-gradient(180deg,#0d0d11 0%,#0b0b0f 48%,#09090c 100%)}
.fp-nav{height:44px;display:flex;align-items:center;justify-content:space-between;padding:0 16px;font-size:13px;font-weight:700;background:#0c0c0f;white-space:nowrap}
.fp-brand em{font-style:normal;color:rgba(255,255,255,.45);font-weight:500;font-size:11px;letter-spacing:.08em;margin-left:4px}
.fp-nav-links{display:none;color:rgba(255,255,255,.72);font-weight:500;gap:24px}
.fp-nav-right{color:rgba(255,255,255,.72);font-weight:500}
.fp-hero{position:relative;height:230px;padding:16px 16px 8px;display:flex;align-items:flex-end;overflow:hidden;background:#15151a}
.fp-hero-bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:.6}
.fp-hero::after{content:"";position:absolute;inset:0;background:radial-gradient(120% 95% at 10% 82%,rgba(6,6,9,.72) 0%,rgba(6,6,9,.3) 44%,rgba(6,6,9,0) 72%),linear-gradient(90deg,rgba(6,6,9,.94) 0%,rgba(6,6,9,.78) 27%,rgba(6,6,9,.3) 55%,rgba(6,6,9,.04) 82%,transparent 100%),linear-gradient(180deg,rgba(6,6,9,.58) 0%,rgba(6,6,9,.12) 24%,rgba(6,6,9,.18) 54%,rgba(8,8,12,.86) 86%,#0a0a0d 100%),linear-gradient(0deg,rgba(229,72,77,.08) 0%,transparent 34%)}
.fp-hero-copy{position:relative;z-index:1;width:100%;max-width:560px}
.fp-kicker{font-size:12px;color:rgba(255,255,255,.72)}
.fp-title{font-size:32px;line-height:1.15;margin:4px 0 6px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-shadow:0 1px 2px rgba(0,0,0,.7),0 10px 30px rgba(0,0,0,.6),0 24px 64px rgba(0,0,0,.45)}
.fp-meta{font-size:12px;color:rgba(255,255,255,.72)}
.fp-overview{font-size:13px;line-height:1.5;color:rgba(255,255,255,.72);margin:8px 0 12px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;text-shadow:0 1px 2px rgba(0,0,0,.75),0 4px 16px rgba(0,0,0,.5)}
.fp-actions{display:flex;gap:8px}
.fp-play,.fp-round{height:40px;padding:0 16px;border-radius:999px;display:inline-flex;align-items:center;font-size:14px;font-weight:600;white-space:nowrap}
.fp-play{background:#ff686e;color:#0c0c0f}.fp-round{border:1px solid rgba(255,255,255,.24);color:#fff}
.fp-search{display:flex;gap:8px;padding:8px 16px 0;align-items:center}
.fp-search-box{flex:1;min-width:0;height:44px;border-radius:999px;border:1px solid rgba(255,255,255,.12);background:#16161a;display:flex;align-items:center;justify-content:space-between;padding:0 6px 0 14px;font-size:13px;color:rgba(255,255,255,.5);white-space:nowrap;overflow:hidden}
.fp-search-btn{flex:none;height:32px;padding:0 12px;border-radius:999px;background:#24242a;color:rgba(255,255,255,.78);display:inline-flex;align-items:center;font-weight:600}
.fp-join{flex:none;height:44px;padding:0 12px;border-radius:999px;border:1px solid rgba(255,104,110,.45);color:#ff686e;font-size:12px;display:inline-flex;align-items:center;white-space:nowrap}
.fp-filters{margin:0 16px;padding:8px;display:flex;flex-direction:column;gap:8px;border:1px solid rgba(255,255,255,.08);border-radius:16px;background:linear-gradient(180deg,rgba(28,28,34,.88),rgba(17,17,22,.82));box-shadow:0 1px 0 rgba(255,255,255,.05) inset,0 18px 40px -24px rgba(0,0,0,.85)}
.fp-filter-row{display:flex;align-items:center;gap:8px;min-width:0;height:36px}
.fp-label{flex:none;font-size:12px;color:rgba(255,255,255,.52)}
.fp-chips{display:flex;gap:8px;overflow:hidden;align-items:center;min-width:0;height:44px;margin:-4px 0}
.fp-chip{flex:none;height:38px;padding:0 10px;border:1px solid rgba(255,255,255,.12);border-radius:8px;background:#16161b;font-size:14px;color:rgba(255,255,255,.78);display:inline-flex;align-items:center;white-space:nowrap}
.fp-chip.is-on{background:#18181b;border-color:#ff686e;color:#ff686e;font-weight:600}
.fp-more{flex:none;height:38px;padding:0 8px;border:1px solid rgba(255,255,255,.16);border-radius:8px;background:#16161b;display:inline-flex;align-items:center;font-size:12px;color:rgba(255,255,255,.72);white-space:nowrap}
.fp-rail{padding:8px 16px 80px}
.fp-rail-head{margin:0 0 8px}
.fp-rail-head h2{font-size:20px;line-height:1.2;margin:0;font-weight:600}
.fp-rail-head p{display:none;margin:0}
.fp-grid{display:grid;gap:16px 12px;grid-template-columns:repeat(2,minmax(0,1fr))}
.fp-card{min-width:0;cursor:pointer;outline:none}
.fp-card:focus-visible .fp-card-poster{outline:2px solid #ff686e;outline-offset:2px}
.fp-card:active .fp-card-poster{transform:scale(.985)}
.fp-card-poster{position:relative;border-radius:12px;overflow:hidden;background:#24242a;aspect-ratio:2/3;box-shadow:0 1px 0 rgba(255,255,255,.06) inset,0 14px 30px -16px rgba(0,0,0,.78),0 6px 14px -8px rgba(0,0,0,.55);transition:transform .18s ease}
.fp-card-poster img{width:100%;height:100%;object-fit:cover;display:block;filter:brightness(.9)}
.fp-card.is-pending .fp-card-poster::after{content:"正在打开…";position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(8,8,12,.72);color:#fff;font-size:14px;font-weight:600}
.fp-rating{position:absolute;top:8px;right:8px;padding:2px 6px;border-radius:6px;background:rgba(12,12,15,.78);color:#f2c14e;font-size:12px;font-weight:700;line-height:1.4}
.fp-rating.is-empty{color:rgba(255,255,255,.55);font-weight:500}
.fp-card-title{font-size:14px;font-weight:600;line-height:1.35;margin-top:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fp-card-sub{font-size:12px;line-height:1.35;color:rgba(255,255,255,.52);margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@media(min-width:641px){
  .fp-nav{height:44px;padding:0 max(32px,calc((100% - 1160px)/2));font-size:14px}
  .fp-nav-links{display:inline-flex}
  .fp-hero{height:292px;padding:32px max(32px,calc((100% - 1160px)/2));align-items:center}
  .fp-hero-copy{max-width:640px}
  .fp-kicker{font-size:13px}
  .fp-title{font-size:52px}
  .fp-meta{font-size:13px}
  .fp-overview{font-size:15px}
  .fp-search{max-width:1160px;margin:0 auto;padding:8px 0 0}
  .fp-search-box{flex:none;width:527px;height:46px;font-size:14px}
  .fp-search-btn{height:34px;padding:0 18px}
  .fp-join{height:46px;padding:0 18px;font-size:14px}
  .fp-filters{max-width:1160px;margin:0 auto;padding:8px;gap:8px}
  .fp-label{font-size:14px}
  .fp-filter-row{height:38px;gap:8px}
  .fp-chips{gap:8px;height:auto;margin:0;flex-wrap:wrap;overflow:visible;row-gap:8px}
  .fp-chip{height:38px;padding:0 12px;border-radius:8px;font-size:14px}
  .fp-more{display:none}
  .fp-rail{max-width:1160px;margin:0 auto;padding:12px 0 80px}
  .fp-rail-head{margin:0 0 8px}
  .fp-rail-head h2{font-size:30px;line-height:1.1}
  .fp-rail-head p{display:block;margin:4px 0 0;font-size:12px;line-height:1.4;color:rgba(255,255,255,.5)}
  .fp-grid{grid-template-columns:repeat(6,minmax(0,1fr));gap:16px}
  .fp-card-title{font-size:15px}
  .fp-card-sub{font-size:13px}
}
`

function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
}

export function homeFirstPacketPlugin() {
  return {
    name: 'only-us-home-first-packet',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        let snapshot
        try {
          snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'))
        } catch {
          return html
        }
        if (!snapshot || !Array.isArray(snapshot.films) || snapshot.films.length === 0) return html
        const packet = { ...snapshot, recognizedAt: snapshot.snapshotAt ?? snapshot.updatedAt ?? Date.now() }
        const preview = renderPreview(snapshot)
        if (!preview) return html

        let out = html.replace(
          /<link rel="stylesheet" crossorigin href="([^"]+)">/,
          (_match, href) =>
            `<style id="fp-critical">${CRITICAL_CSS}</style>\n    <link id="fp-style" rel="preload" as="style" crossorigin href="${href}" onload="this.onload=null;this.rel='stylesheet'">\n    <noscript><link rel="stylesheet" crossorigin href="${href}"></noscript>`,
        )
        if (out === html) {
          // 兜底：Vite 资产输出格式变化时仍注入关键样式，避免样式异步化失败导致无样式。
          out = html.replace('</head>', `<style id="fp-critical">${CRITICAL_CSS}</style>\n</head>`)
        }
        const bootHideScript = `<script>(function(){var fp=document.getElementById('fp-home');if(!fp)return;var path=location.pathname.replace(/\\/+$/,'')||'/';var room=(new URLSearchParams(location.search).get('room')||'').toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,6);var isHome=path==='/'&&!(room.length===6&&!/^\\/m\\//.test(location.pathname));if(!isHome){fp.remove();return;}var boot=document.getElementById('boot');if(boot){boot.style.display='none';boot.remove();}function cardOf(node){while(node&&node!==fp){if(node.getAttribute&&node.getAttribute('data-film-key'))return node;node=node.parentNode;}return null;}function pick(card){var key=card.getAttribute('data-film-key');if(!key)return;window.__ouPendingFilmKey=key;card.classList.add('is-pending');try{window.dispatchEvent(new CustomEvent('ou:open-film',{detail:{key:key}}));}catch(e){try{window.dispatchEvent(new Event('ou:open-film'));}catch(e2){}}}fp.addEventListener('click',function(e){var card=cardOf(e.target);if(card)pick(card);});fp.addEventListener('keydown',function(e){if(e.key!=='Enter'&&e.key!==' ')return;var card=cardOf(e.target);if(card){e.preventDefault();pick(card);}});})();</script>`
        const injected = `<script id="${SNAPSHOT_ID}" type="application/json">${safeJson(packet)}</script>\n    <div id="root">${preview}</div>`
        out = out.replace('<div id="root"></div>', injected)
        if (out.includes('</body>')) {
          // 必须等 #root 与 #boot 都解析完再执行：首页移除 #boot 露出首包预览，非首页撤回预览并恢复同步样式。
          out = out.replace('</body>', `    ${bootHideScript}\n    <noscript><style>#boot{display:none}</style></noscript>\n  </body>`)
        }
        return out
      },
    },
  }
}
