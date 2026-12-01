// hls.js 的 light 构建保留 MP4/HLS playlists/fragments/AES-128/多码率，
// 去掉字幕、备用音轨与 EME(DRM)。本项目不实现字幕/音轨，也不支持 DRM，
// 用 light 构建能显著减小单文件产物体积。
declare module 'hls.js/light' {
  export * from 'hls.js'
  export { default } from 'hls.js'
}
