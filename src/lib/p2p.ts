/**
 * 双人房间的 WebRTC 快速通道。
 *
 * 只负责把极小的播放状态从一端直接送到另一端；连接失败、被 NAT 阻断、
 * 或者对端不支持时，use-room 仍会走原来的 WebSocket / Supabase / D1 路径。
 * 这里不传视频，只传 state / presence / reaction。
 */

export type PeerSignal = {
  sdp?: RTCSessionDescriptionInit
  candidate?: RTCIceCandidateInit
}

type Handlers = {
  onState: (state: unknown) => void
  onPresence: (peerId: string, presence: unknown) => void
  onReaction: (reaction: unknown) => void
  onOpen?: () => void
}

type Options = {
  selfId: string
  sendSignal: (target: string, signal: PeerSignal) => void
  handlers: Handlers
}

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
  ],
  iceCandidatePoolSize: 2,
  bundlePolicy: 'max-bundle',
}

const MAX_MESSAGE_BYTES = 24_000

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export class PeerLink {
  private pc: RTCPeerConnection | null = null
  private channel: RTCDataChannel | null = null
  private peerId = ''
  private pendingCandidates: RTCIceCandidateInit[] = []
  private closed = false
  private offering = false

  private readonly options: Options

  constructor(options: Options) {
    this.options = options
  }

  get isOpen(): boolean {
    return this.channel?.readyState === 'open'
  }

  get peer(): string {
    return this.peerId
  }

  ensure(peerId: string): void {
    if (!peerId || peerId === this.options.selfId || this.closed) return
    if (typeof RTCPeerConnection === 'undefined') return
    if (this.peerId === peerId) {
      if (this.pc && this.pc.connectionState !== 'failed' && this.pc.connectionState !== 'closed') return
      this.reset()
    } else {
      this.reset()
    }

    this.peerId = peerId
    let pc: RTCPeerConnection
    try {
      pc = new RTCPeerConnection(RTC_CONFIG)
    } catch {
      this.peerId = ''
      return
    }
    this.pc = pc
    pc.onicecandidate = event => {
      if (event.candidate) {
        this.options.sendSignal(peerId, { candidate: event.candidate.toJSON() })
      }
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (this.pc === pc) this.reset()
      }
    }
    pc.ondatachannel = event => this.attach(event.channel)

    // 两端同时发起会打架；固定 clientId 较小的一端做 offer。
    if (this.options.selfId < peerId) {
      this.offering = true
      try {
        this.attach(pc.createDataChannel('onlyus-state', { ordered: true }))
      } catch {
        this.reset()
        return
      }
      void this.makeOffer()
    }
  }

  handleSignal(from: string, signal: PeerSignal): void {
    if (!from || from === this.options.selfId || this.closed) return
    if (typeof RTCPeerConnection === 'undefined') return
    if (this.peerId !== from || !this.pc) this.ensure(from)
    const pc = this.pc
    if (!pc) return

    void (async () => {
      try {
        if (signal.sdp) {
          if (signal.sdp.type === 'offer') {
            if (pc.signalingState !== 'stable') return
            await pc.setRemoteDescription(signal.sdp)
            await this.flushCandidates(pc)
            const answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)
            this.options.sendSignal(from, { sdp: pc.localDescription ?? undefined })
            return
          }
          if (signal.sdp.type === 'answer' && pc.signalingState === 'have-local-offer') {
            await pc.setRemoteDescription(signal.sdp)
            await this.flushCandidates(pc)
          }
          return
        }
        if (signal.candidate) {
          if (pc.remoteDescription) {
            await pc.addIceCandidate(signal.candidate)
          } else {
            this.pendingCandidates.push(signal.candidate)
          }
        }
      } catch {
        // 单次 SDP / ICE 失败不推翻现有中转通道；下一次 ensure 会重建。
      }
    })()
  }

  send(message: unknown): boolean {
    const channel = this.channel
    if (!channel || channel.readyState !== 'open') return false
    try {
      const raw = JSON.stringify(message)
      if (raw.length > MAX_MESSAGE_BYTES) return false
      channel.send(raw)
      return true
    } catch {
      return false
    }
  }

  close(): void {
    this.closed = true
    this.reset()
  }

  private reset(): void {
    this.pendingCandidates = []
    this.offering = false
    const channel = this.channel
    this.channel = null
    if (channel) {
      channel.onopen = null
      channel.onmessage = null
      channel.onclose = null
      try {
        channel.close()
      } catch {
        /* already closed */
      }
    }
    const pc = this.pc
    this.pc = null
    if (pc) {
      pc.onicecandidate = null
      pc.onconnectionstatechange = null
      pc.ondatachannel = null
      try {
        pc.close()
      } catch {
        /* already closed */
      }
    }
    if (!this.closed) this.peerId = ''
  }

  private async makeOffer(): Promise<void> {
    const pc = this.pc
    if (!pc || !this.offering) return
    try {
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      if (this.pc === pc) {
        this.options.sendSignal(this.peerId, { sdp: pc.localDescription ?? undefined })
      }
    } catch {
      this.reset()
    }
  }

  private attach(channel: RTCDataChannel): void {
    this.channel = channel
    channel.onopen = () => this.options.handlers.onOpen?.()
    channel.onmessage = event => {
      const raw = String(event.data)
      if (raw.length > MAX_MESSAGE_BYTES) return
      let message: unknown
      try {
        message = JSON.parse(raw)
      } catch {
        return
      }
      if (!isObject(message)) return
      const type = message.type
      if (type === 'state' && isObject(message.state)) {
        this.options.handlers.onState(message.state)
        return
      }
      if (type === 'presence' && isObject(message.presence)) {
        this.options.handlers.onPresence(this.peerId, message.presence)
        return
      }
      if (type === 'reaction' && isObject(message.reaction)) {
        this.options.handlers.onReaction(message.reaction)
      }
    }
    channel.onclose = () => {
      if (this.channel === channel) this.channel = null
    }
    if (channel.readyState === 'open') this.options.handlers.onOpen?.()
  }

  private async flushCandidates(pc: RTCPeerConnection): Promise<void> {
    const candidates = this.pendingCandidates
    this.pendingCandidates = []
    for (const candidate of candidates) {
      try {
        await pc.addIceCandidate(candidate)
      } catch {
        /* 单个 candidate 失败不影响后续候选 */
      }
    }
  }
}
