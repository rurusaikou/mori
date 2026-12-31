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
const filterSchema = {
  anyOf: [
    schema({ field: { type: 'string', enum: ['RELEASE_DATE'] }, operator: { type: 'string', enum: ['BETWEEN'] }, value: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 } }),
    schema({ field: { type: 'string', enum: ['VERSION'] }, operator: { type: 'string', enum: ['EQ', 'NEQ'] }, value: { type: 'string', enum: ['LIVE', 'STUDIO', 'REMASTER'] } }),
  ],
}
export const musicQuerySchema = nullable(schema({
  entity: targetSchema,
  scope: schema({ type: { type: 'string', enum: ['ALL_ACCESSIBLE', 'USER_LIBRARY', 'PLAYLIST'] }, playlistId: nullable({ type: 'string' }), playlistName: nullable({ type: 'string' }) }),
  filters: { type: 'array', items: filterSchema, maxItems: 8 },
  preferences: nullable(schema(Object.fromEntries(FEATURE_KEYS.map((key) => [key, nullable({ type: 'number' })])))),
  sort: { type: 'array', items: schema({ field: { type: 'string', enum: ['RELEVANCE', 'RELEASE_DATE', 'PREFERENCE_SCORE'] }, direction: { type: 'string', enum: ['ASC', 'DESC'] } }), maxItems: 3 },
  exclusions: schema({ uris: { type: 'array', items: { type: 'string' }, maxItems: 100 } }),
  limit: { type: 'integer', minimum: 1, maximum: 50 },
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
export function normalizeMusicQuery(value) {
  if (value == null) return null
  if (!object(value) || Object.keys(value).some((key) => !['entity','scope','filters','preferences','sort','exclusions','limit'].includes(key))) throw new Error('Invalid music query')
  const entity = normalizeTarget(value.entity)
  const scope = value.scope
  if (!object(scope) || !['ALL_ACCESSIBLE','USER_LIBRARY','PLAYLIST'].includes(scope.type)) throw new Error('Invalid music query scope')
  const shortText = (input) => input == null ? null : typeof input === 'string' && input.trim() && input.length <= 200 ? input.trim() : undefined
  const playlistId = shortText(scope.playlistId)
  const playlistName = shortText(scope.playlistName)
  if (playlistId === undefined || playlistName === undefined || (scope.type === 'PLAYLIST' && !playlistId && !playlistName)
    || (scope.type !== 'PLAYLIST' && (playlistId || playlistName))) throw new Error('Invalid music query playlist scope')
  if (!Array.isArray(value.filters) || value.filters.length > 8) throw new Error('Invalid music query filters')
  const filters = value.filters.map((filter) => normalizeQueryFilter(filter))
  let preferences = null
  if (value.preferences != null) preferences = normalizeConditions({ target: null, features: value.preferences }).features
  if (!Array.isArray(value.sort) || value.sort.length > 3) throw new Error('Invalid music query sort')
  const sort = value.sort.map((item) => {
    if (!object(item) || Object.keys(item).some((key) => !['field','direction'].includes(key))
      || !['RELEVANCE','RELEASE_DATE','PREFERENCE_SCORE'].includes(item.field) || !['ASC','DESC'].includes(item.direction)) throw new Error('Invalid music query sort')
    return { field: item.field, direction: item.direction }
  })
  if (!object(value.exclusions) || Object.keys(value.exclusions).some((key) => key !== 'uris') || !Array.isArray(value.exclusions.uris)) throw new Error('Invalid music query exclusions')
  const uris = [...new Set(value.exclusions.uris.filter((uri) => typeof uri === 'string' && uri).map((uri) => uri.slice(0, 240)))].slice(0, 100)
  if (!Number.isInteger(value.limit) || value.limit < 1 || value.limit > 50) throw new Error('Invalid music query limit')
  return { entity, scope: { type: scope.type, playlistId, playlistName }, filters, preferences, sort, exclusions: { uris }, limit: value.limit }
}

function normalizeQueryFilter(filter) {
  if (!object(filter) || Object.keys(filter).some((key) => !['field','operator','value'].includes(key))) throw new Error('Invalid music query filter')
  if (filter.field === 'RELEASE_DATE' && filter.operator === 'BETWEEN' && Array.isArray(filter.value) && filter.value.length === 2
    && filter.value.every((date) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(date)) && filter.value[0] <= filter.value[1]) return { field: filter.field, operator: filter.operator, value: filter.value }
  if (filter.field === 'VERSION' && ['EQ','NEQ'].includes(filter.operator) && ['LIVE','STUDIO','REMASTER'].includes(filter.value)) return { field: filter.field, operator: filter.operator, value: filter.value }
  throw new Error('Invalid music query filter')
}

export function musicQueryFromLegacy({ target = null, conditions = null, task = null, excludeUris = [], limit = 1 } = {}) {
  const normalizedTask = normalizeMusicTask(task)
  const entity = normalizeTarget(target ?? conditions?.target)
  const features = normalizeConditions(conditions)?.features ?? null
  const latest = normalizedTask?.selection.strategy === 'LATEST_RELEASE'
  return normalizeMusicQuery({
    entity,
    scope: normalizedTask?.source.type === 'PLAYLIST'
      ? { type: 'PLAYLIST', playlistId: normalizedTask.source.playlistId, playlistName: normalizedTask.source.playlistName }
      : { type: 'ALL_ACCESSIBLE', playlistId: null, playlistName: null },
    filters: [], preferences: features,
    sort: [{ field: latest ? 'RELEASE_DATE' : features ? 'PREFERENCE_SCORE' : 'RELEVANCE', direction: 'DESC' }],
    exclusions: { uris: excludeUris }, limit,
  })
}
export function normalizeFeedback(items) {
  if (!Array.isArray(items)) return []
  return items.filter((v) => v && ['LIKE','DISLIKE','SKIP'].includes(v.stance) && ['SESSION','LONG_TERM'].includes(v.scope) && typeof v.track?.uri === 'string' && v.track.uri && typeof v.track.title === 'string' && typeof v.track.artist === 'string' && typeof v.evidence === 'string' && Number.isFinite(v.recordedAt)).map((v) => ({ track: { uri: v.track.uri.slice(0,200), title: v.track.title.slice(0,200), artist: v.track.artist.slice(0,200) }, stance: v.stance, scope: v.scope, evidence: v.evidence.slice(0,300), recordedAt: v.recordedAt, ...(typeof v.exchangeId === 'string' ? { exchangeId: v.exchangeId } : {}) }))
}
export function recommendationSignals(state) {
  const latest = new Map(normalizeFeedback(state.conversationState?.musicFeedback).sort((a,b) => Number(a.scope === 'SESSION') - Number(b.scope === 'SESSION') || a.recordedAt - b.recordedAt).map((v) => [v.track.uri, v]))
  const recent = state.conversationHistory?.filter((v) => v.musicAction?.intent === 'RECOMMEND' && v.musicAction.outcome === 'SUCCESS').slice(-5).map((v) => v.musicAction.selectedTrack?.uri).filter(Boolean) ?? []
  return { excluded: [...new Set([...recent, ...[...latest.values()].filter((v) => v.stance !== 'LIKE').map((v) => v.track.uri)])], preferred: [...latest.values()].filter((v) => v.stance === 'LIKE').map((v) => v.track.uri) }
}
export function recordFeedback(args, state, exchangeId = null) {
  if (!args || !['CURRENT_TRACK','DISCUSSION_TRACK','LAST_RECOMMENDATION'].includes(args.reference) || !['LIKE','DISLIKE','SKIP'].includes(args.stance) || !['SESSION','LONG_TERM'].includes(args.scope)) return { ok: false, status: 'REJECTED', errorCode: 'INVALID_ARGUMENTS' }
  if (!state.userMessage?.trim()) return { ok: false, status: 'REJECTED', errorCode: 'MISSING_SOURCE_MESSAGE' }
  const track = args.reference === 'CURRENT_TRACK' ? state.currentTrack : args.reference === 'DISCUSSION_TRACK' ? state.conversationFocus : state.conversationHistory?.findLast((v) => v.musicAction?.intent === 'RECOMMEND' && v.musicAction.outcome === 'SUCCESS')?.musicAction.selectedTrack
  if (!track?.uri || typeof track.title !== 'string' || typeof track.artist !== 'string') return { ok: false, status: 'REJECTED', errorCode: 'TRACK_NOT_FOUND' }
  const item = { track, stance: args.stance, scope: args.stance === 'SKIP' ? 'SESSION' : args.scope, evidence: state.userMessage, exchangeId, recordedAt: Date.now() }
  const previous = normalizeFeedback(state.conversationState?.musicFeedback)
  const existing = exchangeId && previous.find(v => v.exchangeId === exchangeId)
  if (existing) return { ok: true, status: 'PREPARED', feedback: existing, records: previous }
  const records = normalizeFeedback([...previous.filter(v => v.track.uri !== track.uri || (v.scope === 'LONG_TERM' && item.scope === 'SESSION')), item])
  return { ok: true, status: 'PREPARED', feedback: records.at(-1), records }
}
export function normalizeRecommendationEvidence(value) {
  if (!object(value) || !['LIBRARY_RANKING','CATALOG_RANKING'].includes(value.method) || !['user_library','spotify_search'].includes(value.source) || !Number.isInteger(value.candidateCount) || value.candidateCount < 1 || !Array.isArray(value.reasons) || !Array.isArray(value.missingFeatures) || !Array.isArray(value.matchedFeatures)) return null
  const evidence = { method: value.method, source: value.source, candidateCount: value.candidateCount, reasons: value.reasons.filter((v) => typeof v === 'string').slice(0,8).map((v) => v.slice(0,200)), missingFeatures: value.missingFeatures.filter((v) => FEATURE_KEYS.includes(v)), matchedFeatures: value.matchedFeatures.filter((v) => v && FEATURE_KEYS.includes(v.feature) && Number.isFinite(v.actual) && Number.isFinite(v.target) && ['REQUEST','USER_PROFILE'].includes(v.source)).slice(0,12).map(({feature,actual,target,source}) => ({feature,actual,target,source})) }
  // Phase 2：探索标记/画像版本/评分拆解随决策记录落库，解释时可对账。
  if (value.exploration === true) evidence.exploration = true
  if (Number.isInteger(value.profileVersion)) evidence.profileVersion = value.profileVersion
  if (object(value.scoreBreakdown)) {
    const breakdown = {}
    for (const key of ['explicit', 'behavior', 'taste', 'recency', 'diversity']) {
      if (Number.isFinite(value.scoreBreakdown[key])) breakdown[key] = Math.round(value.scoreBreakdown[key] * 1000) / 1000
    }
    if (Object.keys(breakdown).length) evidence.scoreBreakdown = breakdown
  }
  return evidence
}
