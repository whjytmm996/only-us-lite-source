import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { homeFirstPacketPlugin } from './scripts/home-first-packet-plugin.mjs'

// 常规多文件构建：HLS / WebRTC 只在进入房间时按需下载，首屏不再背整包。
// base 必须是绝对路径：详情深链 /m/tmdb-movie-123 下，./assets/* 会被解析成 /m/assets/* 直接 404。
export default defineConfig({
  base: '/',
  plugins: [react(), homeFirstPacketPlugin()],
  build: {
    target: 'es2020',
    cssCodeSplit: false,
    assetsInlineLimit: 4096,
  },
})
