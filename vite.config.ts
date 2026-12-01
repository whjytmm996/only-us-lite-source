import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// 常规多文件构建：HLS / WebRTC 只在进入房间时按需下载，首屏不再背整包。
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    target: 'es2020',
    cssCodeSplit: false,
    assetsInlineLimit: 4096,
  },
})
