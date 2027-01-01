/**
 * 发布后自动实测门禁（每次部署必须走这个入口）
 *
 * 默认流程：
 *   1) 校验工作区干净，并校验 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID（CI 最小权限 API Token；禁止个人 wrangler 登录）
 *   2) 只构建一次：npm run build（check-version + tsc -b + vite build + worker + stamp:sw；dirty 直接失败），
 *      记录并校验 distSha256（整棵 dist 除 build.json 外的内容 hash，锁定本次构建）
 *   3) 发布前 lint（0 errors 才能部署）
 *   4) wrangler pages deploy dist --project-name only-us-lite --branch main（部署这份 dist，不再二次构建）
 *   5) 等生产 /build.json 与本地 version + commit + builtAt + distSha256 四项一致
 *   6) node scripts/audit/prod-audit.mjs      （主链路 + 房间 + 播放 + 换线 + 搜索缓存，21 项）
 *   5) node scripts/audit/push-report.mjs     （把 latest.json 回传生产后台「发布与体检」）
 *   6) node scripts/audit/ux-state-audit.mjs  （正常界面首页状态，55 项）
 *   7) node scripts/audit/room-mobile-ui.mjs  （房间移动端顶栏/加载叠层/等待态，19 项）
 *   8) node scripts/audit/player-immersion-audit.mjs（播放器沉浸式交互，28 项）
 *   9) node scripts/audit/room-join-sync-audit.mjs（播放中加入房间同步回归，7 项）
 *  10) node scripts/audit/room-entry-cast-audit.mjs（进房核验态 + 投屏状态回收，22 项）
 *  11) node scripts/audit/room-line-collapse-audit.mjs（房间侧栏线路折叠，24 项）
 *  12) node scripts/audit/home-motion-audit.mjs（首页质感与克制动效 + 设计系统，56 项）
 *  13) node scripts/audit/admin-prod-smoke.mjs（后台桌面+手机全 tab，26 项）
 *  14) node scripts/audit/copy-prod-smoke.mjs （生产文案契约，10 项）
 *  15) node scripts/audit/solo-viewing-audit.mjs（单人观看 B 方案回归，43 项）
 *  16) node scripts/audit/p1-episode-line-gate.mjs（多集默认选集 + 默认线路干净/稳定 + 续播询问回归，19 项）
 *  17) node scripts/audit/playback-trust-audit.mjs（5秒确认/标签动态化/冷启动首帧/换源收口/熔断恢复/数据同源 22 项）
 *   任一步失败 → 退出码非 0，不得宣称发布成功。
 *
 * 只做实测、不部署：
 *   node scripts/deploy-verified.mjs --verify-only
 *   node scripts/deploy-verified.mjs --verify-only --deep
 *
 * 令牌读取：ADMIN_TOKEN 环境变量 → ONLY_US_ADMIN_TOKEN_FILE → ~/.config/only-us/admin-token
 * （Windows：%USERPROFILE%\.only-us\admin-token）。令牌不写入日志、报告或命令行参数。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { computeDistHash } from './dist-hash.mjs'

const argv = process.argv.slice(2)
const VERIFY_ONLY = argv.includes('--verify-only')
const DEEP = argv.includes('--deep')
const BASE = (process.env.AUDIT_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const PROJECT = process.env.PAGES_PROJECT ?? 'only-us-lite'
const REPO = resolve(process.cwd())
const REPORT_DIR = process.env.ONLY_US_REPORT_DIR ?? join(homedir(), 'audit-reports')
const SHOTS_DIR = process.env.ONLY_US_SHOTS_DIR ?? join(homedir(), 'shots', 'daily')
const UX_SHOTS_DIR = join(SHOTS_DIR, 'ux')
mkdirSync(REPORT_DIR, { recursive: true })
mkdirSync(SHOTS_DIR, { recursive: true })

function readToken() {
  const env = (process.env.ADMIN_TOKEN ?? '').trim()
  if (env) return env
  const candidates = []
  if (process.env.ONLY_US_ADMIN_TOKEN_FILE) candidates.push(process.env.ONLY_US_ADMIN_TOKEN_FILE)
  if (process.platform === 'win32') candidates.push(join(process.env.USERPROFILE ?? homedir(), '.only-us', 'admin-token'))
  else candidates.push(join(homedir(), '.config', 'only-us', 'admin-token'))
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      const value = readFileSync(file, 'utf8').trim()
      if (value) return value
    } catch { /* 继续找下一个位置 */ }
  }
  return ''
}

