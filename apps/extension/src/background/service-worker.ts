/**
 * 作用：作为 Extension 后台入口，恢复状态并路由 UI、Spotify、Companion 与播放 Host 消息。
 * 输入：Chrome runtime 消息、工具栏事件和 offscreen document 上报的播放事件。
 * 输出：统一 RuntimeResponse、状态持久化操作，以及向标签页广播的业务状态。
 */
import { getCompanionData, saveMusicMemory, sendCompanionMessage, type MusicRequestAction } from '../companion/companion-service'
import type { ActionDiagnostics, ActionFailureStage, ConversationMessage, MusicQuery, MusicQueryResult, MusicTrack, MusicActionExecution, MusicFeatures, RecommendationEvidence } from '@mori/domain'
import { syncListeningTransition } from '../companion/memory-client'
import type { RuntimeRequest, RuntimeResponse, TabMessage } from '../shared/messages'
import { broadcastTabMessage } from '../shared/tab-messaging'
import { extensionStorage } from '../storage/extension-storage'
import { MusicController } from '../music/playback/music-controller'
import { analyzeMusicPreference, getMusicPreferenceState } from '../music/recommendation/music-preference-service'
import { PresenceController } from './presence-controller'
import { logError, logInfo } from './logger'
import { matchesMusicTarget, normalizeMusicSearchText } from '../music/catalog/music-search-ranking.mjs'
import { eligibleTracks, resolveSearchCandidates, rankRecommendations } from '../music/recommendation/music-recommendation-ranking.mjs'
import { executeMusicQuery } from '../music/catalog/music-query-executor.mjs'

const music = new MusicController()
const presence = new PresenceController()
let lastToolbarClickAt = 0
let pendingListeningSource: 'user_selected' | 'agent_selected' | 'autoplay' | 'unknown' = 'unknown'
let chatQueue: Promise<ConversationMessage[]> = Promise.resolve([])
// Content scripts normally share chrome.storage access with extension pages. Restricting both
// stores makes OAuth tokens, conversations and memories inaccessible from the host-page context.
const storageSecured = Promise.all([
  chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
])
const restored = storageSecured.then(() => Promise.all([music.restore(), presence.restore()]))

chrome.runtime.onInstalled.addListener(() => {
  // Reloading or updating an unpacked extension invalidates the isolated worlds already injected
  // into open pages. Reinject the new bundle so content/index.tsx can remove stale Shadow DOM and
  // mount a runtime client connected to the current extension context without a manual page reload.
  void chrome.tabs.query({}).then((tabs) => Promise.allSettled(
    tabs
      .filter((tab): tab is chrome.tabs.Tab & { id: number } => tab.id !== undefined && Boolean(tab.url && /^https?:/.test(tab.url)))
      .map((tab) => chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['build/src/content/content.js'] })),
  )).then((results) => {
    const restoredTabs = results.filter((result) => result.status === 'fulfilled').length
    logInfo('extension', 'content_contexts_reinjected', { restoredTabs, attemptedTabs: results.length })
  }).catch((error) => logError('extension', 'content_reinjection_failed', error))
})

chrome.action.onClicked.addListener((tab) => {
  const now = Date.now()
  // Chrome can deliver rapid duplicate action clicks from a double-click. Without a guard the
  // first event shows Mori and the second immediately executes the global close path.
  if (now - lastToolbarClickAt < 600) return
  lastToolbarClickAt = now
  void restored
    .then(() => presence.enabled ? closeMoriEverywhere('toolbar') : presence.toggleFromToolbar(tab))
    .catch((error) => logError('user_event', 'presence_toggle_failed', error))
})

