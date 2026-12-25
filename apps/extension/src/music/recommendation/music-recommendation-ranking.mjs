import { matchesMusicTarget, normalizeMusicSearchText, exactSearchMatches, musicQueryVariants } from '../catalog/music-search-ranking.mjs'
const keys = ['bpm','energy','danceability','valence','acousticness','instrumentalness']
const valid = (key, value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= (key === 'bpm' ? 300 : 1)
export function eligibleTracks(tracks, excluded = []) {
  const blocked = new Set(excluded)
  return [...new Map(tracks.filter((t) => t?.uri && t.title?.trim() && t.artist?.trim() && t.isPlayable !== false && !blocked.has(t.uri)).map((t) => [t.uri,t])).values()]
}
export async function resolveSearchCandidates({ library, search, query, target, excluded = [], accept = (tracks) => tracks, localOnly = false, open = false, trace = () => {} }) {
  const match = (tracks, source) => {
    const eligible = eligibleTracks(tracks, excluded)
    const matched = open ? eligible.filter((track) => matchesMusicTarget(track, target)) : exactSearchMatches(eligible, query, target)
    return matched.map((track) => ({ ...track, catalogSource: source }))
  }
  const local = match(library, 'user_library')
  const accepted = accept(local)
  trace('music_local_catalog_matched', { inputCount: library.length, eligibleCount: eligibleTracks(library, excluded).length, excludedCount: excluded.length, entityMatchedCount: local.length, constraintMatchedCount: accepted.length })
  if (accepted.length || localOnly || open) {
    trace('music_catalog_source_selected', { source: 'user_library', candidateCount: accepted.length, reason: accepted.length ? 'LOCAL_CONSTRAINTS_SATISFIED' : localOnly ? 'SCOPE_FORBIDS_REMOTE_FALLBACK' : 'OPEN_RECOMMENDATION_USES_LIBRARY' })
    return local
  }
  const variants = musicQueryVariants(query, target)
  trace('music_spotify_query_variants_prepared', { variantCount: variants.length, variants })
  let successful = 0
  let lastError
  const remote = []
  for (const q of variants) {
    try {
      trace('music_spotify_query_attempted', { query: q, attempt: successful + 1 })
      remote.push(...await search(q))
      successful++
    } catch (error) {
      lastError = error
      // A provider-wide HTTP failure is not fixed by changing the spelling.
      const status = error?.cause?.status ?? error?.status
      if (status === 401 || status === 403 || status === 429 || status >= 500) throw error
      continue
    }
    const matched = match(remote, 'spotify_search')
    const valid = accept(matched)
    trace('music_spotify_candidates_evaluated', { query: q, accumulatedCount: remote.length, entityMatchedCount: matched.length, constraintMatchedCount: valid.length })
    if (valid.length) {
      trace('music_catalog_source_selected', { source: 'spotify_search', candidateCount: valid.length, attemptedQueries: successful, reason: 'REMOTE_CONSTRAINTS_SATISFIED' })
      return matched
    }
  }
  if (lastError) throw lastError
  const matched = match(remote, 'spotify_search')
  trace('music_catalog_source_selected', { source: 'spotify_search', candidateCount: accept(matched).length, attemptedQueries: successful, reason: 'REMOTE_QUERIES_EXHAUSTED' })
  return matched
}
/** Rank only observed metadata/features. Missing measurements are not filled by a model. */
export function rankRecommendations({ candidates, library, featuresByIsrc = {}, profile = null, conditions = null, excluded = [], preferred = [], recent = [], random = Math.random }) {
  const tracks = eligibleTracks(candidates, excluded).filter((t) => matchesMusicTarget(t, conditions?.target))
  const artistCounts = new Map()
  for (const t of eligibleTracks(library)) { const key = normalizeMusicSearchText(t.artist); artistCounts.set(key, (artistCounts.get(key) ?? 0) + 1) }
  return tracks.map((track, index) => {
    const actual = featuresByIsrc[String(track.isrc ?? '').replaceAll('-', '').toUpperCase()] ?? {}
    const matchedFeatures = [], missingFeatures = []
    const reasons = []
    let requestScore = 0, profileScore = 0, score = 0, requestedCount = 0, profileCount = 0
    for (const key of keys) {
      const requestTarget = conditions?.features?.[key]
      const profileTarget = profile?.[key === 'bpm' ? 'averageBpm' : key]
      const requested = valid(key, requestTarget)
      const target = requested ? requestTarget : profileTarget
      if (!valid(key,target)) continue
      if (requested) requestedCount++; else profileCount++
      if (!valid(key, actual[key])) { if (requested) missingFeatures.push(key); continue }
      const similarity = 1 - Math.min(1, Math.abs(actual[key] - target) / (key === 'bpm' ? 100 : 1))
      if (requested) requestScore += similarity; else profileScore += similarity
      matchedFeatures.push({ feature: key, actual: actual[key], target, source: requested ? 'REQUEST' : 'USER_PROFILE' })
    }
    score += (requestedCount ? requestScore / requestedCount * 12 : 0) + (profileCount ? profileScore / profileCount * 2 : 0)
    const frequency = artistCounts.get(normalizeMusicSearchText(track.artist)) ?? 0
    if (track.catalogSource === 'user_library') { score += 1; reasons.push('歌曲来自已读取的个人曲库') }
    if (frequency) { score += Math.min(1, Math.log1p(frequency) / 4); reasons.push(`该歌手在个人曲库中有 ${frequency} 首不同曲目`) }
    if (preferred.includes(track.uri)) { score += 3; reasons.push('用户曾明确喜欢这首歌') }
    const recentIndex = recent.indexOf(track.uri)
    if (recentIndex >= 0) { score -= Math.max(0.5, 3 - recentIndex * 0.5); reasons.push('近期已播放，降权以增加多样性') }
    score += random() * 0.8
    if (conditions?.target) reasons.push('歌曲元数据符合本轮明确目录约束')
    if (matchedFeatures.some((f) => f.source === 'REQUEST')) reasons.push('按已有歌曲特征与本轮目标的距离排序')
    if (matchedFeatures.some((f) => f.source === 'USER_PROFILE')) reasons.push('按已有歌曲特征与个人曲库画像的距离排序')
    if (missingFeatures.length) reasons.push('部分本轮期望特征没有真实测量值，不能确认匹配')
    if (!reasons.length) reasons.push('来自符合条件的可播放候选，暂无个性化特征依据')
    return { track, score, index, evidence: { method: track.catalogSource === 'spotify_search' ? 'CATALOG_RANKING' : 'LIBRARY_RANKING', source: track.catalogSource === 'spotify_search' ? 'spotify_search' : 'user_library', candidateCount: tracks.length, reasons, missingFeatures, matchedFeatures } }
  }).sort((a,b) => b.score - a.score || a.index - b.index)
}
