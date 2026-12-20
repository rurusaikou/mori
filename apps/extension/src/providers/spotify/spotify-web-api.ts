/**
 * 作用：封装 Mori 使用的 Spotify Web API 请求及响应数据转换。
 * 输入：有效 access token、设备 ID、歌单 ID、播放 URI 和播放模式参数。
 * 输出：规范化的播放/曲库数据，或包含 Spotify 状态信息的错误。
 */
import type { MusicPlaylist, MusicTrack } from '@mori/domain'
import { getValidAccessToken } from './spotify-auth'

type SpotifyPlayback = {
  is_playing: boolean
  shuffle_state?: boolean
  repeat_state?: 'off' | 'context' | 'track'
  progress_ms?: number
  item?: {
    uri: string
    name: string
    duration_ms: number
    external_ids?: { isrc?: string }
    artists?: { name: string }[]
    album?: { name?: string; images?: { url: string }[] }
  }
}

type SpotifyDevice = { id: string | null; is_active: boolean; is_restricted: boolean; name: string }
type SpotifyPlaylistTrack = { uri: string; name: string; duration_ms: number; is_local?: boolean; is_playable?: boolean; restrictions?: { reason?: string }; external_ids?: { isrc?: string }; artists?: Array<{ name: string }>; album?: { name?: string; release_date?: string; images?: Array<{ url: string }> } }

export class SpotifyApiError extends Error {
  constructor(public status: number, public endpoint: string, message: string) {
    super(message)
    this.name = 'SpotifyApiError'
  }
  get retryable() { return this.status === 408 || this.status === 429 || this.status >= 500 }
}

export const LIKED_TRACKS_ID = 'mori-liked-tracks'

export async function spotifyFetch<T>(path: string, init: RequestInit = {}): Promise<T | null> {
  let token: string
  try {
    token = await getValidAccessToken()
  } catch (error) {
    if (isNetworkFailure(error)) throw new Error('Spotify 登录续期失败：无法连接 accounts.spotify.com，请检查网络后重试')
    throw error
  }

  let response: Response
  try {
    const url = path.startsWith('https://api.spotify.com/v1/') ? path : `https://api.spotify.com/v1${path}`
    response = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...init.headers },
    })
  } catch (error) {
    // fetch only throws before an HTTP response exists (DNS, TLS, proxy, offline or blocking).
    // Keeping it distinct from Spotify's 4xx responses makes extension diagnostics actionable.
    if (isNetworkFailure(error)) throw new Error('无法连接 Spotify Web API（api.spotify.com）。请检查网络、代理或浏览器扩展的网络限制')
    throw error
  }
  if (response.status === 204) return null
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: { message?: string } } | null
    const message = payload?.error?.message
    throw new SpotifyApiError(response.status, path.split('?')[0], message || `Spotify 请求失败（${response.status}）`)
  }
  const body = await response.text()
  if (!body) return null
  try {
    return JSON.parse(body) as T
  } catch {
    // Spotify write endpoints do not have a useful response body. Some gateways return an opaque
    // success token instead of JSON; treating that as command data produced raw JSON parse errors
    // in the player even though the play/pause request had already succeeded.
    if ((init.method ?? 'GET').toUpperCase() !== 'GET') return null
    throw new Error(`Spotify 返回了无法识别的数据（${path}）`)
  }
}

function isNetworkFailure(error: unknown) {
  return error instanceof TypeError || (error instanceof Error && /failed to fetch|networkerror/i.test(error.message))
}

export const getRemotePlayback = () => spotifyFetch<SpotifyPlayback>('/me/player')
export const getAvailableDevices = () => spotifyFetch<{ devices: SpotifyDevice[] }>('/me/player/devices')

export async function canAccessPlaylist(playlistId: string) {
  try {
    await spotifyFetch<{ items: unknown[] }>(`/playlists/${encodeURIComponent(playlistId)}/items?limit=1`)
    return true
  } catch (error) {
    // Only definitive permission/not-found responses make a playlist unavailable. Network and
    // rate-limit failures are transient and must not permanently gray out valid user content.
    if (error instanceof Error && /forbidden|not available|not found/i.test(error.message)) return false
    throw error
  }
}

export async function getUserPlaylists(): Promise<MusicPlaylist[]> {
  type PlaylistItem = { id: string; uri: string; name: string; images?: Array<{ url: string }>; items?: { total: number }; tracks?: { total: number } }
  const liked = await spotifyFetch<{ total: number }>('/me/tracks?limit=1')
  const items: PlaylistItem[] = []
  let next: string | null = '/me/playlists?limit=50'
  while (next) {
    const page: { items: PlaylistItem[]; next: string | null } | null = await spotifyFetch(next)
    items.push(...(page?.items ?? []))
    next = page?.next ?? null
  }
  return [{
    id: LIKED_TRACKS_ID,
    uri: 'spotify:collection:tracks',
    name: '我收藏的歌曲',
    trackCount: liked?.total ?? 0,
    isAccessible: true,
  }, ...items.map((playlist) => ({
    id: playlist.id,
    uri: playlist.uri,
    name: playlist.name,
    artwork: playlist.images?.[0]?.url,
    trackCount: playlist.items?.total ?? playlist.tracks?.total ?? 0,
    isAccessible: true,
  }))]
}

