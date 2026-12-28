export type FeedbackType = 'watermark' | 'unplayable' | 'wrong_episode' | 'poster_wrong' | 'other'

export async function submitFeedback(payload: {
  type: FeedbackType
  titleId?: string
  titleName?: string
  lineId?: string
  sourceId?: string
  roomCode?: string
  reporterRole?: string
  checkpoint?: 'start' | 'mid' | 'end'
  timeSec?: number
  note?: string
}): Promise<{ ok: boolean; id?: number }> {
  try {
    const response = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!response.ok) return { ok: false }
    return (await response.json()) as { ok: boolean; id?: number }
  } catch {
    return { ok: false }
  }
}
