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
/**
 * Phase 2 确定性种子随机：同一 seed 恒得同一序列，探索与抖动可复现、
 * 可对账（seed = actionId，随推荐决策记录落库）。无 seed 时调用方
 * 仍可用 Math.random 保持旧行为。
 */
export function seededRandom(seed) {
  let state = 2166136261
  for (const char of String(seed ?? '')) { state ^= char.codePointAt(0); state = Math.imul(state, 16777619) }
  return () => {
    state = (state + 0x6D2B79F5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}
const clampScore = (value, min, max) => Math.max(min, Math.min(max, value))

/**
 * Rank only observed metadata/features. Missing measurements are not filled by a model.
 * Phase 2 管线（设计 §8.3）：Hard Constraint Filter → Negative Filter →
 * Explicit Score → Behavior Score → Taste Matching → Recency Penalty →
 * Diversity Reranking → Exploration。recommendationContext 缺失时与
 * Phase 1 行为一致。探索服从硬约束与负向过滤（只在过滤后候选里选），
 * 由 seed 确定性触发，不用不可复现随机。
 */
export function rankRecommendations({ candidates, library, featuresByIsrc = {}, profile = null, conditions = null, excluded = [], preferred = [], recent = [], random = Math.random, recommendationContext = null, profileVersion = null }) {
  const context = recommendationContext && typeof recommendationContext === 'object' ? recommendationContext : null
  // Phase 4 Contextual Preference：带 scene 的偏好只在当前场景集合
  // 命中时消费；无 scene 为全局偏好。场景集合由服务端结构化派生
  // 下发，Extension 不自行猜场景。旧契约无 scenes 时情境偏好不生效。
  const currentScenes = new Set(context?.scenes ?? (context?.scene ? [context.scene] : []))
  const sceneApplies = (item) => !item?.scene || currentScenes.has(item.scene)
  const negativeTracks = new Set((context?.negative_preferences ?? []).filter((item) => item?.kind === 'track' && sceneApplies(item)).map((item) => item.uri))
  const negativeArtists = new Set((context?.negative_preferences ?? []).filter((item) => item?.kind === 'artist' && sceneApplies(item)).map((item) => normalizeMusicSearchText(item.artist)))
  const explicitTracks = new Set((context?.preferences ?? []).filter((item) => item?.kind === 'track' && sceneApplies(item)).map((item) => item.uri))
  const explicitArtists = new Set((context?.preferences ?? []).filter((item) => item?.kind === 'artist' && sceneApplies(item)).map((item) => normalizeMusicSearchText(item.artist)))
  const behaviorTracks = new Map((context?.taste_profile?.behavior_signals?.tracks ?? []).map((item) => [item.uri, item.score]))
  const behaviorArtists = new Map((context?.taste_profile?.behavior_signals?.artists ?? []).map((item) => [normalizeMusicSearchText(item.artist), item.score]))
  const tasteArtists = new Map((context?.taste_profile?.artist_distribution ?? []).map((item) => [normalizeMusicSearchText(item.artist), item.share]))
  const tasteFeatureMeans = context?.taste_profile?.feature_means ?? {}
  const recentUris = [...new Set([...recent, ...(context?.recent_tracks ?? []).map((item) => item.uri)])]
  const hardArtist = context?.constraints?.exclusiveArtist && context.constraints.artist ? context.constraints.artist : null
  const tracks = eligibleTracks(candidates, excluded)
    .filter((t) => matchesMusicTarget(t, conditions?.target))
    .filter((t) => !hardArtist || matchesMusicTarget(t, { artist: hardArtist }))
    .filter((t) => !negativeTracks.has(t.uri) && !negativeArtists.has(normalizeMusicSearchText(t.artist)))
  const artistCounts = new Map()
  for (const t of eligibleTracks(library)) { const key = normalizeMusicSearchText(t.artist); artistCounts.set(key, (artistCounts.get(key) ?? 0) + 1) }
  const ranked = tracks.map((track, index) => {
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
    const breakdown = { explicit: 0, behavior: 0, taste: 0, recency: 0, diversity: 0 }
    if (preferred.includes(track.uri)) { score += 3; breakdown.explicit += 3; reasons.push('用户曾明确喜欢这首歌') }
    else if (explicitTracks.has(track.uri)) { score += 3; breakdown.explicit += 3; reasons.push('用户已确认喜欢这首歌') }
    const artistKey = normalizeMusicSearchText(track.artist)
    if (explicitArtists.has(artistKey)) { score += 1.5; breakdown.explicit += 1.5; reasons.push('用户已确认喜欢该歌手') }
    const behavior = clampScore(behaviorTracks.get(track.uri) ?? 0, -2, 3) * 0.8
      + clampScore(behaviorArtists.get(artistKey) ?? 0, -2, 3) * 0.4
    if (behavior) { score += behavior; breakdown.behavior = behavior; reasons.push(behavior > 0 ? '近期主动播放行为信号为正' : '近期行为信号为负，降权') }
    const tasteShare = tasteArtists.get(artistKey) ?? 0
    if (tasteShare > 0) { const taste = tasteShare * 2; score += taste; breakdown.taste += taste; reasons.push('该歌手在行为品味分布中占比较高') }
    // Taste 特征均值只补 request/profile 未覆盖的维度，避免同一特征重复计分；
    // 特征缺失（degraded）时 feature_means 为空，自然降级到歌手/行为维度。
    let tasteFeatureScore = 0, tasteFeatureCount = 0
    for (const key of keys) {
      if (valid(key, conditions?.features?.[key]) || valid(key, profile?.[key === 'bpm' ? 'averageBpm' : key])) continue
      const target = tasteFeatureMeans[key]
      if (!valid(key, target) || !valid(key, actual[key])) continue
      tasteFeatureScore += 1 - Math.min(1, Math.abs(actual[key] - target) / (key === 'bpm' ? 100 : 1))
      tasteFeatureCount += 1
    }
    if (tasteFeatureCount) {
      const taste = tasteFeatureScore / tasteFeatureCount * 2
      score += taste; breakdown.taste += taste
      reasons.push('按已有歌曲特征与行为品味分布的距离排序')
    }
    const recentIndex = recentUris.indexOf(track.uri)
    if (recentIndex >= 0) { const penalty = Math.max(0.5, 3 - recentIndex * 0.5); score -= penalty; breakdown.recency = -penalty; reasons.push('近期已播放，降权以增加多样性') }
    score += random() * 0.8
    if (conditions?.target) reasons.push('歌曲元数据符合本轮明确目录约束')
    if (matchedFeatures.some((f) => f.source === 'REQUEST')) reasons.push('按已有歌曲特征与本轮目标的距离排序')
    if (matchedFeatures.some((f) => f.source === 'USER_PROFILE')) reasons.push('按已有歌曲特征与个人曲库画像的距离排序')
    if (missingFeatures.length) reasons.push('部分本轮期望特征没有真实测量值，不能确认匹配')
    if (!reasons.length) reasons.push('来自符合条件的可播放候选，暂无个性化特征依据')
    return { track, score, index, breakdown, evidence: { method: track.catalogSource === 'spotify_search' ? 'CATALOG_RANKING' : 'LIBRARY_RANKING', source: track.catalogSource === 'spotify_search' ? 'spotify_search' : 'user_library', candidateCount: tracks.length, reasons, missingFeatures, matchedFeatures, ...(context ? { scoreBreakdown: breakdown, ...(Number.isInteger(profileVersion) ? { profileVersion } : {}) } : {}) } }
  }).sort((a,b) => b.score - a.score || a.index - b.index)
  if (!context) return ranked
  // Diversity Reranking：贪心重排队列，同歌手每多占一位扣 0.6，
  // 首选不受影响（已选集合为空时惩罚为 0）。
  const diversified = []
  const selectedArtists = new Map()
  const pool = [...ranked]
  while (pool.length) {
    let bestIndex = 0, bestScore = -Infinity
    for (let i = 0; i < pool.length; i++) {
      const penalty = (selectedArtists.get(normalizeMusicSearchText(pool[i].track.artist)) ?? 0) * 0.6
      const effective = pool[i].score - penalty
      if (effective > bestScore) { bestScore = effective; bestIndex = i; pool[i].diversityPenalty = penalty }
    }
    const [picked] = pool.splice(bestIndex, 1)
    if (picked.diversityPenalty) {
      picked.breakdown.diversity = -picked.diversityPenalty
      picked.evidence.scoreBreakdown = picked.breakdown
    }
    const key = normalizeMusicSearchText(picked.track.artist)
    selectedArtists.set(key, (selectedArtists.get(key) ?? 0) + 1)
    diversified.push(picked)
  }
  // Exploration：seed 确定性触发（默认 10%），只在已过滤候选里把
  // Top3 之外的最高分提到首位；硬约束/负向过滤已在前面生效。
  const rate = context.exploration_policy?.rate
  const seed = context.exploration_policy?.seed
  if (diversified.length > 3 && Number.isFinite(rate) && rate > 0 && seed != null
    && seededRandom(`explore:${seed}`)() < rate) {
    const [explored] = diversified.splice(3, 1)
    explored.evidence.exploration = true
    explored.evidence.reasons = [...explored.evidence.reasons, '探索推荐：按种子确定性抽取非头部候选']
    diversified.unshift(explored)
  }
  return diversified
}
