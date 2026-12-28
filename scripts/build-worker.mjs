import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const wrangler = resolve(root, 'node_modules/wrangler/bin/wrangler.js')
const dist = resolve(root, 'dist')
const routes = resolve(dist, '_routes.json')
const worker = resolve(dist, '_worker.js')
const built = resolve(dist, 'index.js')

if (!existsSync(wrangler)) {
  throw new Error('wrangler not installed; run npm install first')
}

execFileSync(process.execPath, [
  wrangler,
  'pages',
  'functions',
  'build',
  'functions',
  '--outdir',
  dist,
], { cwd: root, stdio: 'inherit' })

if (!existsSync(built)) {
  throw new Error('Pages Functions build did not produce dist/index.js')
}

copyFileSync(built, worker)
unlinkSync(built)
// 首页与 SPA 入口必须进 Worker，访客中间件才有机会记录导航；
// 静态资源（assets / 图片 / manifest）仍走 CDN，不额外计费也不加延迟。
writeFileSync(
  routes,
  JSON.stringify({ version: 1, include: ['/api/*', '/', '/index.html'], exclude: [] }, null, 2) + '\n',
)
console.log(`Worker bundle: ${worker}`)
console.log(`Routes config: ${routes}`)
