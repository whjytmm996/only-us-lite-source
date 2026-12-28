// 构建后给 SW 打内容指纹：CACHE 名等于产物 hash，任何一次真实改动都会换缓存代际，避免旧壳/旧资产复发。
// 只对 dist 生效，public/sw.js 保持 __REV__ 占位，dev 模式不注册 SW。
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const swPath = join(dist, 'sw.js')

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
// 取不到 git 就写 unknown，不阻断构建。
let commit = 'unknown'
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
} catch {
  // 无 git 环境（比如纯产物目录）忽略
}
let version = 'unknown'
try {
  version = JSON.parse(readFileSync(join(dist, 'version.json'), 'utf8')).version ?? 'unknown'
} catch {
  // version.json 缺失时保持 unknown
}
writeFileSync(
  join(dist, 'build.json'),
  `${JSON.stringify({ version, commit, sw: rev, builtAt: new Date().toISOString() }, null, 2)}\n`,
)
console.log(`构建指纹 → ${commit.slice(0, 7)} · ${version}`)

