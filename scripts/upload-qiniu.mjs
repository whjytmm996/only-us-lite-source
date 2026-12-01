#!/usr/bin/env node
/**
 * 七牛云上传脚本（不把 AK/SK 写进代码，只从环境变量读取）
 *
 * 用法：
 *   $env:QINIU_ACCESS_KEY="..."
 *   $env:QINIU_SECRET_KEY="..."
 *   $env:QINIU_BUCKET="your-bucket"
 *   $env:QINIU_DOMAIN="https://your-domain.com"
 *   node scripts/upload-qiniu.mjs "D:\movies\sintel.mp4" "movies/sintel.mp4"
 *
 * 上传完成后会输出一个可直接粘贴到「一起看」播放器里的直链。
 */
import { openAsBlob } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const [, , filePath, keyArg] = process.argv

function fail(message) {
  console.error(`\n[upload-qiniu] ${message}\n`)
  process.exit(1)
}

if (!filePath) {
  fail('缺少本地文件路径。用法: node scripts/upload-qiniu.mjs <file> [object-key]')
}

const accessKey = process.env.QINIU_ACCESS_KEY
const secretKey = process.env.QINIU_SECRET_KEY
const bucket = process.env.QINIU_BUCKET
const domain = process.env.QINIU_DOMAIN

if (!accessKey || !secretKey || !bucket || !domain) {
  fail(
    '缺少环境变量。需要 QINIU_ACCESS_KEY / QINIU_SECRET_KEY / QINIU_BUCKET / QINIU_DOMAIN。\n' +
      '不要把 AK/SK 发到聊天里，只在本机终端设置环境变量。',
  )
}

const key = keyArg || path.basename(filePath)

function base64Url(buffer) {
  return Buffer.from(buffer)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

const putPolicy = {
  scope: `${bucket}:${key}`,
  deadline: Math.floor(Date.now() / 1000) + 3600,
  insertOnly: 0,
}
const encodedPolicy = base64Url(JSON.stringify(putPolicy))
const signature = base64Url(crypto.createHmac('sha1', secretKey).update(encodedPolicy).digest())
const uploadToken = `${accessKey}:${signature}:${encodedPolicy}`

console.log(`[upload-qiniu] uploading ${filePath} -> ${bucket}:${key}`)

const blob = await openAsBlob(filePath, { type: 'application/octet-stream' })
const form = new FormData()
form.append('token', uploadToken)
form.append('key', key)
form.append('file', blob, path.basename(filePath))

const response = await fetch('https://upload.qiniup.com/', {
  method: 'POST',
  body: form,
})

const text = await response.text()
if (!response.ok) {
  fail(`上传失败 HTTP ${response.status}: ${text.slice(0, 500)}`)
}

let payload
try {
  payload = JSON.parse(text)
} catch {
  fail(`上传返回无法解析: ${text.slice(0, 500)}`)
}

if (!payload.key) {
  fail(`上传返回没有 key: ${text.slice(0, 500)}`)
}

const publicUrl = `${domain.replace(/\/+$/, '')}/${encodeURI(payload.key)}`
console.log('\n[upload-qiniu] 上传成功')
console.log(`URL: ${publicUrl}`)
console.log('\n把上面的 URL 粘贴到「一起看」房间里的「加载自己的直链」即可。')