const token = readToken()
if (!token) {
  console.error('缺少管理员令牌：请设置 ADMIN_TOKEN 或准备本机密钥文件（Linux ~/.config/only-us/admin-token；Windows %USERPROFILE%\\.only-us\\admin-token）。')
  process.exit(2)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const childEnv = { ...process.env, AUDIT_BASE: BASE, ADMIN_BASE: BASE, ADMIN_TOKEN: token }

const steps = []
function runStep(name, command, args, options = {}) {
  const started = Date.now()
  console.log(`\n▶ ${name}`)
  const result = spawnSync(command, args, {
    cwd: REPO,
    env: options.env ?? childEnv,
    stdio: 'inherit',
    timeout: options.timeout ?? 300000,
  })
  const ms = Date.now() - started
  const code = result.status === null ? 2 : result.status
  const ok = code === 0 && !result.error
  steps.push({ name, ok, code, ms })
  console.log(`${ok ? '✅' : '❌'} ${name} ${ok ? '通过' : `失败（exit ${code}${result.error ? ` · ${result.error.message}` : ''}）`} · ${ms}ms`)
  return { ok, code, ms }
}

let syncOk = true

if (!VERIFY_ONLY) {
  const cfToken = (process.env.CLOUDFLARE_API_TOKEN ?? '').trim()
  const cfAccount = (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim()
  if (!cfToken || !cfAccount) {
    console.error('缺少 CI 部署凭据：请设置 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID（最小权限 API Token）。禁止使用个人 wrangler 登录态发布。')
    process.exit(2)
  }
  let headCommit = ''
  try {
    headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).trim()
    if (!headCommit || dirty) {
      console.error(`工作区不干净，拒绝构建与部署：${headCommit ? dirty.split('\n').slice(0, 10).join('；') : '读不到 HEAD'}`)
      process.exit(1)
    }
  } catch (error) {
    console.error(`无法确认干净 git 提交：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  console.log(`▶ 发布基线：${headCommit.slice(0, 7)} · 工作区干净 · Cloudflare API Token 已配置`)

  const build = runStep('构建（check-version + tsc + vite + worker + SW，仅此一次）', npmBin, ['run', 'build'], { timeout: 240000 })
  if (!build.ok) {
    console.error('\n构建失败，未部署。')
    process.exit(build.code || 1)
  }

  let localBuild = null
  try {
    localBuild = JSON.parse(readFileSync(join(REPO, 'dist', 'build.json'), 'utf8'))
    const actualHash = computeDistHash(join(REPO, 'dist'))
    if (!localBuild?.commit || localBuild.commit !== headCommit) {
      throw new Error(`dist/build.json commit ${localBuild?.commit ?? '缺失'} 与 HEAD ${headCommit} 不一致`)
    }
    if (localBuild.dirty !== false) throw new Error('dist/build.json dirty 不是 false')
    if (!localBuild.distSha256 || localBuild.distSha256 !== actualHash) {
      throw new Error(`distSha256 不匹配：build.json=${localBuild.distSha256 ?? '缺失'} 实测=${actualHash}`)
    }
    if (!localBuild.version || !localBuild.builtAt || !localBuild.sw) throw new Error('dist/build.json 缺少 version/builtAt/sw')
  } catch (error) {
    console.error(`\n构建产物校验失败，未部署：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  console.log(`▶ 本次唯一产物：${localBuild.version} · ${localBuild.commit.slice(0, 7)} · ${localBuild.sw} · distSha256 ${localBuild.distSha256.slice(0, 12)}…`)

  const lint = runStep('发布前 Lint（0 errors 才部署）', npmBin, ['run', 'lint'], { timeout: 120000 })
  if (!lint.ok) {
    console.error('\nLint 未通过，未部署。')
    process.exit(lint.code || 1)
  }

  const wranglerBin = join(REPO, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
  const deployEnv = { ...childEnv }
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']) delete deployEnv[key]
  const deploy = runStep(
    `部署 Pages（${PROJECT} / main）`,
    process.execPath,
    ['--dns-result-order=ipv4first', wranglerBin, 'pages', 'deploy', 'dist', '--project-name', PROJECT, '--branch', 'main'],
    { env: deployEnv, timeout: 240000 },
  )
  if (!deploy.ok) {
    console.error('\n部署失败，未执行生产实测。')
    process.exit(deploy.code || 1)
  }
  if (process.env.ONLY_US_DEPLOY_MARKER) {
    try {
      writeFileSync(
        process.env.ONLY_US_DEPLOY_MARKER,
        `${JSON.stringify({ deployed: true, project: PROJECT, version: localBuild.version, commit: localBuild.commit, builtAt: localBuild.builtAt, distSha256: localBuild.distSha256, deployedAt: new Date().toISOString() }, null, 2)}\n`,
      )
    } catch (error) {
      console.error(`写部署标记失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.log(`\n▶ 核对生产版本 + 提交 + 构建时间 + 产物 hash（${localBuild.version} · ${localBuild.commit.slice(0, 7)} · ${localBuild.builtAt} · ${localBuild.distSha256.slice(0, 12)}…）`)
  let matched = null
  let lastSeen = '无响应'
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/build.json?t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(10000) })
      if (response.ok) {
        const remote = await response.json()
        lastSeen = JSON.stringify({ version: remote.version, commit: remote.commit, builtAt: remote.builtAt, distSha256: remote.distSha256 })
        if (
          remote.version === localBuild.version &&
          remote.commit === localBuild.commit &&
          remote.builtAt === localBuild.builtAt &&
          remote.distSha256 === localBuild.distSha256
        ) {
          matched = remote
          break
        }
      } else {
        lastSeen = `HTTP ${response.status}`
      }
    } catch (error) {
      lastSeen = error instanceof Error ? error.message : String(error)
    }
    await sleep(3000)
  }
  if (!matched) {
    console.error(`❌ 生产 /build.json 90 秒内未与本地构建对齐（version + commit + builtAt + distSha256）：本地 ${localBuild.version}/${localBuild.commit}/${localBuild.builtAt}/${localBuild.distSha256} · 线上 ${lastSeen}`)
    syncOk = false
  } else {
    console.log(`✅ 生产已切到新构建 · ${matched.version} · ${matched.commit?.slice(0, 7) ?? '?'} · ${matched.builtAt} · distSha256 ${String(matched.distSha256 || '').slice(0, 12)}…`)
    // /build.json 先切、sw.js/HTML/JS 资产在边缘可能晚几秒：等静态资源同代再跑生产门禁，避免把传播窗口误判成页面失败。
    const assetDeadline = Date.now() + 90000
    let assetReady = false
    let lastAsset = '未检查'
    while (Date.now() < assetDeadline) {
      try {
        const [swRes, htmlRes] = await Promise.all([
          fetch(`${BASE}/sw.js?t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(10000) }),
          fetch(`${BASE}/?t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(10000) }),
        ])
        const swText = await swRes.text()
        const html = await htmlRes.text()
        const src = (html.match(/\/assets\/index-[A-Za-z0-9_-]+\.js/) ?? [])[0] ?? ''
        const jsOk = Boolean(src) && (await fetch(`${BASE}${src}?t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(10000) })).ok
        lastAsset = `sw=${swText.includes(matched.sw) ? 'same' : 'old'} js=${src || 'missing'}/${jsOk ? 'ok' : 'fail'}`
        if (swRes.ok && swText.includes(matched.sw) && jsOk) {
          assetReady = true
          break
        }
      } catch (error) {
        lastAsset = error instanceof Error ? error.message : String(error)
      }
      await sleep(3000)
    }
    if (assetReady) {
      console.log(`✅ 静态资源与 SW 已同步 · ${lastAsset}`)
    } else {
      console.error(`❌ 生产静态资源 90 秒内未与 build.json 同代（${lastAsset}），跳过后续实测以免拿混合版本误判。`)
      syncOk = false
    }
  }
}

