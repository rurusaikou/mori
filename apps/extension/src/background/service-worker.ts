/**
 * 作用：作为 Extension 后台入口，恢复状态并路由 UI、Spotify、Companion 与播放 Host 消息。
 * 输入：Chrome runtime 消息、工具栏事件和 offscreen document 上报的播放事件。
 * 输出：统一 RuntimeResponse、状态持久化操作，以及向标签页广播的业务状态。
 */
import { getCompanionData, saveMusicMemory, sendCompanionMessage } from '../companion/companion-service'
import type { ConversationMessage } from '@mori/domain'
import { confirmPendingMemory, deletePendingMemory, listPendingMemories, rejectPendingMemory, syncListeningTransition, updatePendingMemory } from '../companion/memory-client'
import type { RuntimeRequest, RuntimeResponse, TabMessage } from '../shared/messages'
import { broadcastTabMessage } from '../shared/tab-messaging'
import { extensionStorage } from '../storage/extension-storage'
import { MusicController } from '../music/playback/music-controller'
import { analyzeMusicPreference, getMusicPreferenceState } from '../music/recommendation/music-preference-service'
import { PresenceController } from './presence-controller'
import { logError, logInfo } from './logger'
import { createMusicCandidateService, actionFailure } from '../music/catalog/music-candidate-service'
import { createAgentActionExecutor } from '../music/playback/agent-action-executor.mjs'

const music = new MusicController()
const executeAgentAction = createAgentActionExecutor({ music, findMusicCandidates: createMusicCandidateService(music), actionFailure, logInfo, logError, onSelected: (request: { actionId?: string }) => { pendingListeningSource = 'agent_selected'; pendingRecommendationId = request?.actionId ?? null } })
const presence = new PresenceController()
let lastToolbarClickAt = 0
let pendingListeningSource: 'user_selected' | 'agent_selected' | 'autoplay' | 'unknown' = 'unknown'
// Phase 2：与 pendingListeningSource 同生命周期，关联 listening 事件与推荐决策。
let pendingRecommendationId: string | null = null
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
        pendingRecommendationId = null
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
        const execute = async () => sendCompanionMessage(message.text, music.state, executeAgentAction, broadcastCompanionData, requestId, (event) => {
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
      case 'MORI_GET_PENDING_MEMORIES':
        return { memories: await listPendingMemories() }
      case 'MORI_CONFIRM_MEMORY':
        await confirmPendingMemory(message.id)
        return { memories: await listPendingMemories() }
      case 'MORI_DELETE_MEMORY':
        await deletePendingMemory(message.id)
        return { memories: await listPendingMemories() }
      case 'MORI_REJECT_MEMORY':
        await rejectPendingMemory(message.id)
        return { memories: await listPendingMemories() }
      case 'MORI_UPDATE_MEMORY':
        await updatePendingMemory(message.id, message.content)
        return { memories: await listPendingMemories() }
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
          const recommendationId = pendingRecommendationId
          if (previous.track?.uri !== music.state.track?.uri && music.state.track) { pendingListeningSource = 'unknown'; pendingRecommendationId = null }
          // 听歌事实同步是可选后台能力。memory-client 自行吸收数据库未配置和 API 离线，
          // 不能让一次正常播放在 Chrome 扩展错误页生成多条重复错误。
          void syncListeningTransition(previous, music.state, source, recommendationId)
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