chrome.runtime.onMessage.addListener((message: RuntimeRequest & { target?: string }, sender, sendResponse: (response: RuntimeResponse) => void) => {
  // Offscreen messages share runtime.onMessage with the service worker. Ignoring addressed messages
  // prevents two contexts from racing to answer the same request.
  if (message?.target === 'offscreen') return false

  const handle = async () => {
    await restored
    logUserEvent(message)
    switch (message?.type) {
      case 'MORI_GET_STATE':
        return { state: music.state }
      case 'MORI_GET_PRESENCE_STATE':
        return { visible: presence.enabled, position: await extensionStorage.getPosition() }
      case 'MORI_SAVE_POSITION':
        await extensionStorage.setPosition(message.position)
        return { saved: true }
      case 'MORI_CONNECT_SPOTIFY':
        await music.connect()
        return { connected: true }
      case 'MORI_DISCONNECT_SPOTIFY':
        await music.disconnect()
        return { connected: false }
      case 'MORI_GET_SPOTIFY_CONNECTION':
        return { connected: Boolean(await extensionStorage.getToken()) }
      case 'MORI_TOGGLE_PLAYBACK':
        // Playback setup may create an offscreen document, initialize DRM and transfer a Spotify
        // device. A content-script message channel is too fragile for that multi-second workflow,
        // so acknowledge the user gesture immediately and publish success/error through MusicState.
        void music.toggle().catch((error) => logError('playback', 'toggle_failed', error))
        return { accepted: true }
      case 'MORI_PLAYBACK_COMMAND':
        // Native Spotify skips are fast, but Saved Tracks navigation may initialize/transfer the
        // Mori device and start an exact URI. Acknowledge the gesture immediately so controls do
        // not remain disabled while the canonical PlaybackState carries completion or failure.
        void music.command(message.command).catch((error) => logError('playback', 'command_failed', error, { command: message.command }))
        return { accepted: true }
      case 'MORI_SEEK_PLAYBACK':
        if (!Number.isFinite(message.positionMs) || message.positionMs < 0) throw new Error('无效的播放位置')
        await music.seek(message.positionMs)
        return { changed: true }
      case 'MORI_SET_PLAYBACK_MODE':
        await music.setPlaybackMode(message.mode)
        return { changed: true }
      case 'MORI_GET_PLAYLISTS':
        return { playlists: await music.getUserPlaylists() }
      case 'MORI_GET_LIBRARY_CACHE_STATUS':
        return { cached: await music.hasLibraryCache(message.playlistId) }
      case 'MORI_REFRESH_LIBRARY':
        return { playlists: await music.refreshLibrary() }
      case 'MORI_GET_PLAYLIST_TRACKS':
        return { tracks: await music.getPlaylistTracks(message.playlistId) }
      case 'MORI_PLAY_URI':
        // Device/DRM initialization can take several seconds. Acknowledge the click now and
        // publish the eventual playback state or specific error through MusicController.
        pendingListeningSource = 'user_selected'
        void music.playUri(message.track.uri, message.contextUri, message.track, message.navigationQueue).catch((error) => logError('playback', 'uri_play_failed', error, { uri: message.track.uri, title: message.track.title, artist: message.track.artist }))
        return { accepted: true }
      case 'MORI_GET_COMPANION_DATA':
        return getCompanionData()
      case 'MORI_SEND_MESSAGE': {
        const requestId = typeof message.requestId === 'string' ? message.requestId : crypto.randomUUID()
        let awaitingClientActionResult = false
        // Brain 先判断三类场景；只有返回 music_request 时才在 Action 层访问曲库/Spotify。
        // 普通聊天不再由 Extension 猜测意图，也不会预加载数百首候选。
        logInfo('conversation', 'chat_request_received', { requestId, text: message.text })
        const execute = async () => sendCompanionMessage(message.text, music.state, async (request) => {
          let selectedTrack: MusicTrack | null = null
          let recommendationEvidence: RecommendationEvidence | null = null
          let diagnostics: ActionDiagnostics | undefined
          let failedStage: ActionFailureStage = 'AUTHORIZATION'
          let observedBefore: Awaited<ReturnType<MusicController['observePlayback']>> = null
          const identity = { actionId: request.actionId, agentRunId: request.agentRunId ?? null }
          const expired = () => Date.now() >= (request.executeBefore ?? 0)
          try {
            if (expired()) return { outcome: 'TIMEOUT', selectedTrack, observedPlayback: null, errorCode: 'ACTION_EXPIRED' } satisfies MusicActionExecution
            if (request.type === 'playback_control') {
              logInfo('conversation', 'agent_playback_control_started', { ...identity, command: request.command })
              failedStage = 'PLAYBACK_CONFIRMATION'
              observedBefore = await music.observePlayback()
              if (!observedBefore?.track) throw new Error('没有确认可控制的播放状态')
              if (expired()) return { outcome: 'TIMEOUT', selectedTrack, observedPlayback: observedBefore, observedBefore, errorCode: 'ACTION_EXPIRED' } satisfies MusicActionExecution
              const previousUri = observedBefore.track.uri
              failedStage = 'PLAYBACK_REQUEST'
              if (request.command === 'PAUSE' || request.command === 'RESUME') {
                const expected = request.command === 'RESUME'
                if (observedBefore.isPlaying !== expected) await music.toggle()
                await music.confirmPlaying(expected)
              } else {
                await music.command(request.command === 'NEXT' ? 'next' : 'previous')
                await music.confirmTrackChanged(previousUri)
              }
              failedStage = 'PLAYBACK_CONFIRMATION'
              const observedPlayback = await music.observePlayback()
              const valid = observedPlayback?.track && (request.command === 'PAUSE' ? !observedPlayback.isPlaying : request.command === 'RESUME' ? observedPlayback.isPlaying : observedPlayback.track.uri !== previousUri)
              const outcome = valid ? 'SUCCESS' : 'TIMEOUT'
              logInfo('conversation', 'agent_playback_control_completed', { ...identity, command: request.command, outcome, observedPlayback })
              return { outcome, selectedTrack, observedPlayback, observedBefore, ...(valid ? {} : { errorCode: 'PLAYBACK_NOT_CONFIRMED', failedStage, diagnostics: { retryable: true } }) } satisfies MusicActionExecution
            }
            logInfo('conversation', 'agent_music_action_started', { ...identity, intent: request.intent, query: request.query, excludeCount: request.excludeUris.length })
            failedStage = 'TRACK_SELECTION'
            const retrievalStartedAt = Date.now()
            const { candidates: available, evidence, diagnostics: selectionDiagnostics, queryResult } = await findMusicCandidates(request)
            diagnostics = { ...selectionDiagnostics, retrievalLatencyMs: Date.now() - retrievalStartedAt }
            recommendationEvidence = evidence
            logInfo('conversation', 'agent_music_query_result', { ...identity, musicQuery: request.musicQuery ?? null, queryResult, diagnostics })
            const track = available[0] ?? null
            if (!track || queryResult.satisfaction !== 'SATISFIED') return { outcome: 'NO_MATCH', selectedTrack: null, observedPlayback: await music.observePlayback(), failedStage: 'TRACK_SELECTION', diagnostics, queryResult } satisfies MusicActionExecution
            if (expired()) return { outcome: 'TIMEOUT', selectedTrack: null, observedPlayback: await music.observePlayback(), errorCode: 'ACTION_EXPIRED' } satisfies MusicActionExecution
            selectedTrack = track
            logInfo('conversation', 'agent_music_candidate_selected', { ...identity, candidateCount: available.length, recommendationEvidence, uri: track.uri, title: track.title, artist: track.artist })
            pendingListeningSource = 'agent_selected'
            // 继续复用可信候选导航队列，首项始终为实际选中的 URI。
            const navigationQueue = [track, ...available.filter((item) => item.uri !== track.uri)].slice(0, 50)
            failedStage = 'PLAYBACK_REQUEST'
            await music.playUri(track.uri, undefined, track, navigationQueue)
            failedStage = 'PLAYBACK_CONFIRMATION'
            const observedPlayback = await music.confirmPlaybackObservation(track.uri)
            const valid = Boolean(observedPlayback?.track?.uri === track.uri && observedPlayback?.isPlaying)
            if (valid) logInfo('conversation', 'agent_track_played', { ...identity, status: 'PLAYING', uri: observedPlayback?.track?.uri, title: observedPlayback?.track?.title, artist: observedPlayback?.track?.artist })
            return { outcome: valid ? 'SUCCESS' : 'TIMEOUT', selectedTrack, observedPlayback, recommendationEvidence, diagnostics, queryResult, ...(valid ? {} : { errorCode: 'PLAYBACK_NOT_CONFIRMED', failedStage, diagnostics: { ...diagnostics, retryable: true } }) } satisfies MusicActionExecution
          } catch (error) {
            const classified = actionFailure(error, failedStage, diagnostics)
            logError('conversation', 'agent_action_failed', error, { ...identity, ...classified })
            // 失败后的状态观察只是补充证据，不能覆盖原始失败分类；播放器不可读时保留 unknown。
            const observedPlayback = await music.observePlayback().catch(() => null)
            return { outcome: 'EXECUTION_FAILED', selectedTrack, recommendationEvidence, observedPlayback, observedBefore, ...classified } satisfies MusicActionExecution
          }
        }, broadcastCompanionData, requestId, (event) => {
          if (event.phase === 'tool_start' && ['search_music', 'recommend_music', 'playback_control'].includes(event.toolName ?? '')) awaitingClientActionResult = true
          // Defense in depth for Graph/Legacy and mixed-version APIs: side-effect plans stay in
          // diagnostics and the HTTP contract. Only the confirmed client result enters chat.
          if (event.phase === 'delta' && awaitingClientActionResult) return
          void broadcastTabMessage({ type: 'MORI_CHAT_STREAM', requestId, ...event })
        })
        chatQueue = chatQueue.catch(() => undefined).then(execute)
        const messages = await chatQueue
        const exchange = messages.slice(-2)
        logInfo('conversation', 'message_exchange', {
          requestId,
          userText: exchange.find((item) => item.role === 'user')?.text ?? message.text,
          moriText: exchange.find((item) => item.role === 'mori')?.text ?? '',
          trackUri: music.state.track?.uri ?? null,
        })
        await broadcastCompanionData()
        await broadcastTabMessage({ type: 'MORI_CHAT_STREAM', requestId, phase: 'complete' })
        return { messages }
      }
      case 'MORI_SAVE_MEMORY': {
        const memories = await saveMusicMemory(music.state, message.moment)
        const memory = memories[0]
        logInfo('memory', 'moment_saved', {
          id: memory?.id,
          createdAt: memory?.createdAt,
          note: memory?.note,
          mood: memory?.mood,
          track: memory?.track ? { uri: memory.track.uri, title: memory.track.title, artist: memory.track.artist } : null,
        })
        await broadcastCompanionData()
        return { memories }
      }
      case 'MORI_GET_MUSIC_PREFERENCE':
        return getMusicPreferenceState()
      case 'MORI_ANALYZE_MUSIC_PREFERENCE':
        // Sampling and metadata analysis can outlive a content-script message channel. Start the
        // singleton task here and let the UI read progress through short status requests.
        void analyzeMusicPreference(music).catch(() => undefined)
        return { accepted: true }
      case 'PLAYBACK_EVENT':
        // Playback events are privileged state updates. Accept them only from Mori's own
        // offscreen document, never from a content script that shares runtime messaging.
        if (sender.url !== chrome.runtime.getURL('src/offscreen/offscreen.html')) throw new Error('拒绝非播放服务发送的状态事件')
        {
          const previous = music.state
          await music.handleHostEvent(message.event)
          const source = pendingListeningSource
          if (previous.track?.uri !== music.state.track?.uri && music.state.track) pendingListeningSource = 'unknown'
          // 听歌事实同步是可选后台能力。memory-client 自行吸收数据库未配置和 API 离线，
          // 不能让一次正常播放在 Chrome 扩展错误页生成多条重复错误。
          void syncListeningTransition(previous, music.state, source)
        }
        return { accepted: true }
      default:
        return null
    }
  }

  void handle()
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => {
      logError('runtime', 'request_failed', error, { type: message?.type ?? 'unknown' })
      if (message?.type === 'MORI_SEND_MESSAGE' && message.requestId) {
        void broadcastTabMessage({ type: 'MORI_CHAT_STREAM', requestId: message.requestId, phase: 'complete' })
      }
      sendResponse({ ok: false, error: error instanceof Error ? error.message : 'Mori 后台操作失败' })
    })
  return true
})