if (!syncOk) {
  console.error('\n部署后版本未对齐，跳过后续实测以免拿旧站误判。')
  process.exit(2)
}

const reportPath = join(REPORT_DIR, 'latest.json')
const prodAudit = runStep(
  `生产主链路体检${DEEP ? '（--deep）' : ''}`,
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'prod-audit.mjs'), ...(DEEP ? ['--deep'] : []), '--out', REPORT_DIR, '--shots', SHOTS_DIR],
  { timeout: DEEP ? 300000 : 180000 },
)

if (prodAudit.code === 2) {
  console.error('\n生产探测本身失败（exit 2），不回传旧报告，继续跑其余探测确认范围。')
} else {
  runStep(
    '回传生产体检报告到后台',
    process.execPath,
    [join(REPO, 'scripts', 'audit', 'push-report.mjs'), reportPath],
    { timeout: 60000 },
  )
}

runStep(
  '正常界面首页状态巡检（UX 45 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'ux-state-audit.mjs')],
  { env: { ...childEnv, BASE, SHOTS: UX_SHOTS_DIR, MOCK: '' }, timeout: 240000 },
)

runStep(
  '房间移动端状态收口（房间 19 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'room-mobile-ui.mjs')],
  { env: { ...childEnv, BASE, SHOTS: join(SHOTS_DIR, 'room-mobile'), TAG: 'prod' }, timeout: 180000 },
)

