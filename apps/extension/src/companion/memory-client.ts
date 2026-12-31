/**
 * 作用：把浏览器中产生的 Memory 事实同步到服务端事实库。
 * 同步失败不能撤销用户已经完成的本地操作。听歌事件是可选的 best-effort 事实同步，
 * Repository 未配置或本地 API 暂时离线时静默跳过，避免每次 SDK 状态变化污染扩展错误页。
 */
import type { MusicMemory, PlaybackState } from '@mori/domain'
import { extensionStorage } from '../storage/extension-storage'

export async function syncMoment(memory: MusicMemory) {
  return postMemory('/memory/moments', {
    id: memory.id,
    content: memory.note,
    mood: memory.mood,
    tags: [],
    track: memory.track ? trackPayload(memory.track) : null,
    createdAt: memory.createdAt,
    timeZone: localTimeZone(),
  })
}

export async function syncListeningTransition(previous: PlaybackState, current: PlaybackState, source: ListeningSource = 'unknown', recommendationId: string | null = null) {
  const events: Array<{ state: PlaybackState; type: ListeningEventType }> = []
  const changed = previous.track?.uri !== current.track?.uri
  if (changed && previous.track && previous.isPlaying) {
    const ratio = previous.durationMs > 0 ? previous.progressMs / previous.durationMs : 0
    events.push({ state: previous, type: ratio >= 0.9 ? 'completed' : 'skipped' })
  }
  if (current.track && current.isPlaying && (changed || !previous.isPlaying)) events.push({ state: current, type: 'started' })
  if (!changed && previous.track && previous.isPlaying && !current.isPlaying) events.push({ state: current, type: 'paused' })
  await Promise.allSettled(events.map(({ state, type }) => postMemory('/memory/events/listening', {
    eventId: crypto.randomUUID(),
    type,
    source,
    // Phase 2：仅当跃迁由该推荐动作引起时关联；确定不了传 null，服务端记 unknown。
    recommendationId,
    actionId: recommendationId,
    track: trackPayload(state.track!),
    positionMs: state.progressMs,
    durationMs: state.durationMs,
    occurredAt: new Date().toISOString(),
    timeZone: localTimeZone(),
  })))
}

async function postMemory(path: string, body: unknown) {
  const apiBaseUrl = (await extensionStorage.getApiBaseUrl()).replace(/\/$/, '')
  const response = await fetch(`${apiBaseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const result = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new Error(result.error || `Memory HTTP ${response.status}`)
  return result
}

function trackPayload(track: NonNullable<PlaybackState['track']>) {
  return { uri: track.uri, isrc: track.isrc, title: track.title, artist: track.artist }
}
function localTimeZone() { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' }
type ListeningSource = 'user_selected' | 'agent_selected' | 'autoplay' | 'unknown'
type ListeningEventType = 'started' | 'paused' | 'completed' | 'skipped'

export type PendingMemory = { id: string; kind: string; content: string; status: string; createdAt?: string }

// candidate 记忆只在设置页确认（已拍板：对话中从不主动问）。
export async function listPendingMemories(): Promise<PendingMemory[]> {
  const apiBaseUrl = (await extensionStorage.getApiBaseUrl()).replace(/\/$/, '')
  const response = await fetch(`${apiBaseUrl}/memory/memories`)
  const result = await response.json().catch(() => ({})) as { memories?: PendingMemory[]; error?: string }
  if (!response.ok) throw new Error(result.error || `Memory HTTP ${response.status}`)
  return (result.memories ?? []).filter((memory) => memory.status === 'candidate')
}

export async function confirmPendingMemory(id: string) {
  return postMemory(`/memory/memories/${id}/confirm`, {})
}

export async function rejectPendingMemory(id: string) {
  return postMemory(`/memory/memories/${id}/reject`, {})
}

export async function updatePendingMemory(id: string, content: string) {
  const apiBaseUrl = (await extensionStorage.getApiBaseUrl()).replace(/\/$/, '')
  const response = await fetch(`${apiBaseUrl}/memory/memories/${id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }),
  })
  const result = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new Error(result.error || `Memory HTTP ${response.status}`)
  return result
}

export async function deletePendingMemory(id: string) {
  const apiBaseUrl = (await extensionStorage.getApiBaseUrl()).replace(/\/$/, '')
  const response = await fetch(`${apiBaseUrl}/memory/memories/${id}`, { method: 'DELETE' })
  if (!response.ok) throw new Error(`Memory HTTP ${response.status}`)
  return response.json().catch(() => ({}))
}
