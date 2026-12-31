/**
 * Phase 2 Recommendation Context Provider（设计 v1.0 §8.2，ADR-002/003）。
 *
 * 推荐引擎留 Extension，长期记忆留服务端：服务端只经 action payload
 * 下发当前请求需要的结构化上下文，不同步整个记忆库。Extension 回传
 * 决策与播放结果（recommendation_events / listening_events）。
 *
 * 数据权限：preferences/negative_preferences 只含 confirmed 事实
 * （candidate 三重隔离不变）；behaviorSignals 是行为统计信号，
 * 只参与排序、不作偏好断言（ADR-004）；taste_profile 是派生分布，
 * 特征覆盖不足时 degraded=true 明示降级（ADR-008，特征来源为
 * MeloData 缓存，见 taste-distribution.mjs 核实记录）。
 */
import { createHash } from 'node:crypto'
import { aggregateBehaviorSignals } from '../../memory/profile/behavior-signals.mjs'
import { deriveTasteProfile, normalizeIsrc } from '../../memory/profile/taste-distribution.mjs'
import { deriveSceneSignal, memoryScene, normalizeSceneName } from '../../memory/retrieval/scene-signal.mjs'

export const EXPLORATION_RATE = 0.1

export function recommendationContextEnabled(env = process.env) {
  const value = String(env?.MORI_RECOMMENDATION_CONTEXT ?? '').trim().toLowerCase()
  return !['off', '0', 'false'].includes(value)
}

/** confirmed 事实 -> 结构化偏好条目。candidate/rejected/deleted 一律不下发。 */
export function preferencesFromFacts(facts) {
  const preferences = []
  const negativePreferences = []
  for (const fact of facts ?? []) {
    if (fact?.status !== 'confirmed') continue
    // Phase 3：Personal Profile/Moment/Association 默认不参与推荐
    // 排序（设计 4.1/6.4），即使混入 facts 也在此隔离；无 kind
    // 的旧调用方数据按 preference 处理保持兼容。
    if (fact.kind && fact.kind !== 'preference') continue
    const tags = fact.tags ?? []
    const dimension = tags.find((tag) => tag.startsWith('dimension:'))?.slice('dimension:'.length) ?? null
    const attribute = tags.find((tag) => tag.startsWith('attribute:'))?.slice('attribute:'.length) ?? null
    const negative = tags.includes('dislike')
    let entry = null
    if (dimension === 'track' && (fact.track?.uri || attribute)) {
      entry = { kind: 'track', uri: fact.track?.uri ?? attribute, title: fact.track?.title ?? null, artist: fact.track?.artist ?? null }
    } else if (dimension === 'artist' && (attribute || fact.track?.artist)) {
      entry = { kind: 'artist', artist: attribute ?? fact.track.artist }
    } else if (dimension && attribute) {
      // genre/mood 等维度先结构化下发留痕，Extension 排序暂不消费，
      // 不为它们堆语义匹配规则。
      entry = { kind: dimension, value: attribute }
    }
    // Phase 4：情境偏好带 scene 下发，当前场景集合随契约同行，
    // Extension 只在场景命中时消费（服务端不预过滤，消费侧裁决
    // 可观测且与 Context Gate 同口径）。
    if (entry) {
      const scene = memoryScene(fact)
      ;(negative ? negativePreferences : preferences).push(scene ? { ...entry, scene } : entry)
    }
  }
  return { preferences, negativePreferences }
}