async function broadcastCompanionData() {
  const data = await getCompanionData()
  const message: TabMessage = { type: 'MORI_COMPANION_DATA', ...data }
  await broadcastTabMessage(message)
}

async function closeMoriEverywhere(source: 'toolbar') {
  // Visibility must still close globally when Spotify is temporarily unavailable. A playback
  // failure is logged, while the persisted Presence state and cross-tab broadcast always run.
  try { await music.pauseForShutdown() }
  catch (error) { logError('playback', 'close_pause_failed', error, { source }) }
  await presence.closeEverywhere()
  logInfo('user_event', 'mori_closed', { source, playbackStopped: !music.state.isPlaying })
}

async function findMusicCandidates(request: MusicRequestAction) {
  // Source scope is part of the task contract. Do not silently widen a named playlist to the
  // whole library: that would return a plausible song while violating the user's actual task.
  let library: MusicTrack[]
  try { library = await taskLibrary(request) }
  catch (error) {
    if (error instanceof MusicActionStageError) throw error
    throw new MusicActionStageError('LIBRARY_ACCESS', 'LIBRARY_ACCESS_FAILED', true, error)
  }
  let catalogSearched = false
  const search = async (query: string) => {
    catalogSearched = true
    try { return await music.searchTracks(query, 50) }
    catch (error) { throw new MusicActionStageError('CATALOG_SEARCH', 'CATALOG_SEARCH_FAILED', true, error) }
  }
  if (request.intent === 'SEARCH') {
    const localOnly = ['PLAYLIST', 'USER_LIBRARY'].includes(request.musicQuery?.scope.type ?? request.task?.source.type ?? '')
    const candidates = await resolveSearchCandidates({ library, search: localOnly ? async () => [] : search, query: request.query, target: request.musicQuery?.entity ?? request.target, excluded: request.musicQuery?.exclusions.uris ?? request.excludeUris })
    const executed = executeCatalogQuery(candidates, request, catalogSearched)
    const selectedCandidates = executed.tracks
    const selected = selectedCandidates[0]
    const source = selected?.catalogSource
    const evidence: RecommendationEvidence | null = selected && (source === 'user_library' || source === 'spotify_search') ? {
      method: source === 'user_library' ? 'LIBRARY_RANKING' : 'CATALOG_RANKING', source,
      candidateCount: selectedCandidates.length, reasons: [source === 'user_library' ? '从用户曲库检索' : '从 Spotify 目录检索', '按结构化查询过滤、排序并完成约束验收'],
      missingFeatures: [], matchedFeatures: [],
    } : null
    return { candidates: selectedCandidates, evidence, queryResult: executed.result, diagnostics: { candidateCount: candidates.length, matchedCount: selectedCandidates.length, retryable: false } }
  }
  const target = request.musicQuery?.entity ?? request.conditions?.target
  const excludedUris = request.musicQuery?.exclusions.uris ?? request.excludeUris
  let candidates = eligibleTracks(library, excludedUris).filter((track) => matchesMusicTarget(track, target)).map((track): MusicTrack => ({ ...track, catalogSource: 'user_library' }))
  // Only a concrete catalog entity can trigger Spotify Search. Open mood requests are ranking goals.
  if (!candidates.length && target && !['PLAYLIST','USER_LIBRARY'].includes(request.musicQuery?.scope.type ?? request.task?.source.type ?? '')) candidates = await resolveSearchCandidates({ library: [], search, query: '', target, excluded: excludedUris })
  if (!candidates.length) {
    const executed = executeCatalogQuery([], request, catalogSearched)
    return { candidates: [], evidence: null, queryResult: executed.result, diagnostics: { candidateCount: library.length, matchedCount: 0, retryable: false } }
  }
  const profile = await extensionStorage.getMusicPreference()
  const featuresByIsrc: Record<string, MusicFeatures> = {}
  const isrcs = [...new Set(candidates.map((track) => track.isrc?.replaceAll('-', '').toUpperCase()).filter((value): value is string => typeof value === 'string' && /^[A-Z0-9]{12}$/.test(value)))]
  try {
    const base = (await extensionStorage.getApiBaseUrl()).replace(/\/$/, '')
    // Only use cached measurements; do not trigger a long third-party analysis on the chat path.
    for (let offset = 0; offset < isrcs.length && Date.now() < (request.executeBefore ?? 0); offset += 1000) {
      const response = await fetch(`${base}/music-features`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isrcs: isrcs.slice(offset, offset + 1000) }), signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw new Error('Cached music features unavailable')
      Object.assign(featuresByIsrc, (await response.json()).features)
    }
  } catch (error) { logError('conversation', 'music_feature_cache_unavailable', error) }
  const ranked = rankRecommendations({ candidates, library, featuresByIsrc, profile, conditions: request.conditions, excluded: request.excludeUris, preferred: request.preferredUris })
  const executed = executeCatalogQuery(ranked.slice(0, 50).map((entry) => entry.track), request, catalogSearched)
  const selected = executed.tracks
  const selectedEvidence = selected[0] ? ranked.find((entry) => entry.track.uri === selected[0].uri)?.evidence : null
  return { candidates: selected, evidence: selectedEvidence ?? null, queryResult: executed.result, diagnostics: { candidateCount: candidates.length, matchedCount: selected.length, retryable: false } }
}

