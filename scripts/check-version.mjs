/**
 * 版本号只有一个来源：public/version.json。
 * 以前 src/version.ts 和 public/version.json 各写一份，结果 1.3.27–1.3.32 六版都没人改前者，
 * 线上包永远自称 1.3.26，设置页就一直显示「线上是 V1.3.32，刷新即可更新」，刷新也刷不掉。
 * 构建前先跑这个脚本对齐，写漏了直接构建失败。
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = path => readFileSync(join(root, path), 'utf8')

const json = JSON.parse(read('public/version.json')).version
const ts = (read('src/version.ts').match(/APP_VERSION\s*=\s*['"]([^'"]+)['"]/) ?? [])[1]

if (!json || !ts) {
  console.error(`[version] 读不到版本号：version.json=${json ?? '空'} version.ts=${ts ?? '空'}`)
  process.exit(1)
}

if (json !== ts) {
  console.error(`[version] 版本号不一致：public/version.json=${json}，src/version.ts=${ts}`)
  console.error('[version] 把 src/version.ts 改成和 version.json 一样的值再构建。')
  process.exit(1)
}

console.log(`[version] ${json} 两处一致`)
