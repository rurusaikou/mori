import type { MusicRequestAction } from '../../companion/companion-service'
import type { ActionDiagnostics, ActionFailureStage, MusicQuery, MusicQueryResult, MusicTrack, MusicFeatures, RecommendationEvidence } from '@mori/domain'
import type { MusicController } from '../playback/music-controller'
import { extensionStorage } from '../../storage/extension-storage'
import { logError, logInfo } from '../../background/logger'
import { normalizeMusicSearchText } from './music-search-ranking.mjs'
import { resolveSearchCandidates, rankRecommendations } from '../recommendation/music-recommendation-ranking.mjs'
import { executeMusicQuery } from './music-query-executor.mjs'

export function createMusicCandidateService(music: MusicController) {
async function findMusicCandidates(request: MusicRequestAction) {
  // Source scope is part of the task contract. Do not silently widen a named playlist to the
  // whole library: that would return a plausible song while violating the user's actual task.
  const trace = (event: string, data: Record<string, unknown>) => logInfo('conversation', event, { actionId: request.actionId ?? null, ...data })
  const started = Date.now()
  let library: MusicTrack[]
  try { library = await taskLibrary(request); trace('music_local_catalog_loaded', { trackCount: library.length, scope: request.musicQuery?.scope.type, durationMs: Date.now() - started }) }
  catch (error) {
    logError('conversation', 'music_local_catalog_failed', error, { actionId: request.actionId ?? null })
    if (error instanceof MusicActionStageError) throw error
    throw new MusicActionStageError('LIBRARY_ACCESS', 'LIBRARY_ACCESS_FAILED', true, error)
  }
  let catalogSearched = false
  const search = async (query: string) => {
    catalogSearched = true
    const start = Date.now()
    trace('music_spotify_search_started', { query, limit: 10 })
    try {
      const tracks = await music.searchTracks(query, 10)
      trace('music_spotify_search_completed', { query, trackCount: tracks.length, durationMs: Date.now() - start })
      return tracks
    } catch (error) {
      const detail = error as { status?: number; endpoint?: string; retryable?: boolean }
      logError('conversation', 'music_spotify_search_failed', error, { actionId: request.actionId ?? null, query, httpStatus: detail?.status ?? null, endpoint: detail?.endpoint ?? null, durationMs: Date.now() - start })
      throw new MusicActionStageError('CATALOG_SEARCH', 'CATALOG_SEARCH_FAILED', detail?.retryable ?? true, error)
    }
  }
  const query = request.musicQuery ?? legacyQuery(request)
  const target = query.entity
  const hasEntity = Boolean(target && Object.values(target).some(Boolean))
  const localOnly = query.scope.type !== 'ALL_ACCESSIBLE'
  // Both search and recommendation use the same source selection. Evaluate all hard
  // constraints before choosing a source, without truncating or ranking away valid tracks.
  const candidates = await resolveSearchCandidates({
    library, search, query: request.intent === 'SEARCH' ? request.query : '', target,
    excluded: query.exclusions.uris, localOnly, trace,
    open: request.intent !== 'SEARCH' && !hasEntity,
    accept: (tracks) => executeCatalogQuery(tracks, request, false).tracks,
  })
  if (request.intent === 'SEARCH') {
    const executed = executeCatalogQuery(candidates, request, catalogSearched)
    const selectedCandidates = executed.tracks
    const selected = selectedCandidates[0]
    trace('music_candidate_selected', { track: selected ?? null, candidateCount: selectedCandidates.length })
    const source = selected?.catalogSource
    const evidence: RecommendationEvidence | null = selected && (source === 'user_library' || source === 'spotify_search') ? {
      method: source === 'user_library' ? 'LIBRARY_RANKING' : 'CATALOG_RANKING', source,
      candidateCount: selectedCandidates.length, reasons: [source === 'user_library' ? '从用户曲库检索' : '从 Spotify 目录检索', '按结构化查询过滤、排序并完成约束验收'],
      missingFeatures: [], matchedFeatures: [],
    } : null
    return { candidates: selectedCandidates, evidence, queryResult: executed.result, diagnostics: { candidateCount: candidates.length, matchedCount: selectedCandidates.length, retryable: false } }
  }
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
  const ranked = rankRecommendations({ candidates, library, featuresByIsrc, profile, conditions: { target, features: query.preferences }, excluded: query.exclusions.uris, preferred: request.preferredUris })
  const executed = executeCatalogQuery(ranked.map((entry) => entry.track), request, catalogSearched)
  const selected = executed.tracks
  trace('music_candidate_selected', { track: selected[0] ?? null, candidateCount: selected.length })
  const selectedEvidence = selected[0] ? ranked.find((entry) => entry.track.uri === selected[0].uri)?.evidence : null
  return { candidates: selected, evidence: selectedEvidence ?? null, queryResult: executed.result, diagnostics: { candidateCount: candidates.length, matchedCount: selected.length, retryable: false } }
}

async function taskLibrary(request: MusicRequestAction) {
  const scope = request.musicQuery?.scope
  if (scope?.type !== 'PLAYLIST' && request.task?.source.type !== 'PLAYLIST') return music.getSearchableLibraryTracks(scope?.type === 'USER_LIBRARY')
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

return findMusicCandidates
}

class MusicActionStageError extends Error {
  constructor(public failedStage: ActionFailureStage, public errorCode: string, public retryable: boolean, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

export function actionFailure(error: unknown, fallbackStage: ActionFailureStage, diagnostics?: ActionDiagnostics) {
  if (error instanceof MusicActionStageError) return { failedStage: error.failedStage, errorCode: error.errorCode, diagnostics: { ...diagnostics, retryable: error.retryable } }
  const errorCode = fallbackStage === 'PLAYBACK_REQUEST' ? 'PLAYBACK_REQUEST_FAILED'
    : fallbackStage === 'PLAYBACK_CONFIRMATION' ? 'PLAYBACK_OBSERVATION_FAILED'
      : fallbackStage === 'TRACK_SELECTION' ? 'TRACK_SELECTION_FAILED' : 'CLIENT_EXECUTION_FAILED'
  return { failedStage: fallbackStage, errorCode, diagnostics: { ...diagnostics, retryable: fallbackStage !== 'TRACK_SELECTION' } }
}
