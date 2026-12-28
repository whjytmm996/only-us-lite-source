/**
 * 把体检报告回传到后台「体检」页（自动化用；手动可以直接在后台拖 latest.json）。
 *
 * 用法：
 *   ADMIN_TOKEN=xxx node scripts/audit/push-report.mjs [报告路径]
 *   ADMIN_TOKEN=xxx ADMIN_BASE=https://only-us-lite.pages.dev node scripts/audit/push-report.mjs
 *
 * 默认读 /home/user/audit-reports/latest.json；令牌只从环境变量取，不落盘、不打日志。
 */
import { readFileSync } from 'node:fs'

const file = process.argv[2] ?? '/home/user/audit-reports/latest.json'
const base = (process.env.ADMIN_BASE ?? 'https://only-us-lite.pages.dev').replace(/\/$/, '')
const token = (process.env.ADMIN_TOKEN ?? '').trim()

if (!token) {
  console.error('缺少 ADMIN_TOKEN 环境变量（后台管理员令牌），拒绝发送。')
  process.exit(2)
}

let report
try {
  report = JSON.parse(readFileSync(file, 'utf8'))
} catch (error) {
  console.error(`读不了报告 ${file}：${error instanceof Error ? error.message : error}`)
  process.exit(2)
}

const response = await fetch(`${base}/api/admin/audit`, {
  method: 'PUT',
  headers: { 'content-type': 'application/json', 'x-admin-token': token },
  body: JSON.stringify({ report }),
  signal: AbortSignal.timeout(20000),
}).catch(error => {
  console.error(`上传失败：${error instanceof Error ? error.message : error}`)
  process.exit(2)
})

const text = await response.text()
if (!response.ok) {
  console.error(`后台拒绝：HTTP ${response.status} · ${text.slice(0, 200)}`)
  process.exit(1)
}
console.log(`已回传 ${file} → ${base}/api/admin/audit · ${text.slice(0, 120)}`)
