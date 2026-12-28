const ROOM_CODE_RE = /^[A-Z0-9]{6}$/
const CLIENT_RE = /^[A-Za-z0-9_-]{16,64}$/
const MAX_STATE_BYTES = 24_000
const MAX_CLIENTS = 2

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function allowedOrigin(request) {
  const origin = request.headers.get('Origin') || ''
  if (!origin) return true
  try {
    const url = new URL(origin)
    if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) return true
    if (url.protocol !== 'https:') return false
    return url.hostname === 'only-us-lite.pages.dev' || url.hostname.endsWith('.only-us-lite.pages.dev')
  } catch {
    return false
  }
}

export class RoomSocket {
  constructor(ctx) {
    this.ctx = ctx
    this.sessions = new Map()
  }

  async fetch(request) {
    const url = new URL(request.url)
    // 在线名单：房间接口占满时用它分辨「真的两个人」和「被杀掉的页面留下的幽灵」。
    if (url.pathname === '/peers') {
      return json({ peers: [...this.sessions.keys()] })
    }
    if (url.pathname !== '/ws') return json({ error: 'not_found' }, 404)
    if (!allowedOrigin(request)) return json({ error: 'origin_not_allowed' }, 403)

    const upgrade = request.headers.get('Upgrade')
    if (upgrade !== 'websocket') return json({ error: 'upgrade_required' }, 426)

    const clientId = url.searchParams.get('clientId') || ''
    if (!CLIENT_RE.test(clientId)) return json({ error: 'invalid_client' }, 400)

    const existing = this.sessions.get(clientId)
    if (existing) {
      try {
        existing.close(1000, 'replaced')
      } catch {
        /* already closed */
      }
      this.sessions.delete(clientId)
    }
    if (this.sessions.size >= MAX_CLIENTS) return json({ error: 'room_full', code: 'room_full' }, 409)

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    server.accept()
    this.sessions.set(clientId, server)

    server.send(JSON.stringify({ type: 'ready', clientId, peers: [...this.sessions.keys()] }))
    this.broadcast({ type: 'peer-joined', clientId }, clientId)

    server.addEventListener('message', event => {
      const raw = String(event.data ?? '')
      if (raw.length > MAX_STATE_BYTES) {
        server.send(JSON.stringify({ type: 'error', code: 'message_too_large' }))
        return
      }
      let message
      try {
        message = JSON.parse(raw)
      } catch {
        return
      }
      if (!message || typeof message !== 'object') return

      if (message.type === 'state') {
        const state = message.state
        if (!state || typeof state !== 'object' || state.by !== clientId) return
        if (JSON.stringify(state).length > MAX_STATE_BYTES) {
          server.send(JSON.stringify({ type: 'error', code: 'state_too_large' }))
          return
        }
        this.broadcast({ type: 'state', state }, clientId)
        return
      }

      if (message.type === 'presence') {
        const presence = message.presence
        if (!presence || typeof presence !== 'object') return
        this.broadcast({ type: 'presence', clientId, presence }, clientId)
        return
      }

      if (message.type === 'reaction') {
        const reaction = message.reaction
        if (!reaction || typeof reaction !== 'object') return
        if (typeof reaction.id !== 'string' || !reaction.id || reaction.id.length > 64) return
        if (!['laugh', 'scared', 'heart'].includes(reaction.kind)) return
        if (typeof reaction.emoji !== 'string' || !reaction.emoji || reaction.emoji.length > 8) return
        if (typeof reaction.at !== 'number') return
        this.broadcast({ type: 'reaction', clientId, reaction }, clientId)
        return
      }

      if (message.type === 'signal') {
        if (typeof message.target !== 'string' || !CLIENT_RE.test(message.target)) return
        if (!message.signal || typeof message.signal !== 'object') return
        if (JSON.stringify(message.signal).length > MAX_STATE_BYTES) return
        const target = this.sessions.get(message.target)
        if (target) {
          target.send(JSON.stringify({ type: 'signal', clientId, signal: message.signal }))
        }
        return
      }

      if (message.type === 'sync') {
        this.broadcast({ type: 'sync-request', clientId }, clientId)
        return
      }

      if (message.type === 'ping') {
        server.send(JSON.stringify({ type: 'pong', at: Date.now() }))
      }
    })

    const remove = () => {
      if (this.sessions.get(clientId) === server) {
        this.sessions.delete(clientId)
        this.broadcast({ type: 'peer-left', clientId }, clientId)
      }
    }
    server.addEventListener('close', remove)
    server.addEventListener('error', remove)

    return new Response(null, { status: 101, webSocket: client })
  }

  broadcast(message, exceptClientId) {
    const raw = JSON.stringify(message)
    for (const [clientId, socket] of this.sessions) {
      if (clientId === exceptClientId) continue
      try {
        socket.send(raw)
      } catch {
        this.sessions.delete(clientId)
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const code = (url.searchParams.get('code') || '').toUpperCase()
    if (!ROOM_CODE_RE.test(code)) return json({ error: 'invalid_room_code' }, 400)
    const stub = env.ROOM_SOCKET.get(env.ROOM_SOCKET.idFromName(code))
    return stub.fetch(request)
  }
}