runStep(
  '播放器沉浸式回归（播放器 28 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'player-immersion-audit.mjs')],
  {
    env: {
      ...childEnv,
      BASE,
      SHOTS: join(SHOTS_DIR, 'player-immersion'),
      TAG: 'prod',
    },
    timeout: 240000,
  },
)

runStep(
  '播放中加入房间同步回归（同步 7 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'room-join-sync-audit.mjs'), '--out', join(REPORT_DIR, 'room-join-sync.json')],
  {
    env: {
      ...childEnv,
      BASE,
      SHOTS: join(SHOTS_DIR, 'room-join-sync'),
      TAG: 'prod',
    },
    timeout: 240000,
  },
)

runStep(
  '进房核验与投屏状态回归（体验 22 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'room-entry-cast-audit.mjs'), '--out', join(REPORT_DIR, 'room-entry-cast.json')],
  {
    env: {
      ...childEnv,
      BASE,
      SHOTS: join(SHOTS_DIR, 'room-entry-cast'),
      TAG: 'prod',
    },
    timeout: 180000,
  },
)

runStep(
  '房间侧栏线路折叠回归（体验 24 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'room-line-collapse-audit.mjs'), '--out', join(REPORT_DIR, 'room-line-collapse.json')],
  {
    env: {
      ...childEnv,
      BASE,
      SHOTS: join(SHOTS_DIR, 'room-line-collapse'),
      TAG: 'prod',
    },
    timeout: 180000,
  },
)

runStep(
  '首页质感与克制动效回归（动效 + 设计系统 56 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'home-motion-audit.mjs'), '--out', join(REPORT_DIR, 'home-motion.json')],
  {
    env: {
      ...childEnv,
      BASE,
      SHOTS: join(SHOTS_DIR, 'home-motion'),
      TAG: 'prod',
    },
    timeout: 240000,
  },
)

runStep(
  '后台桌面+手机全功能冒烟（后台 26 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'admin-prod-smoke.mjs'), '--out', join(REPORT_DIR, 'admin-prod-smoke.json')],
  { timeout: 240000 },
)

runStep(
  '生产文案契约巡检（文案 10 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'copy-prod-smoke.mjs'), '--out', join(REPORT_DIR, 'copy-prod-smoke.json')],
  { timeout: 60000 },
)

runStep(
  '单人观看 B 方案回归（单人 43 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'solo-viewing-audit.mjs'), '--out', join(REPORT_DIR, 'solo-viewing.json')],
  {
    env: {
      ...childEnv,
      BASE,
      SHOTS: join(SHOTS_DIR, 'solo-viewing'),
      TAG: 'prod',
    },
    timeout: 240000,
  },
)

runStep(
  '多集默认选集与未抽检线路确认回归（P1 19 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'p1-episode-line-gate.mjs')],
  {
    env: { ...childEnv, BASE },
    timeout: 240000,
  },
)

runStep(
  '起播可靠性与数据同源回归（信任 22 项）',
  process.execPath,
  [join(REPO, 'scripts', 'audit', 'playback-trust-audit.mjs'), '--out', join(REPORT_DIR, 'playback-trust.json')],
  {
    env: { ...childEnv, BASE },
    timeout: 240000,
  },
)

const failed = steps.filter(step => !step.ok)
console.log('\n—— 发布后实测汇总 ——')
for (const step of steps) console.log(`${step.ok ? 'PASS' : 'FAIL'}  ${step.name} · ${step.ms}ms`)
console.log(`结论：${failed.length === 0 ? '全部通过' : `${failed.length} 项失败：${failed.map(step => step.name).join('；')}`}`)
process.exit(failed.length === 0 ? 0 : 1)