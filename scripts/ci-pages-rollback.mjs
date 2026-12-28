#!/usr/bin/env node
/**
 * CI 发布自动回滚工具（最小权限 Cloudflare API Token）。
 *
 * 用法：
 *   node scripts/ci-pages-rollback.mjs save --state /tmp/prev.json
 *   node scripts/ci-pages-rollback.mjs rollback --state /tmp/prev.json --marker /tmp/deployed.json --base https://only-us-lite.pages.dev
 *
 * save：部署前记录当前最新成功的 production deployment（id/url/build.json）。
 * rollback：只有 marker 证明本次确实部署过才执行；优先调用 Cloudflare Pages deployment rollback API，
 *           失败时降级为重新部署最近一个 rollback-* GitHub Release 里的完整回滚包；
 *           最后轮询生产 /build.json 直到回到上一个成功构建（version + commit + builtAt + distSha256）。
 */
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const mode = argv[0]
const argOf = (name, fallback = '') => {
  const index = argv.indexOf(name)
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback
}
const PROJECT = process.env.PAGES_PROJECT || 'only-us-lite'
const CF_API_BASE = (process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/$/, '')
const BASE = (argOf('--base', process.env.AUDIT_BASE || 'https://only-us-lite.pages.dev')).replace(/\/$/, '')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const accountId = () => (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim()
const apiToken = () => (process.env.CLOUDFLARE_API_TOKEN || '').trim()
const requireCf = () => {
  if (!accountId() || !apiToken()) {
    throw new Error('缺少 CLOUDFLARE_API_TOKEN 或 CLOUDFLARE_ACCOUNT_ID')
  }
}

async function cfApi(pathname, options = {}) {
  requireCf()
  const response = await fetch(
    `${CF_API_BASE}/accounts/${accountId()}/pages/projects/${PROJECT}${pathname}`,
    {
      ...options,
      headers: {
        Authorization: `Bearer ${apiToken()}`,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      signal: AbortSignal.timeout(options.timeoutMs || 20000),
    },
  )
  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }
  if (!response.ok || !payload?.success) {
    const message = payload?.errors?.map(item => `${item.code ?? ''} ${item.message ?? ''}`).join('; ') || text.slice(0, 200)
    throw new Error(`Cloudflare API ${pathname} → HTTP ${response.status}: ${message}`)
  }
  return payload
}

const normalizeUrl = raw => {
  const value = String(raw || '').trim()
  if (!value) return ''
  return value.startsWith('http') ? value : `https://${value}`
}

async function readBuildAt(baseUrl) {
  if (!baseUrl) return null
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/build.json?t=${Date.now()}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  }
}

function sameBuild(actual, expected) {
  if (!actual || !expected) return false
  const fields = ['version', 'commit', 'builtAt']
  if (!fields.every(key => actual[key] === expected[key])) return false
  if (expected.distSha256 && actual.distSha256 !== expected.distSha256) return false
  return true
}

async function waitForProduction(targetBuild, failedMarker, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  let last = '无响应'
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/build.json?t=${Date.now()}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(10000),
      })
      if (response.ok) {
        const remote = await response.json()
        last = JSON.stringify({
          version: remote.version,
          commit: remote.commit,
          builtAt: remote.builtAt,
          distSha256: remote.distSha256,
        })
        if (targetBuild) {
          if (sameBuild(remote, targetBuild)) return remote
        } else if (
          remote.commit !== failedMarker.commit ||
          remote.builtAt !== failedMarker.builtAt ||
          (failedMarker.distSha256 && remote.distSha256 !== failedMarker.distSha256)
        ) {
          return remote
        }
      } else {
        last = `HTTP ${response.status}`
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await sleep(3000)
  }
  throw new Error(`生产 /build.json 未在 ${Math.round(timeoutMs / 1000)} 秒内回到目标构建 · 最后看到：${last}`)
}

async function save() {
  const statePath = argOf('--state')
  if (!statePath) throw new Error('save 需要 --state <路径>')
  const listed = await cfApi('/deployments?per_page=25&page=1')
  const deployments = Array.isArray(listed.result) ? listed.result : []
  const successfulProduction = deployments
    .filter(item => item?.environment === 'production' && item?.latest_stage?.status === 'success')
    .sort((a, b) => String(b.created_on || '').localeCompare(String(a.created_on || '')))
  const chosen = successfulProduction[0] || null
  const url = normalizeUrl(chosen?.url)
  const build = chosen ? await readBuildAt(url) : null
  const state = {
    savedAt: new Date().toISOString(),
    project: PROJECT,
    deployment: chosen
      ? {
          id: chosen.id,
          url,
          short_id: chosen.short_id || '',
          created_on: chosen.created_on || '',
          build,
        }
      : null,
  }
  mkdirSync(dirname(resolve(statePath)), { recursive: true })
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  if (!chosen) {
    console.log('⚠ 未找到成功的 production deployment，已记录为空；本次失败时没有可回滚目标。')
  } else {
    console.log(
      `已记录上一个成功生产部署：${chosen.id} · ${url} · build ${build ? `${build.version}/${String(build.commit || '').slice(0, 7)}/${build.builtAt}` : '未读取到'}`,
    )
  }
}

function listRollbackReleases(repo) {
  if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) throw new Error('缺少 GH_TOKEN，无法列出回滚包 Release')
  const output = execFileSync(
    'gh',
    [
      'release',
      'list',
      '--repo',
      repo,
      '--limit',
      '30',
      '--json',
      'tagName,createdAt',
      '--jq',
      '.[] | select(.tagName | startswith("rollback-")) | [.createdAt, .tagName] | @tsv',
    ],
    { encoding: 'utf8', env: process.env },
  ).trim()
  return output
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [createdAt, tagName] = line.split('\t')
      return { createdAt, tagName }
    })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(item => item.tagName)
}