export async function getPlaylistTracks(playlistId: string): Promise<MusicTrack[]> {
  let next: string | null = playlistId === LIKED_TRACKS_ID
    ? '/me/tracks?limit=50'
    : `/playlists/${encodeURIComponent(playlistId)}/items?limit=50`
  const tracks: MusicTrack[] = []
  while (next) {
    const page: { items: Array<{ item?: SpotifyPlaylistTrack | null; track?: SpotifyPlaylistTrack | null }>; next: string | null } | null = await spotifyFetch(next)
    for (const entry of page?.items ?? []) {
      // `item` is the current field; `track` keeps existing non-dev-mode apps compatible
      // during Spotify's endpoint migration window.
      const track = entry.item ?? entry.track
      const artist = track?.artists?.map((item) => item.name.trim()).filter(Boolean).join('、') ?? ''
      if (track?.uri && track.name?.trim() && artist) tracks.push({
        uri: track.uri,
        isrc: track.external_ids?.isrc,
        title: track.name.trim(),
        artist,
        album: track.album?.name,
        releaseDate: track.album?.release_date,
        artwork: track.album?.images?.[0]?.url,
        durationMs: track.duration_ms,
        isPlayable: !track.is_local && track.is_playable !== false && !track.restrictions,
      })
    }
    next = page?.next ?? null
  }
  return tracks
}

export async function searchTracks(query: string, limit = 10): Promise<MusicTrack[]> {
  const value = query.trim()
  if (!value) return []
  const result = await spotifyFetch<{ tracks?: { items?: SpotifyPlaylistTrack[] } }>(`/search?q=${encodeURIComponent(value)}&type=track&limit=${Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 10, 10))}`)
  return (result?.tracks?.items ?? [])
    .filter((track) => track.uri && track.name?.trim() && track.artists?.some((artist) => artist.name?.trim()) && !track.is_local && track.is_playable !== false && !track.restrictions)
    .map((track) => ({
      uri: track.uri,
      isrc: track.external_ids?.isrc,
      title: track.name.trim(),
      artist: track.artists?.map((artist) => artist.name.trim()).filter(Boolean).join('、') ?? '',
      album: track.album?.name,
      releaseDate: track.album?.release_date,
      artwork: track.album?.images?.[0]?.url,
      durationMs: track.duration_ms,
      isPlayable: true,
      catalogSource: 'spotify_search',
    }))
}

export const transferPlayback = (deviceId: string, play = false) => spotifyFetch<never>('/me/player', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_ids: [deviceId], play }),
})

export const startPlayback = (deviceId: string, uri?: string, contextUri?: string, queueUris?: string[]) => {
  // For collections without context_uri, queueUris must already start at the selected track.
  // Spotify then owns end-of-track advancement instead of relying on a service-worker timer.
  const body = queueUris?.length
    ? { uris: queueUris }
    : contextUri && uri
    ? { context_uri: contextUri, offset: { uri } }
    : uri ? (uri.startsWith('spotify:track:') ? { uris: [uri] } : { context_uri: uri }) : undefined
  return spotifyFetch<never>(`/me/player/play?device_id=${encodeURIComponent(deviceId)}`, {
    method: 'PUT', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
  })
}

export const pausePlayback = (deviceId: string) => spotifyFetch<never>(`/me/player/pause?device_id=${encodeURIComponent(deviceId)}`, { method: 'PUT' })
export const nextPlayback = (deviceId: string) => spotifyFetch<never>(`/me/player/next?device_id=${encodeURIComponent(deviceId)}`, { method: 'POST' })
export const previousPlayback = (deviceId: string) => spotifyFetch<never>(`/me/player/previous?device_id=${encodeURIComponent(deviceId)}`, { method: 'POST' })
export const seekPlayback = (deviceId: string, positionMs: number) => spotifyFetch<never>(`/me/player/seek?position_ms=${Math.round(positionMs)}&device_id=${encodeURIComponent(deviceId)}`, { method: 'PUT' })
export const setShuffle = (deviceId: string, enabled: boolean) => spotifyFetch<never>(`/me/player/shuffle?state=${enabled}&device_id=${encodeURIComponent(deviceId)}`, { method: 'PUT' })
export const setRepeat = (deviceId: string, mode: 'off' | 'context' | 'track') => spotifyFetch<never>(`/me/player/repeat?state=${mode}&device_id=${encodeURIComponent(deviceId)}`, { method: 'PUT' })
