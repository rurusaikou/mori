/**
 * 作用：管理 Extension 内唯一的播放状态，协调 MusicProvider、状态持久化与跨标签广播。
 * 输入：来自 Service Worker 的播放命令、播放模式、Spotify Host 播放事件。
 * 输出：更新后的 PlaybackState、Provider 调用结果，以及发送给各标签页的播放状态消息。
 */
import { SpotifyMusicProvider } from '../../providers/spotify/spotify-provider'
import { INITIAL_PLAYBACK_STATE, type MusicProvider, type MusicTrack, type PlaybackMode, type PlaybackState } from '@mori/domain'
import type { PlaybackHostEvent, TabMessage } from '../../shared/messages'
import { broadcastTabMessage } from '../../shared/tab-messaging'
import { extensionStorage } from '../../storage/extension-storage'
import { logInfo } from '../../background/logger'

export class MusicController {
  readonly provider: MusicProvider = new SpotifyMusicProvider()
  // The controller owns the canonical snapshot. Returning or broadcasting clones prevents UI
  // consumers from mutating state without persistence and cross-tab synchronization.
  #state: PlaybackState = { ...INITIAL_PLAYBACK_STATE }
  #loggedTrackUri: string | null = null
  #pendingTrackUri: string | null = null
  // Local operation generation prevents delayed reads/timers from an earlier request
  // overwriting a newer request (including two successive requests for the same URI).
  #playRequestVersion = 0
  #playRequestStartedAt = 0
  #lastHostObservation: { track: MusicTrack | null; isPlaying: boolean; availability: PlaybackState['availability']; observedAt: number } | null = null
  #navigationQueue: MusicTrack[] = []
  #navigationTask: Promise<void> = Promise.resolve()

