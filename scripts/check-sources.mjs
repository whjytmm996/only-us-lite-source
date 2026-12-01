// 逐条检查内置片库：浏览器能否直连（HTTP 200 + 允许跨域）。
// 用法：node scripts/check-sources.mjs
// 说明：MP4 走 <video src> 不强制要求 CORS，这里对 .mp4 只检查状态码；m3u8 必须带 ACAO。

const SOURCES = [
  { title: 'Big Buck Bunny 60s', url: 'https://cdn.jsdelivr.net/gh/mediaelement/mediaelement-files@master/big_buck_bunny.mp4' },
  { title: 'Sintel 预告', url: 'https://media.w3.org/2010/05/sintel/trailer.mp4' },
  { title: 'Big Buck Bunny 10s', url: 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/1080/Big_Buck_Bunny_1080_10s_1MB.mp4' },
  { title: 'Pexels 3571264', url: 'https://videos.pexels.com/video-files/3571264/3571264-hd_1920_1080_30fps.mp4' },
  { title: 'Tears of Steel HLS', url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8' },
  { title: 'Big Buck Bunny ABR HLS', url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8' },
  { title: 'Blender 频道直播 HLS', url: 'https://ireplay.tv/test/hd_blender.m3u8' },
]

// 仅用于检查第三方源的 CORS；改成自己的站点或本机地址均可。
const ORIGIN = process.env.CHECK_ORIGIN || 'http://localhost:5173'

async function check(source) {
  const isHls = /\.m3u8(\?|$)/i.test(source.url)
  try {
    const res = await fetch(source.url, {
      method: 'GET',
      headers: { Origin: ORIGIN, 'User-Agent': 'Mozilla/5.0 onlyus-source-check' },
      signal: AbortSignal.timeout(20000),
    })
    // 只看响应头，不下载整个文件
    await res.body?.cancel()
    const acao = res.headers.get('access-control-allow-origin')
    const ok = res.ok && (!isHls || Boolean(acao))
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${source.title}  ${res.status}  ACAO=${acao ?? '-'}  ${source.url}`)
    return ok
  } catch (err) {
    console.log(`FAIL ${source.title}  ${err.message}  ${source.url}`)
    return false
  }
}

const results = []
for (const source of SOURCES) results.push(await check(source))
const failed = results.filter(ok => !ok).length
console.log(`\n${results.length - failed}/${results.length} 可用`)
process.exit(failed ? 1 : 0)