async function taskLibrary(request: MusicRequestAction) {
  const scope = request.musicQuery?.scope
  if (scope?.type !== 'PLAYLIST' && request.task?.source.type !== 'PLAYLIST') return music.getSearchableLibraryTracks()
  const playlists = await music.getUserPlaylists()
  const requested = scope?.type === 'PLAYLIST' ? scope : request.task!.source
  const playlist = requested.playlistId
    ? playlists.find((item) => item.id === requested.playlistId)
    : playlists.find((item) => normalizeMusicSearchText(item.name) === normalizeMusicSearchText(requested.playlistName ?? ''))
  if (!playlist || playlist.isAccessible === false) throw new MusicActionStageError('LIBRARY_ACCESS', 'PLAYLIST_NOT_ACCESSIBLE', false, new Error('指定歌单不可访问'))
  return music.getPlaylistTracks(playlist.id)
}

function executeCatalogQuery(candidates: MusicTrack[], request: MusicRequestAction, catalogSearched: boolean): { tracks: MusicTrack[]; result: MusicQueryResult } {
  const query: MusicQuery = request.musicQuery ?? legacyQuery(request)
  // Coverage records attempted retrieval, not whether a provider happened to return a row.
  // Otherwise an empty Spotify response would be misreported as “Spotify was never searched”.
  const sources = catalogSearched ? ['USER_LIBRARY', 'SPOTIFY_CATALOG'] : ['USER_LIBRARY']
  const completeness = query.scope.type === 'PLAYLIST' || query.scope.type === 'USER_LIBRARY' ? 'COMPLETE' : sources.includes('SPOTIFY_CATALOG') ? 'PARTIAL' : 'UNKNOWN'
  return executeMusicQuery({ candidates, query, sourcesSearched: sources, completeness }) as { tracks: MusicTrack[]; result: MusicQueryResult }
}

