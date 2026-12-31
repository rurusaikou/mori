/**
 * 作用：定义 Content、Service Worker、offscreen 与标签页之间的类型化消息协议。
 * 输入：无运行时输入；类型由各 Extension 上下文引用。
 * 输出：RuntimeRequest、RuntimeResponse、TabMessage 和 PlaybackHostRequest 类型。
 */
import type { ConversationMessage, MusicMemory, MusicMomentInput, MusicTrack, PlaybackMode, PlaybackState } from '@mori/domain'
import type { PlaybackHostCommand, PlaybackHostEvent, PlaybackHostPayload } from '@mori/contracts/playback-host'

export type { PlaybackHostEvent, SpotifySdkTrack } from '@mori/contracts/playback-host'

export type RuntimeRequest =
  | { type: 'MORI_GET_STATE' }
  | { type: 'MORI_GET_PRESENCE_STATE' }
  | { type: 'MORI_SAVE_POSITION'; position: { x: number; y: number } }
  | { type: 'MORI_CONNECT_SPOTIFY' }
  | { type: 'MORI_DISCONNECT_SPOTIFY' }
  | { type: 'MORI_GET_SPOTIFY_CONNECTION' }
  | { type: 'MORI_TOGGLE_PLAYBACK' }
  | { type: 'MORI_PLAYBACK_COMMAND'; command: 'next' | 'previous' }
  | { type: 'MORI_SEEK_PLAYBACK'; positionMs: number }
  | { type: 'MORI_SET_PLAYBACK_MODE'; mode: PlaybackMode }
  | { type: 'MORI_GET_PLAYLISTS' }
  | { type: 'MORI_GET_LIBRARY_CACHE_STATUS'; playlistId?: string }
  | { type: 'MORI_REFRESH_LIBRARY' }
  | { type: 'MORI_GET_PLAYLIST_TRACKS'; playlistId: string }
  | { type: 'MORI_PLAY_URI'; track: MusicTrack; contextUri?: string; navigationQueue?: MusicTrack[] }
  | { type: 'MORI_GET_COMPANION_DATA' }
  | { type: 'MORI_SEND_MESSAGE'; text: string; requestId?: string }
  | { type: 'MORI_SAVE_MEMORY'; moment: MusicMomentInput }
  | { type: 'MORI_GET_MUSIC_PREFERENCE' }
  | { type: 'MORI_ANALYZE_MUSIC_PREFERENCE' }
  | { type: 'MORI_GET_PENDING_MEMORIES' }
  | { type: 'MORI_CONFIRM_MEMORY'; id: string }
  | { type: 'MORI_DELETE_MEMORY'; id: string }
  | { type: 'MORI_REJECT_MEMORY'; id: string }
  | { type: 'MORI_UPDATE_MEMORY'; id: string; content: string }
  | { type: 'PLAYBACK_EVENT'; event: PlaybackHostEvent }

export type TabMessage =
  | { type: 'MORI_SET_VISIBILITY'; visible: boolean }
  | { type: 'MORI_PLAYBACK_STATE'; state: PlaybackState }
  | { type: 'MORI_COMPANION_DATA'; messages: ConversationMessage[]; memories: MusicMemory[] }
  | { type: 'MORI_CHAT_STREAM'; requestId: string; phase: 'started' | 'delta' | 'reset' | 'tool_start' | 'complete'; text?: string; toolName?: string }

export type PlaybackHostRequest = {
  target: 'offscreen'
  type: PlaybackHostCommand
  // hostUrl configures the Extension-owned iframe and is intentionally not part of the
  // cross-origin host protocol. Only the short-lived token crosses that boundary.
  payload?: PlaybackHostPayload & { hostUrl?: string }
}

export type RuntimeResponse<T = unknown> = { ok: true; result: T } | { ok: false; error: string }
