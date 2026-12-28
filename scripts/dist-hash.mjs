// 对 dist 整棵产物树按路径排序取 SHA-256（排除 build.json 本身，因为它要写入这个 hash）。
// 用途：记录「本次构建」的 distSha256 并贯穿部署与生产 /build.json 对齐检查，证明线上就是这一次构建的同一份产物。
// 注意：包含 wrangler 编译的 _worker.js；wrangler 可能写入随机的临时路径，因此跨次重新构建 hash 可能变化，这是预期的——它锁定的是同一次构建产物，而不是可复现构建。
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export function computeDistHash(distDir) {
  const root = resolve(distDir)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`dist 目录不存在：${root}`)
  }
  const files = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      const rel = relative(root, full).split('\\').join('/')
      if (rel === 'build.json') continue
      files.push({ rel, full })
    }
  }
  walk(root)
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  if (files.length === 0) throw new Error(`dist 为空：${root}`)
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file.rel)
    hash.update('\0')
    hash.update(readFileSync(file.full))
    hash.update('\0')
  }
  return hash.digest('hex')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = resolve(process.argv[2] || 'dist')
  console.log(computeDistHash(dir))
}