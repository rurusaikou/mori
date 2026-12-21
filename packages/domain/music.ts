export type PlaybackAvailability =
  | 'ready'
  | 'needs-auth'
  | 'needs-premium'
  | 'needs-device'
  | 'autoplay-blocked'
  | 'provider-unavailable'

export type PlaybackMode = 'off' | 'shuffle' | 'context' | 'track'

export type MusicTrack = {
  uri: string
  isrc?: string
  title: string
  artist: string
  album?: string
  /** Spotify catalog release date when available; precision may be year, month or day. */
  releaseDate?: string
  artwork?: string
  durationMs: number
  isPlayable?: boolean
  /** 仅用于 Agent 本次候选溯源，不改变 Spotify 播放语义。 */
  catalogSource?: 'user_library' | 'spotify_search'
}

export type MusicPlaylist = {
  id: string
  uri: string
  name: string
  artwork?: string
  trackCount: number
  isAccessible?: boolean
}

export type PlaybackState = {
  availability: PlaybackAvailability
  isPlaying: boolean
  track: MusicTrack | null
  /** 当前会话内最近一首已确认离开的歌曲；只用于对话引用，不代表完整播放历史。 */
  previousTrack?: MusicTrack | null
  progressMs: number
  durationMs: number
  shuffle: boolean
  repeatMode: 'off' | 'context' | 'track'
  error: string | null
}

export type MusicProvider = {
  connect(): Promise<void>
  disconnect(): Promise<void>
  getPlaybackState(): Promise<PlaybackState>
  toggle(current: PlaybackState): Promise<void>
  next(): Promise<void>
  previous(): Promise<void>
  seek(positionMs: number): Promise<void>
  setPlaybackMode(mode: PlaybackMode): Promise<void>
  getUserPlaylists(): Promise<MusicPlaylist[]>
  getPlaylistTracks(playlistId: string): Promise<MusicTrack[]>
  hasLibraryCache(playlistId?: string): Promise<boolean>
  refreshLibrary(): Promise<MusicPlaylist[]>
  /** queueUris 仅用于没有合法 context URI 的集合，并且首项必须是用户选中的 uri。 */
  playUri(uri: string, contextUri?: string, queueUris?: string[]): Promise<void>
  /** `complete=true` 读取所有可访问歌单；false 是可供精确搜索先行命中的本地缓存。 */
  getSearchableLibraryTracks(complete?: boolean): Promise<MusicTrack[]>
  getPreferenceTracks(): Promise<MusicTrack[]>
  searchTracks(query: string, limit?: number): Promise<MusicTrack[]>
}

export const INITIAL_PLAYBACK_STATE: PlaybackState = {
  availability: 'needs-auth',
  isPlaying: false,
  track: null,
  previousTrack: null,
  progressMs: 0,
  durationMs: 0,
  shuffle: false,
  repeatMode: 'off',
  error: null,
}
