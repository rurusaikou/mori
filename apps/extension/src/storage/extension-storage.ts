/**
 * 作用：集中封装 Chrome local/session storage 的键、类型和缓存版本边界。
 * 输入：Spotify 配置、Token、Presence、Companion、PlaybackState 与曲库缓存数据。
 * 输出：类型化存储读取结果，以及写入、删除操作返回的 Promise。
 */
import { DEFAULT_API_BASE_URL, DEFAULT_PLAYBACK_HOST_URL, STORAGE_KEYS } from '../shared/constants'
import type { ConversationMessage, ConversationState, MusicMemory, MusicActionExecution, MusicPlaylist, MusicPreferenceProfile, MusicTrack, PlaybackState } from '@mori/domain'

export type SpotifyToken = { accessToken: string; refreshToken?: string; expiresAt: number }
export type PresencePosition = { x: number; y: number }
export type PendingAgentActionResult = MusicActionExecution & {
  actionId: string
  resultVersion: 1
  lifecycle: 'SETTLED' | 'TIMED_OUT' | 'CANCELLED'
  settledAt: number
  exchangeId: string
  runId: string
  actionResultToken: string
  finalResponse: string
  /** v1 result compatibility only; v2 uses lifecycle + business outcome. */
  status?: 'COMPLETED' | 'FAILED'
  currentTrack: MusicTrack | null
  timeZone: string
}
export type StoredConversationState = { localDate: string; threadId?: string; state: ConversationState }
export type SpotifyLibraryCache = {
  version: 5
  playlists?: { fetchedAt: number; data: MusicPlaylist[] }
  tracks: Record<string, { fetchedAt: number; data: MusicTrack[] }>
}

async function localGet<T>(key: string, fallback: T): Promise<T> {
  const result = await chrome.storage.local.get(key)
  return (result[key] as T | undefined) ?? fallback
}

export const extensionStorage = {
  // Keep every key behind this adapter. The service worker additionally marks both Chrome
  // stores TRUSTED_CONTEXTS so content scripts cannot retrieve OAuth or companion data.
  getClientId: () => localGet(STORAGE_KEYS.clientId, ''),
  setClientId: (value: string) => chrome.storage.local.set({ [STORAGE_KEYS.clientId]: value }),
  getToken: () => localGet<SpotifyToken | null>(STORAGE_KEYS.token, null),
  setToken: (value: SpotifyToken) => chrome.storage.local.set({ [STORAGE_KEYS.token]: value }),
  removeToken: () => chrome.storage.local.remove(STORAGE_KEYS.token),
  getTestUri: () => localGet(STORAGE_KEYS.testUri, ''),
  setTestUri: (value: string) => chrome.storage.local.set({ [STORAGE_KEYS.testUri]: value }),
  getPlaybackHostUrl: () => localGet(STORAGE_KEYS.playbackHostUrl, DEFAULT_PLAYBACK_HOST_URL),
  setPlaybackHostUrl: (value: string) => chrome.storage.local.set({ [STORAGE_KEYS.playbackHostUrl]: value }),
  getApiBaseUrl: () => localGet(STORAGE_KEYS.apiBaseUrl, DEFAULT_API_BASE_URL),
  setApiBaseUrl: (value: string) => chrome.storage.local.set({ [STORAGE_KEYS.apiBaseUrl]: value }),
  getPresenceEnabled: () => localGet(STORAGE_KEYS.presenceEnabled, false),
  setPresenceEnabled: (value: boolean) => chrome.storage.local.set({ [STORAGE_KEYS.presenceEnabled]: value }),
  getPosition: () => localGet<PresencePosition | null>(STORAGE_KEYS.position, null),
  setPosition: (value: PresencePosition) => chrome.storage.local.set({ [STORAGE_KEYS.position]: value }),
  getConversation: () => localGet<ConversationMessage[]>(STORAGE_KEYS.conversation, []),
  setConversation: (value: ConversationMessage[]) => chrome.storage.local.set({ [STORAGE_KEYS.conversation]: value }),
  getConversationState: () => localGet<StoredConversationState | null>(STORAGE_KEYS.conversationState, null),
  setConversationState: (value: StoredConversationState) => chrome.storage.local.set({ [STORAGE_KEYS.conversationState]: value }),
  getPendingAgentActionResults: () => localGet<PendingAgentActionResult[]>(STORAGE_KEYS.pendingAgentActionResults, []),
  setPendingAgentActionResults: (value: PendingAgentActionResult[]) => chrome.storage.local.set({ [STORAGE_KEYS.pendingAgentActionResults]: value }),
  getMemories: () => localGet<MusicMemory[]>(STORAGE_KEYS.memories, []),
  setMemories: (value: MusicMemory[]) => chrome.storage.local.set({ [STORAGE_KEYS.memories]: value }),
  getMusicPreference: () => localGet<MusicPreferenceProfile | null>(STORAGE_KEYS.musicPreference, null),
  setMusicPreference: (value: MusicPreferenceProfile) => chrome.storage.local.set({ [STORAGE_KEYS.musicPreference]: value }),
  async getPlayback(): Promise<PlaybackState | null> {
    // Playback is a session snapshot, not a durable preference. Spotify remains the source of
    // truth after a browser restart, while local/session preferences survive separately.
    const result = await chrome.storage.session.get(STORAGE_KEYS.playback)
    return (result[STORAGE_KEYS.playback] as PlaybackState | undefined) ?? null
  },
  setPlayback: (value: PlaybackState) => chrome.storage.session.set({ [STORAGE_KEYS.playback]: value }),
  async getNavigationQueue(): Promise<MusicTrack[]> {
    const result = await chrome.storage.session.get(STORAGE_KEYS.navigationQueue)
    return (result[STORAGE_KEYS.navigationQueue] as MusicTrack[] | undefined) ?? []
  },
  setNavigationQueue: (value: MusicTrack[]) => chrome.storage.session.set({ [STORAGE_KEYS.navigationQueue]: value }),
  removeNavigationQueue: () => chrome.storage.session.remove(STORAGE_KEYS.navigationQueue),
  async getLibraryCache(): Promise<SpotifyLibraryCache> {
    const result = await chrome.storage.session.get(STORAGE_KEYS.libraryCache)
    const cache = result[STORAGE_KEYS.libraryCache] as SpotifyLibraryCache | undefined
    // Cache v5 includes album names for structured catalog matching. Invalidate only the
    // disposable session cache; conversations and preferences remain intact.
    return cache?.version === 5 ? cache : { version: 5, tracks: {} }
  },
  setLibraryCache: (value: SpotifyLibraryCache) => chrome.storage.session.set({ [STORAGE_KEYS.libraryCache]: value }),
  removeLibraryCache: () => chrome.storage.session.remove(STORAGE_KEYS.libraryCache),
}