export function buildRecommendationContext({ constraints = null, facts = [], signals = null, taste = null, recentTracks = [], seed = null, scenes = [] } = {}) {
  const { preferences, negativePreferences } = preferencesFromFacts(facts)
  const featureMeans = {}
  for (const [key, distribution] of Object.entries(taste?.featureDistributions ?? {})) {
    if (Number.isFinite(distribution?.mean)) featureMeans[key] = distribution.mean
  }
  const currentScenes = [...new Set((scenes ?? []).map(normalizeSceneName).filter(Boolean))]
  return {
    constraints: constraints ?? {},
    // Phase 4 当前场景集合（结构化派生）；preferences 条目带 scene
    // 时仅当 scene ∈ scenes 才参与排序，无 scene 为全局偏好。
    scenes: currentScenes,
    preferences,
    negative_preferences: negativePreferences,
    taste_profile: {
      artist_distribution: taste?.artistDistribution ?? [],
      feature_means: featureMeans,
      feature_coverage: taste?.featureCoverage ?? 0,
      degraded: taste?.degraded ?? true,
      sample_size: taste?.sampleSize ?? 0,
      recent_changes: taste?.recentChanges ?? [],
      // 行为信号嵌在 taste_profile 下保持 §8.2 契约形状；它与偏好
      // 断言分权，只供排序加权。
      behavior_signals: {
        tracks: (signals?.tracks ?? []).map(({ uri, score }) => ({ uri, score })),
        artists: (signals?.artists ?? []).map(({ artist, score }) => ({ artist, score })),
      },
    },
    recent_tracks: recentTracks,
    exploration_policy: { rate: EXPLORATION_RATE, seed },
  }
}

/**
 * 从 repository 组装上下文并确定 profile_version。指纹只由输入数据
 * 决定（confirmed 事实 id、事件数与最新事件、特征覆盖），同一批
 * 数据重复下发版本不变；新事件/新确认事实使指纹变化、版本递增。
 */
export async function loadRecommendationContext({ repository, userId, constraints = null, seed = null, featureStore = null, now = Date.now(), timeZone = 'UTC', explicitScene = null }) {
  const [facts, events] = await Promise.all([
    typeof repository.listActiveMusicFacts === 'function'
      ? repository.listActiveMusicFacts({ userId, limit: 50 }) : Promise.resolve([]),
    typeof repository.listListeningEvents === 'function'
      ? repository.listListeningEvents({ userId, since: new Date(now - 180 * 86_400_000).toISOString(), limit: 1000 }) : Promise.resolve([]),
  ])
  const confirmed = (facts ?? []).filter((fact) => fact.status === 'confirmed')
  const featuresByIsrc = {}
  if (featureStore?.get) {
    for (const event of events ?? []) {
      const isrc = normalizeIsrc(event.track?.isrc)
      if (isrc && !(isrc in featuresByIsrc)) {
        const features = featureStore.get(isrc)
        if (features) featuresByIsrc[isrc] = features
      }
    }
  }
  const signals = aggregateBehaviorSignals(events, { now })
  const taste = deriveTasteProfile(events, { featuresByIsrc, now })
  const recentTracks = []
  const seen = new Set()
  for (const event of events ?? []) {
    if (!['started', 'completed'].includes(event.type) || !event.track?.uri || seen.has(event.track.uri)) continue
    seen.add(event.track.uri)
    recentTracks.push({ uri: event.track.uri, title: event.track.title, artist: event.track.artist, occurredAt: event.occurredAt })
    if (recentTracks.length >= 10) break
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({
    facts: confirmed.map((fact) => fact.id).sort(),
    eventCount: events?.length ?? 0,
    latestEventId: events?.[0]?.eventId ?? null,
    featureCoverage: taste.featureCoverage,
  })).digest('hex')
  let profileVersion = null
  if (typeof repository.getOrUpdateProfileSnapshot === 'function') {
    const snapshot = await repository.getOrUpdateProfileSnapshot({
      userId, fingerprint,
      profile: { taste, signalSampleSize: signals.sampleSize, kindCounts: signals.kindCounts },
    })
    profileVersion = snapshot?.version ?? null
  }
  const sceneSignal = deriveSceneSignal({ now, timeZone, sessionConstraints: constraints, explicitScene })
  return {
    context: buildRecommendationContext({ constraints, facts: confirmed, signals, taste, recentTracks, seed, scenes: sceneSignal.scenes }),
    profileVersion,
    summary: {
      preferenceCount: confirmed.length,
      contextualPreferenceCount: confirmed.filter((fact) => memoryScene(fact)).length,
      scenes: sceneSignal.scenes,
      sceneSources: sceneSignal.sources,
      eventSampleSize: signals.sampleSize,
      featureCoverage: taste.featureCoverage,
      degraded: taste.degraded,
    },
  }
}
