/** Structured catalog entities and desired feature values, never inferred track measurements. */
export const TARGET_KEYS = ['title', 'artist', 'album', 'version']
export const FEATURE_KEYS = ['bpm', 'energy', 'danceability', 'valence', 'acousticness', 'instrumentalness']
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] })
const schema = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false })
export const targetSchema = nullable(schema(Object.fromEntries(TARGET_KEYS.map((key) => [key, nullable({ type: 'string' })]))))
export const conditionsSchema = nullable(schema({ target: targetSchema, features: nullable(schema(Object.fromEntries(FEATURE_KEYS.map((key) => [key, nullable({ type: 'number' })])))) }))
export const taskSchema = nullable(schema({
  source: schema({ type: { type: 'string', enum: ['ALL_ACCESSIBLE', 'PLAYLIST'] }, playlistId: nullable({ type: 'string' }), playlistName: nullable({ type: 'string' }) }),
  selection: schema({ strategy: { type: 'string', enum: ['CATALOG_ORDER', 'LATEST_RELEASE'] }, limit: { type: 'integer', enum: [1] } }),
}))
const object = (v) => v && typeof v === 'object' && !Array.isArray(v)
export function normalizeTarget(value) {
  if (value == null) return null
  if (!object(value) || Object.keys(value).some((key) => !TARGET_KEYS.includes(key))) throw new Error('Invalid catalog target')
  const result = Object.fromEntries(TARGET_KEYS.map((key) => {
    const v = value[key]
    if (v != null && (typeof v !== 'string' || v.length > 200)) throw new Error('Invalid catalog entity')
    return [key, v?.trim() || null]
  }))
  return Object.values(result).some(Boolean) ? result : null
}
export function normalizeConditions(value) {
  if (value == null) return null
  if (!object(value) || Object.keys(value).some((key) => !['target', 'features'].includes(key))) throw new Error('Invalid recommendation conditions')
  const target = normalizeTarget(value.target)
  let features = null
  if (value.features != null) {
    if (!object(value.features) || Object.keys(value.features).some((key) => !FEATURE_KEYS.includes(key))) throw new Error('Invalid feature target')
    features = Object.fromEntries(FEATURE_KEYS.map((key) => {
      const v = value.features[key]
      if (v != null && (!Number.isFinite(v) || v < 0 || v > (key === 'bpm' ? 300 : 1))) throw new Error('Feature target out of range')
      return [key, v ?? null]
    }))
  }
  return { target, features }
}
export function normalizeMusicTask(value) {
  if (value == null) return null
  if (!object(value) || Object.keys(value).some((key) => !['source', 'selection'].includes(key))) throw new Error('Invalid music task')
  const source = value.source
  const selection = value.selection
  if (!object(source) || Object.keys(source).some((key) => !['type', 'playlistId', 'playlistName'].includes(key))
    || !['ALL_ACCESSIBLE', 'PLAYLIST'].includes(source.type)) throw new Error('Invalid music source')
  const text = (input) => input == null ? null : typeof input === 'string' && input.trim() && input.length <= 200 ? input.trim() : undefined
  const playlistId = text(source.playlistId)
  const playlistName = text(source.playlistName)
  if (playlistId === undefined || playlistName === undefined || (source.type === 'PLAYLIST' && !playlistId && !playlistName)
    || (source.type === 'ALL_ACCESSIBLE' && (playlistId || playlistName))) throw new Error('Invalid playlist source')
  if (!object(selection) || Object.keys(selection).some((key) => !['strategy', 'limit'].includes(key))
    || !['CATALOG_ORDER', 'LATEST_RELEASE'].includes(selection.strategy) || selection.limit !== 1) throw new Error('Invalid music selection')
  return { source: { type: source.type, playlistId, playlistName }, selection: { strategy: selection.strategy, limit: 1 } }
}
export function normalizeFeedback(items) {
  if (!Array.isArray(items)) return []
  return items.slice(-40).filter((v) => v && ['LIKE','DISLIKE','SKIP'].includes(v.stance) && ['SESSION','LONG_TERM'].includes(v.scope) && typeof v.track?.uri === 'string' && v.track.uri && typeof v.track.title === 'string' && typeof v.track.artist === 'string' && typeof v.evidence === 'string' && Number.isFinite(v.recordedAt)).map((v) => ({ track: { uri: v.track.uri.slice(0,200), title: v.track.title.slice(0,200), artist: v.track.artist.slice(0,200) }, stance: v.stance, scope: v.scope, evidence: v.evidence.slice(0,300), recordedAt: v.recordedAt }))
}
export function recommendationSignals(state) {
  const latest = new Map(normalizeFeedback(state.conversationState?.musicFeedback).map((v) => [v.track.uri, v]))
  const recent = state.conversationHistory?.filter((v) => v.musicAction?.intent === 'RECOMMEND' && v.musicAction.outcome === 'SUCCESS').slice(-5).map((v) => v.musicAction.selectedTrack?.uri).filter(Boolean) ?? []
  return { excluded: [...new Set([...recent, ...[...latest.values()].filter((v) => v.stance !== 'LIKE').map((v) => v.track.uri)])], preferred: [...latest.values()].filter((v) => v.stance === 'LIKE').map((v) => v.track.uri) }
}
export function recordFeedback(args, state) {
  if (!args || Object.keys(args).some((key) => !['reference','stance','scope','authorizationQuote'].includes(key)) || !['CURRENT_TRACK','DISCUSSION_TRACK','LAST_RECOMMENDATION'].includes(args.reference) || !['LIKE','DISLIKE','SKIP'].includes(args.stance) || !['SESSION','LONG_TERM'].includes(args.scope) || typeof args.authorizationQuote !== 'string' || !args.authorizationQuote.trim() || !state.userMessage.includes(args.authorizationQuote.trim())) return null
  const track = args.reference === 'CURRENT_TRACK' ? state.currentTrack : args.reference === 'DISCUSSION_TRACK' ? state.conversationFocus : state.conversationHistory?.findLast((v) => v.musicAction?.intent === 'RECOMMEND' && v.musicAction.outcome === 'SUCCESS')?.musicAction.selectedTrack
  if (!track?.uri) return null
  const item = { track, stance: args.stance, scope: args.stance === 'SKIP' ? 'SESSION' : args.scope, evidence: args.authorizationQuote, recordedAt: Date.now() }
  // A temporary skip never erases a durable preference. Session feedback takes precedence
  // in current ranking but is removed on day rollover.
  return normalizeFeedback([...normalizeFeedback(state.conversationState?.musicFeedback).filter((v) => v.track.uri !== track.uri || (v.scope === 'LONG_TERM' && item.scope === 'SESSION')), item])
}
export function normalizeRecommendationEvidence(value) {
  if (!object(value) || !['LIBRARY_RANKING','CATALOG_RANKING'].includes(value.method) || !['user_library','spotify_search'].includes(value.source) || !Number.isInteger(value.candidateCount) || value.candidateCount < 1 || !Array.isArray(value.reasons) || !Array.isArray(value.missingFeatures) || !Array.isArray(value.matchedFeatures)) return null
  return { method: value.method, source: value.source, candidateCount: value.candidateCount, reasons: value.reasons.filter((v) => typeof v === 'string').slice(0,8).map((v) => v.slice(0,200)), missingFeatures: value.missingFeatures.filter((v) => FEATURE_KEYS.includes(v)), matchedFeatures: value.matchedFeatures.filter((v) => v && FEATURE_KEYS.includes(v.feature) && Number.isFinite(v.actual) && Number.isFinite(v.target) && ['REQUEST','USER_PROFILE'].includes(v.source)).slice(0,12).map(({feature,actual,target,source}) => ({feature,actual,target,source})) }
}