  get state() { return structuredClone(this.#state) }

  async restore() {
    const [saved, token, navigationQueue] = await Promise.all([extensionStorage.getPlayback(), extensionStorage.getToken(), extensionStorage.getNavigationQueue()])
    // Session snapshots may outlive a manual token removal or an extension update. Authentication
    // state wins so the UI never advertises a controllable player without credentials.
    if (token) {
      const restored = { ...INITIAL_PLAYBACK_STATE, ...(saved ?? {}) }
      // needs-auth is an observation from an earlier provider attempt, not a durable account
      // property. A persisted refresh token means the next provider call can refresh/revalidate
      // credentials, so restoring the stale blocker would make Agent control fail before the same
      // command that works from the player UI is even attempted.
      this.#state = { ...restored, availability: restored.availability === 'needs-auth' ? 'ready' : restored.availability }
    } else this.#state = { ...INITIAL_PLAYBACK_STATE }
    // Session storage survives service-worker suspension but not a browser session. Restore the
    // Saved Tracks navigation context without turning it into a durable user preference.
    this.#navigationQueue = token ? navigationQueue : []
    if (!token && navigationQueue.length) await extensionStorage.removeNavigationQueue()
    if (this.#state.error) this.#state.error = readablePlaybackError(new Error(this.#state.error))
  }

  async connect() {
    await this.provider.connect()
    await this.update({ availability: 'ready', error: null })
    logInfo('spotify', 'authorization_connected')
  }

  async disconnect() {
    await this.provider.disconnect()
    this.#navigationQueue = []
    await extensionStorage.removeNavigationQueue()
    await this.replace({ ...INITIAL_PLAYBACK_STATE, availability: 'needs-auth' }, true)
    logInfo('spotify', 'authorization_disconnected')
  }

  async toggle() {
    await this.runProviderCommand(() => this.provider.toggle(this.#state), { refreshDelayMs: 800 })
  }

  async pauseForShutdown() {
    // Closing Mori means ending its active experience, not merely hiding the UI. Reuse the
    // canonical playback snapshot so an already-paused account is left untouched.
    if (!this.#state.isPlaying) return
    await this.runProviderCommand(() => this.provider.toggle(this.#state), {
      refreshDelayMs: 800,
      onSuccess: () => this.update({ isPlaying: false }),
    })
  }

  async command(command: 'next' | 'previous') {
    // Runtime acknowledges immediately so the UI stays responsive. Serialize the actual writes in
    // the controller so rapid clicks advance multiple positions instead of racing to one target.
    const task = this.#navigationTask.then(() => this.executeNavigationCommand(command))
    this.#navigationTask = task.catch(() => undefined)
    return task
  }

  private async executeNavigationCommand(command: 'next' | 'previous') {
    const currentIndex = this.#navigationQueue.findIndex((track) => track.uri === this.#state.track?.uri)
    if (currentIndex >= 0) {
      const offset = command === 'next' ? 1 : -1
      const rawTarget = currentIndex + offset
      const wraps = this.#state.repeatMode === 'context'
      const shuffledTarget = this.#state.shuffle && this.#navigationQueue.length > 1
        ? (currentIndex + 1 + Math.floor(Math.random() * (this.#navigationQueue.length - 1))) % this.#navigationQueue.length
        : null
      const targetIndex = shuffledTarget ?? (wraps ? (rawTarget + this.#navigationQueue.length) % this.#navigationQueue.length : rawTarget)
      const target = this.#navigationQueue[targetIndex]
      if (target) {
        await this.playUri(target.uri, undefined, target, this.#navigationQueue)
        return
      }
    }
    await this.runProviderCommand(() => this.provider[command](), { refreshDelayMs: 800 })
  }

  async seek(positionMs: number) {
    const duration = this.#state.durationMs || this.#state.track?.durationMs || 0
    const target = Math.round(Math.max(0, Math.min(positionMs, duration)))
    // Update every tab immediately after Spotify accepts the seek. The delayed provider refresh
    // then corrects small transport/network drift without making the slider jump while dragging.
    await this.runProviderCommand(() => this.provider.seek(target), {
      refreshDelayMs: 500,
      onSuccess: () => this.update({ progressMs: target }),
    })
  }

  async setPlaybackMode(mode: PlaybackMode) {
    await this.runProviderCommand(
      () => this.provider.setPlaybackMode(mode),
      {
        // Both Spotify mode writes have completed when the provider resolves. An immediate remote
        // refresh can still return the previous shuffle/repeat snapshot and visually undo success.
        // Keep the accepted state authoritative until the next normal playback snapshot.
        onSuccess: () => this.update({
          shuffle: mode === 'shuffle',
          repeatMode: mode === 'context' ? 'context' : mode === 'track' ? 'track' : 'off',
        }),
      },
    )
  }

  getUserPlaylists() { return this.provider.getUserPlaylists() }

  getPlaylistTracks(playlistId: string) { return this.provider.getPlaylistTracks(playlistId) }

  hasLibraryCache(playlistId?: string) { return this.provider.hasLibraryCache(playlistId) }

  refreshLibrary() { return this.provider.refreshLibrary() }

  getSearchableLibraryTracks(complete = false) { return this.provider.getSearchableLibraryTracks(complete) }

  getPreferenceTracks() { return this.provider.getPreferenceTracks() }

  searchTracks(query: string, limit = 10) { return this.provider.searchTracks(query, limit) }

  async playUri(uri: string, contextUri?: string, targetTrack?: MusicTrack, navigationQueue?: MusicTrack[]) {
    const requestVersion = ++this.#playRequestVersion
    this.#playRequestStartedAt = Date.now()
    const previous = this.state
    const previousNavigationQueue = this.#navigationQueue
    // Saved Tracks has no Spotify context URI. Keep its navigation list in the controller while
    // still submitting one exact URI to Spotify, preserving both selection accuracy and controls.
    this.#navigationQueue = navigationQueue?.length ? navigationQueue : []
    await extensionStorage.setNavigationQueue(this.#navigationQueue)
    if (requestVersion !== this.#playRequestVersion) return
    this.#lastHostObservation = null
    this.#pendingTrackUri = uri
    // Reflect the user's target immediately. Spotify may emit a paused snapshot of the previous
    // song while transferring devices; handleHostEvent ignores that stale snapshot below.
    if (targetTrack) await this.update({ track: targetTrack, progressMs: 0, durationMs: targetTrack.durationMs, isPlaying: false, error: null })
    if (requestVersion !== this.#playRequestVersion) return
    try {
      // Saved Tracks 没有 Spotify context。把从选中歌曲开始的剩余队列交给 Spotify，
      // 让歌曲自然结束后由原生播放器续播；不能传原始完整数组，否则 Spotify 会从
      // 第一项开始，重新引入“点了 A 却播放 B”的问题。
      const selectedIndex = this.#navigationQueue.findIndex((track) => track.uri === uri)
      const nativeQueueUris = !contextUri && selectedIndex >= 0
        ? this.#navigationQueue.slice(selectedIndex, selectedIndex + 50).map((track) => track.uri)
        : undefined
      await this.provider.playUri(uri, contextUri, nativeQueueUris)
      // Web API 2xx 只代表 Spotify 接受命令，不代表目标设备已经开始播放。保持 pending，
      // 等 SDK 事件或 provider 轮询确认后才把 isPlaying 设为 true。
      if (requestVersion === this.#playRequestVersion && this.#pendingTrackUri === uri) await this.update({ ...(targetTrack ? { track: targetTrack, durationMs: targetTrack.durationMs } : {}), progressMs: 0, isPlaying: false, availability: 'ready', error: null })
      setTimeout(() => { if (requestVersion === this.#playRequestVersion) void this.refreshFromProvider() }, 500)
      setTimeout(() => {
        if (requestVersion !== this.#playRequestVersion || this.#pendingTrackUri !== uri) return
        this.#pendingTrackUri = null
        void this.refreshFromProvider()
      }, 5_000)
    } catch (error) {
      // A superseded request may fail after a newer request succeeded; do not undo it.
      if (requestVersion !== this.#playRequestVersion) throw error
      this.#pendingTrackUri = null
      this.#navigationQueue = previousNavigationQueue
      await extensionStorage.setNavigationQueue(previousNavigationQueue)
      const message = readablePlaybackError(error)
      await this.replace({ ...previous, availability: playbackAvailabilityFor(message), error: message }, true)
      throw error
    }
  }

  /** Action result observation; unknown on provider failure. Do not fabricate a snapshot from a plan. */
  async observePlayback() {
    try {
      const state = await this.provider.getPlaybackState()
      this.#pendingTrackUri = null
      await this.replace(state)
      return { track: state.track, isPlaying: state.isPlaying, availability: state.availability, observedAt: Date.now() }
    } catch { return null }
  }

  /** Return the actual confirming observation, not a second potentially stale provider read. */
  async confirmPlaybackObservation(uri: string, timeoutMs = 6_000) {
    const requestVersion = this.#playRequestVersion
    const startedAt = this.#playRequestStartedAt
    const deadline = Date.now() + timeoutMs
    let last: Awaited<ReturnType<MusicController['observePlayback']>> = null
    const hostMatch = () => {
      // Capture one observation snapshot: host callbacks may replace the field while an async
      // confirmation loop is running, and every predicate must describe the same observation.
      const observation = this.#lastHostObservation
      return requestVersion === this.#playRequestVersion
        && observation != null
        && observation.observedAt >= startedAt
        && observation.track?.uri === uri
        && observation.isPlaying
        ? observation : null
    }
    do {
      if (requestVersion !== this.#playRequestVersion) return null
      const host = hostMatch()
      if (host) return host
      try {
        const state = await this.provider.getPlaybackState()
        const observed = { track: state.track, isPlaying: state.isPlaying, availability: state.availability, observedAt: Date.now() }
        if (requestVersion !== this.#playRequestVersion) return null
        const duringRead = hostMatch()
        if (duringRead) return duringRead
        last = observed
        if (state.track?.uri === uri && state.isPlaying) {
          this.#pendingTrackUri = null
          await this.replace(state)
          return observed
        }
      } catch { /* SDK can still confirm while Web API is temporarily unavailable. */ }
      if (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 400))
    } while (Date.now() < deadline)
    return requestVersion === this.#playRequestVersion ? hostMatch() ?? last : null
  }

  async confirmPlaying(expected: boolean, timeoutMs = 6_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.#state.isPlaying === expected) return true
      try {
        const state = await this.provider.getPlaybackState()
        if (state.isPlaying === expected) { await this.replace(state); return true }
      } catch { /* SDK 事件仍可能完成确认。 */ }
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    return this.#state.isPlaying === expected
  }

  async confirmTrackChanged(previousUri: string | null, timeoutMs = 6_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (!this.#pendingTrackUri && this.#state.track?.uri && this.#state.track.uri !== previousUri) return true
      try {
        const state = await this.provider.getPlaybackState()
        if (state.track?.uri && state.track.uri !== previousUri) { await this.replace(state); return true }
      } catch { /* SDK 事件仍可能完成确认。 */ }
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    return Boolean(!this.#pendingTrackUri && this.#state.track?.uri && this.#state.track.uri !== previousUri)
  }

  async handleHostEvent(event: PlaybackHostEvent) {
    if (event.type === 'ready') {
      logInfo('spotify', 'playback_host_ready')
      return this.update({ availability: 'ready', error: null })
    }
    if (event.type === 'not_ready') return this.update({ availability: 'provider-unavailable', error: 'Mori Spotify 设备暂时离线' })
    if (event.type === 'error') {
      const availability = event.kind === 'account_error' ? 'needs-premium' : event.kind === 'autoplay_failed' ? 'autoplay-blocked' : 'provider-unavailable'
      return this.update({ availability, error: event.message })
    }
    if (this.#pendingTrackUri && event.track?.uri !== this.#pendingTrackUri) return
    const track = event.track ? {
      uri: event.track.uri,
      title: event.track.name,
      artist: event.track.artists?.map((artist) => artist.name).join('、') || '',
      artwork: event.track.album?.images?.[0]?.url,
      durationMs: event.duration,
    } : null
    this.#lastHostObservation = { track, isPlaying: !event.paused, availability: 'ready', observedAt: Date.now() }
    if (track?.uri === this.#pendingTrackUri) this.#pendingTrackUri = null
    return this.update({ availability: 'ready', isPlaying: !event.paused, track, progressMs: event.position, durationMs: event.duration, error: null })
  }

  private async replace(state: PlaybackState, preserveProvidedHistory = false) {
    this.#state = preserveProvidedHistory ? state : this.withPreviousTrack(state)
    this.logCurrentTrack()
    await this.persistAndBroadcast()
  }

  private async update(patch: Partial<PlaybackState>) {
    this.#state = this.withPreviousTrack({ ...this.#state, ...patch })
    this.logCurrentTrack()
    await this.persistAndBroadcast()
  }

  private withPreviousTrack(next: PlaybackState) {
    const current = this.#state.track
    const changed = Boolean(current?.uri && next.track?.uri && current.uri !== next.track.uri)
    return { ...next, previousTrack: changed ? current : this.#state.previousTrack ?? null }
  }

  private logCurrentTrack() {
    const track = this.#state.track
    // Spotify SDK emits a paused snapshot while a newly initialized device restores its previous
    // context. It is not a second play action, so only log a track after Spotify confirms playback.
    if (!this.#state.isPlaying) { this.#loggedTrackUri = null; return }
    if (!track?.uri || track.uri === this.#loggedTrackUri) return
    this.#loggedTrackUri = track.uri
    logInfo('playback', 'track_changed', { uri: track.uri, title: track.title, artist: track.artist, durationMs: track.durationMs, isPlaying: this.#state.isPlaying })
  }

  private async runProviderCommand(
    command: () => Promise<void>,
    options: { refreshDelayMs?: number; onSuccess?: () => Promise<void> } = {},
  ) {
    // Every provider write must clear stale errors and map failures through the same availability
    // boundary; otherwise identical Spotify failures produce different UI states by command.
    await this.update({ error: null })
    try {
      await command()
      await options.onSuccess?.()
      // Spotify Web API can lag behind accepted commands. Delayed refresh also covers fallback
      // devices, which do not emit Mori SDK events. Service workers use the global timer.
      if (options.refreshDelayMs !== undefined) {
        setTimeout(() => void this.refreshFromProvider(), options.refreshDelayMs)
      }
    } catch (error) {
      const message = readablePlaybackError(error)
      await this.update({ availability: playbackAvailabilityFor(message), error: message })
      throw error
    }
  }

  private async persistAndBroadcast() {
    await extensionStorage.setPlayback(this.#state)
    const message: TabMessage = { type: 'MORI_PLAYBACK_STATE', state: this.state }
    await broadcastTabMessage(message)
  }

  private async refreshFromProvider() {
    const requestVersion = this.#playRequestVersion
    try {
      const hostBeforeRead = this.#lastHostObservation
      const state = await this.provider.getPlaybackState()
      // Do not overwrite a more recent SDK event with an in-flight Web API response.
      if (requestVersion !== this.#playRequestVersion || this.#lastHostObservation !== hostBeforeRead) return
      if (this.#pendingTrackUri && state.track?.uri !== this.#pendingTrackUri) return
      if (state.track?.uri === this.#pendingTrackUri) this.#pendingTrackUri = null
      await this.replace(state)
    } catch {
      // The command result remains authoritative; a delayed Web API refresh is best-effort only.
    }
  }
}

function readablePlaybackError(error: unknown) {
  const message = error instanceof Error ? error.message : 'Spotify 播放失败'
  if (message.includes('message channel closed') || message.includes('asynchronous response')) {
    return 'Mori 播放服务刚刚重新加载，请再点击一次。'
  }
  if (message.includes('Receiving end does not exist')) {
    return 'Mori 播放服务正在恢复，请稍后再试。'
  }
  return message
}

function playbackAvailabilityFor(message: string): PlaybackState['availability'] {
  if (message.includes('Premium')) return 'needs-premium'
  if (message.includes('设备') || message.includes('device')) return 'needs-device'
  if (message.includes('登录') || message.includes('授权')) return 'needs-auth'
  return 'provider-unavailable'
}