function legacyQuery(request: MusicRequestAction): MusicQuery {
  const latest = request.task?.selection.strategy === 'LATEST_RELEASE'
  return {
    entity: request.target ?? request.conditions?.target ?? null,
    scope: request.task?.source.type === 'PLAYLIST' ? { type: 'PLAYLIST', playlistId: request.task.source.playlistId, playlistName: request.task.source.playlistName } : { type: 'ALL_ACCESSIBLE', playlistId: null, playlistName: null },
    filters: [], preferences: request.conditions?.features ?? null,
    sort: [{ field: latest ? 'RELEASE_DATE' : request.conditions?.features ? 'PREFERENCE_SCORE' : 'RELEVANCE', direction: 'DESC' }],
    exclusions: { uris: request.excludeUris }, limit: request.task?.selection.limit ?? 1,
  }
}

class MusicActionStageError extends Error {
  constructor(public failedStage: ActionFailureStage, public errorCode: string, public retryable: boolean, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

function actionFailure(error: unknown, fallbackStage: ActionFailureStage, diagnostics?: ActionDiagnostics) {
  if (error instanceof MusicActionStageError) return { failedStage: error.failedStage, errorCode: error.errorCode, diagnostics: { ...diagnostics, retryable: error.retryable } }
  const errorCode = fallbackStage === 'PLAYBACK_REQUEST' ? 'PLAYBACK_REQUEST_FAILED'
    : fallbackStage === 'PLAYBACK_CONFIRMATION' ? 'PLAYBACK_OBSERVATION_FAILED'
      : fallbackStage === 'TRACK_SELECTION' ? 'TRACK_SELECTION_FAILED' : 'CLIENT_EXECUTION_FAILED'
  return { failedStage: fallbackStage, errorCode, diagnostics: { ...diagnostics, retryable: fallbackStage !== 'TRACK_SELECTION' } }
}

function logUserEvent(message: RuntimeRequest & { target?: string }) {
  switch (message?.type) {
    case 'MORI_SAVE_POSITION':
      logInfo('user_event', 'presence_moved', { position: message.position })
      break
    case 'MORI_CONNECT_SPOTIFY':
    case 'MORI_DISCONNECT_SPOTIFY':
    case 'MORI_TOGGLE_PLAYBACK':
    case 'MORI_REFRESH_LIBRARY':
    case 'MORI_SAVE_MEMORY':
    case 'MORI_ANALYZE_MUSIC_PREFERENCE':
      logInfo('user_event', message.type.toLowerCase())
      break
    case 'MORI_PLAYBACK_COMMAND':
      logInfo('user_event', 'playback_command', { command: message.command })
      break
    case 'MORI_SEEK_PLAYBACK':
      logInfo('user_event', 'playback_seeked', { positionMs: Math.round(message.positionMs) })
      break
    case 'MORI_SET_PLAYBACK_MODE':
      logInfo('user_event', 'playback_mode_changed', { mode: message.mode })
      break
    case 'MORI_PLAY_URI':
      logInfo('user_event', 'track_selected', { uri: message.track.uri, title: message.track.title, artist: message.track.artist, contextUri: message.contextUri ?? null })
      break
    case 'MORI_SEND_MESSAGE':
      logInfo('user_event', 'chat_submitted', { requestId: message.requestId ?? null, text: message.text })
      break
  }
}
