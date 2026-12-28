// 构建后给 SW 打内容指纹：CACHE 名等于产物 hash，任何一次真实改动都会换缓存代际，避免旧壳/旧资产复发。
// 只对 dist 生效，public/sw.js 保持 __REV__ 占位，dev 模式不注册 SW。
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeDistHash } from './dist-hash.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const swPath = join(dist, 'sw.js')

// 发布指纹必须对应仓库里可查到、工作区干净的真实提交；dirty 构建直接失败，避免线上产物无法复现。
let commit
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const dirtyEntries = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()
  if (!commit) throw new Error('git rev-parse HEAD 为空')
  if (dirtyEntries) {
    console.error('[build] 工作区不干净，拒绝生成发布指纹。请先提交或清理以下改动：')
    console.error(dirtyEntries.split('\n').slice(0, 20).join('\n'))
    process.exit(1)
  }
} catch (error) {
  console.error(`[build] 无法读取干净 git 提交：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

const listAssets = dir => {
  try {
    return readdirSync(join(dist, dir), { withFileTypes: true })
      .filter(e => e.isFile())
      .map(e => join(dir, e.name))
  } catch {
    return []
  }
}

// 只对「SW 真正缓存的壳与静态资产」取指纹；_worker.js 由 wrangler 生成、内含随机临时路径，行内不参与缓存，算进去会让指纹每次都漂。
const files = [
  'index.html',
  ...listAssets('assets'),
  ...listAssets('icons'),
].sort()

const h = createHash('sha256')
for (const f of files) {
  h.update(f)
  h.update(readFileSync(join(dist, f)))
  h.update('\n')
}
const rev = `only-us-shell-${h.digest('hex').slice(0, 10)}`

const sw = readFileSync(swPath, 'utf8')
if (!sw.includes('__REV__')) {
  throw new Error('dist/sw.js 缺少 __REV__ 占位，检查 public/sw.js')
}
const stamped = sw.replace(/only-us-shell-__REV__/g, rev)
writeFileSync(swPath, stamped)
console.log(`SW 缓存代际 → ${rev}（${files.length} 个产物）`)

// 发布指纹：后台「发布」页拿它核对「线上版本 / 构建提交 / 构建时间」三处是否一致。
let version = 'unknown'
try {
  version = JSON.parse(readFileSync(join(dist, 'version.json'), 'utf8')).version ?? 'unknown'
} catch {
  // version.json 缺失时保持 unknown
}
if (!version || version === 'unknown') {
  console.error('[build] dist/version.json 缺失或没有 version 字段，拒绝生成发布指纹。')
  process.exit(1)
}
// distSha256 覆盖除 build.json 外的整棵 dist 树（含 _worker.js 与 stamp 后的 sw.js）；
// 部署、生产 /build.json 对齐和回滚包都以它锁定同一次构建的同一份产物（跨次构建含 _worker.js 时可能不同，属预期）。
const distSha256 = computeDistHash(dist)
writeFileSync(
  join(dist, 'build.json'),
  `${JSON.stringify({ version, commit, sw: rev, builtAt: new Date().toISOString(), dirty: false, distSha256 }, null, 2)}\n`,
)
console.log(`构建指纹 → ${commit.slice(0, 7)} · ${version} · clean · distSha256 ${distSha256.slice(0, 12)}…`)