async function fallbackRedeploy(previous, failedMarker) {
  const repo = (process.env.GH_REPO || '').trim()
  if (!repo) throw new Error('缺少 GH_REPO，无法降级重部署 GitHub Release 回滚包')
  const tags = listRollbackReleases(repo)
  if (tags.length === 0) throw new Error('没有可用的 rollback-* Release 回滚包')
  const temp = mkdtempSync(join(tmpdir(), 'only-us-rollback-'))
  try {
    let lastError = null
    for (const tag of tags.slice(0, 3)) {
      try {
        console.log(`API 回滚不可用，尝试降级重部署回滚包 Release：${tag}`)
        execFileSync('gh', ['release', 'download', tag, '--repo', repo, '--pattern', '*rollback.tar.gz*', '--dir', temp], {
          stdio: 'inherit',
          env: process.env,
        })
        const files = readdirSync(temp)
        const archiveName = files.find(name => name.endsWith('rollback.tar.gz'))
        if (!archiveName) throw new Error(`Release ${tag} 没有 rollback.tar.gz`)
        const archivePath = join(temp, archiveName)
        const shaFile = join(temp, `${archiveName}.sha256`)
        if (existsSync(shaFile)) {
          const expected = readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0]
          const actual = createHash('sha256').update(readFileSync(archivePath)).digest('hex')
          if (expected && expected !== actual) throw new Error(`回滚包 SHA256 不匹配：${archiveName}`)
        }
        const extracted = join(temp, `extract-${tag}`)
        mkdirSync(extracted, { recursive: true })
        execFileSync('tar', ['xzf', archivePath, '-C', extracted], { stdio: 'inherit' })
        const findDist = dir => {
          for (const name of readdirSync(dir)) {
            const full = join(dir, name)
            if (statSync(full).isDirectory()) {
              if (existsSync(join(full, 'build.json'))) return full
              const nested = findDist(full)
              if (nested) return nested
            }
          }
          return ''
        }
        const distDir = findDist(extracted)
        if (!distDir) throw new Error(`回滚包 ${tag} 解压后找不到 dist/build.json`)
        const wranglerBin = resolve('node_modules/wrangler/bin/wrangler.js')
        if (!existsSync(wranglerBin)) throw new Error(`找不到 wrangler：${wranglerBin}`)
        const deployEnv = { ...process.env }
        for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']) delete deployEnv[key]
        const result = spawnSync(
          process.execPath,
          ['--dns-result-order=ipv4first', wranglerBin, 'pages', 'deploy', distDir, '--project-name', PROJECT, '--branch', 'main'],
          { env: deployEnv, stdio: 'inherit', timeout: 240000 },
        )
        if (result.status !== 0) throw new Error(`wrangler pages deploy 回滚包失败（exit ${result.status}）`)
        const restored = await waitForProduction(previous.build || null, failedMarker, 120000)
        console.log(`✅ 已通过回滚包 ${tag} 重新部署恢复：${restored.version} · ${String(restored.commit || '').slice(0, 7)} · ${restored.builtAt}`)
        return
      } catch (error) {
        lastError = error
        console.error(`回滚包 ${tag} 恢复失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    throw lastError || new Error('所有回滚包都恢复失败')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

async function rollback() {
  const statePath = argOf('--state')
  const markerPath = argOf('--marker')
  if (!statePath) throw new Error('rollback 需要 --state <路径>')
  const markerExists = markerPath && existsSync(markerPath)
  if (!markerExists) {
    console.log('本 run 未成功执行新部署（无部署标记），跳过回滚。')
    return
  }
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
  if (!marker?.deployed) {
    console.log('部署标记不是 deployed=true，跳过回滚。')
    return
  }
  if (!existsSync(statePath)) throw new Error(`找不到部署前保存的状态：${statePath}`)
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  const previous = state?.deployment
  if (!previous?.id) {
    throw new Error('没有记录到上一个成功的 production deployment，无法自动回滚；请按回滚包 ROLLBACK.md 人工处理')
  }
  console.error(`⚠ 发布后实测失败（新构建 ${marker.commit?.slice(0, 7)}/${marker.builtAt}），开始自动回滚到上一个成功部署 ${previous.id}`)
  let apiFailure = null
  try {
    const response = await cfApi(`/deployments/${previous.id}/rollback`, { method: 'POST', body: '{}' })
    const rolled = response.result
    console.log(`已调用 Cloudflare Pages rollback API：目标 ${previous.id}，返回 deployment ${rolled?.id || '?'}（${normalizeUrl(rolled?.url) || '?'}）`)
    const restored = await waitForProduction(previous.build || null, marker, 120000)
    console.log(`✅ 已自动回滚到上一个成功部署：${restored.version} · ${String(restored.commit || '').slice(0, 7)} · ${restored.builtAt}`)
    return
  } catch (error) {
    apiFailure = error
    console.error(`Cloudflare Pages rollback API 回滚失败：${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    await fallbackRedeploy(previous, marker)
  } catch (fallbackError) {
    throw new Error(
      `自动回滚失败：API 回滚=${apiFailure instanceof Error ? apiFailure.message : String(apiFailure)}；回滚包恢复=${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
    )
  }
}

try {
  if (mode === 'save') await save()
  else if (mode === 'rollback') await rollback()
  else throw new Error('用法：node scripts/ci-pages-rollback.mjs <save|rollback> --state <路径> [--marker <路径>] [--base <URL>]')
} catch (error) {
  console.error(`❌ ci-pages-rollback: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}