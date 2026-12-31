/** Execute an authorized action without automatic replay; success requires observed playback. */
export function createAgentActionExecutor({ music, findMusicCandidates, actionFailure, logInfo, logError, onSelected = () => {} }) {
  return async (request) => {
    let selectedTrack = null
    let recommendationEvidence = null
    let diagnostics
    let failedStage = 'AUTHORIZATION'
    let observedBefore = null
    const identity = { actionId: request.actionId, agentRunId: request.agentRunId ?? null, promptVersion: request.promptVersion ?? null, tool: request.type === 'playback_control' ? 'playback_control' : request.intent === 'SEARCH' ? 'search_music' : 'recommend_music' }
    const expired = () => Date.now() >= (request.executeBefore ?? 0)
    try {
      if (expired()) return { outcome: 'TIMEOUT', selectedTrack, observedPlayback: null, errorCode: 'ACTION_EXPIRED' }
      if (request.type === 'playback_control') {
        logInfo('conversation', 'agent_playback_control_started', { ...identity, command: request.command })
        failedStage = 'PLAYBACK_CONFIRMATION'
        observedBefore = await music.observePlayback()
        if (!observedBefore?.track) throw new Error('没有确认可控制的播放状态')
        if (expired()) return { outcome: 'TIMEOUT', selectedTrack, observedPlayback: observedBefore, observedBefore, errorCode: 'ACTION_EXPIRED' }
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
        return { outcome, selectedTrack, observedPlayback, observedBefore, ...(valid ? {} : { errorCode: 'PLAYBACK_NOT_CONFIRMED', failedStage, diagnostics: { retryable: false } }) }
      }
      logInfo('conversation', 'agent_music_action_started', { ...identity, intent: request.intent, query: request.query, excludeCount: request.excludeUris.length })
      failedStage = 'TRACK_SELECTION'
      const retrievalStartedAt = Date.now()
      const { candidates: available, evidence, diagnostics: selectionDiagnostics, queryResult } = await findMusicCandidates(request)
      diagnostics = { ...selectionDiagnostics, retrievalLatencyMs: Date.now() - retrievalStartedAt }
      logInfo('conversation', 'agent_music_query_result', { ...identity, musicQuery: request.musicQuery ?? null, queryResult, diagnostics })
      const track = available[0] ?? null
      if (!track || queryResult.satisfaction !== 'SATISFIED') return { outcome: 'NO_MATCH', selectedTrack: null, observedPlayback: await music.observePlayback().catch(() => null), failedStage: 'TRACK_SELECTION', diagnostics, queryResult }
      if (expired()) return { outcome: 'TIMEOUT', selectedTrack: null, observedPlayback: await music.observePlayback().catch(() => null), errorCode: 'ACTION_EXPIRED' }
      recommendationEvidence = evidence
      selectedTrack = track
      logInfo('conversation', 'agent_music_candidate_selected', { ...identity, candidateCount: available.length, recommendationEvidence, uri: track.uri, title: track.title, artist: track.artist })
      // Phase 2：把 action 身份传给 listening 同步，播放跃迁事件才能
      // 以 recommendation_id 关联服务端推荐决策记录。
      onSelected(request)
      // 继续复用可信候选导航队列，首项始终为实际选中的 URI。
      const navigationQueue = [track, ...available.filter((item) => item.uri !== track.uri)].slice(0, 50)
      failedStage = 'PLAYBACK_REQUEST'
      await music.playUri(track.uri, undefined, track, navigationQueue)
      failedStage = 'PLAYBACK_CONFIRMATION'
      const observedPlayback = await music.confirmPlaybackObservation(track.uri)
      const valid = Boolean(observedPlayback?.track?.uri === track.uri && observedPlayback?.isPlaying)
      if (valid) logInfo('conversation', 'agent_track_played', { ...identity, status: 'PLAYING', uri: observedPlayback?.track?.uri, title: observedPlayback?.track?.title, artist: observedPlayback?.track?.artist })
      return { outcome: valid ? 'SUCCESS' : 'TIMEOUT', selectedTrack, observedPlayback, recommendationEvidence, diagnostics, queryResult, ...(valid ? {} : { errorCode: 'PLAYBACK_NOT_CONFIRMED', failedStage, diagnostics: { ...diagnostics, retryable: false } }) }
    } catch (error) {
      const classified = actionFailure(error, failedStage, diagnostics)
      if (['PLAYBACK_REQUEST', 'PLAYBACK_CONFIRMATION'].includes(classified.failedStage)) classified.diagnostics.retryable = false
      logError('conversation', 'agent_action_failed', error, { ...identity, ...classified })
      // 失败后的状态观察只是补充证据，不能覆盖原始失败分类；播放器不可读时保留 unknown。
      const observedPlayback = await music.observePlayback().catch(() => null)
      return { outcome: 'EXECUTION_FAILED', selectedTrack, recommendationEvidence, observedPlayback, observedBefore, ...classified }
    }
  }
}
