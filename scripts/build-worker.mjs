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
writeFileSync(routes, JSON.stringify({ version: 1, include: ['/api/*'], exclude: [] }, null, 2) + '\n')
console.log(`Worker bundle: ${worker}`)
console.log(`Routes config: ${routes}`)
