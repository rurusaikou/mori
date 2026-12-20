import { matchesMusicTarget, normalizeMusicSearchText, exactSearchMatches, musicQueryVariants } from '../catalog/music-search-ranking.mjs'
const keys = ['bpm','energy','danceability','valence','acousticness','instrumentalness']
const valid = (key, value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= (key === 'bpm' ? 300 : 1)
export function eligibleTracks(tracks, excluded = []) {
  const blocked = new Set(excluded)
  return [...new Map(tracks.filter((t) => t?.uri && t.title?.trim() && t.artist?.trim() && t.isPlayable !== false && !blocked.has(t.uri)).map((t) => [t.uri,t])).values()]
}
export async function resolveSearchCandidates({ library, search, query, target, excluded = [] }) {
  const local = exactSearchMatches(eligibleTracks(library, excluded), query, target).map((t) => ({ ...t, catalogSource: 'user_library' }))
  if (local.length) return local.slice(0, 50)
  const variants = musicQueryVariants(query, target)
  if (!variants.length) return []
  const remote = await Promise.allSettled(variants.map((q) => search(q)))
  if (remote.every((r) => r.status === 'rejected')) throw remote[0].reason
  return exactSearchMatches(eligibleTracks(remote.flatMap((r) => r.status === 'fulfilled' ? r.value : []), excluded), query, target).slice(0,50).map((t) => ({ ...t, catalogSource: 'spotify_search' }))
}
/** Rank only observed metadata/features. Missing measurements are not filled by a model. */
export function rankRecommendations({ candidates, library, featuresByIsrc = {}, profile = null, conditions = null, excluded = [], preferred = [] }) {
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
    if (conditions?.target) reasons.push('歌曲元数据符合本轮明确目录约束')
    if (matchedFeatures.some((f) => f.source === 'REQUEST')) reasons.push('按已有歌曲特征与本轮目标的距离排序')
    if (matchedFeatures.some((f) => f.source === 'USER_PROFILE')) reasons.push('按已有歌曲特征与个人曲库画像的距离排序')
    if (missingFeatures.length) reasons.push('部分本轮期望特征没有真实测量值，不能确认匹配')
    if (!reasons.length) reasons.push('来自符合条件的可播放候选，暂无个性化特征依据')
    return { track, score, index, evidence: { method: track.catalogSource === 'spotify_search' ? 'CATALOG_RANKING' : 'LIBRARY_RANKING', source: track.catalogSource === 'spotify_search' ? 'spotify_search' : 'user_library', candidateCount: tracks.length, reasons, missingFeatures, matchedFeatures } }
  }).sort((a,b) => b.score - a.score || a.index - b.index)
}
