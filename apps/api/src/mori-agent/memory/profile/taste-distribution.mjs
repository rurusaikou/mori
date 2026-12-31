/**
 * Phase 2 Taste 分布派生（设计 v1.0 §4.2 / ADR-008）。
 *
 * Taste 是派生画像：保留分布、样本量、覆盖率、近期变化，不由 LLM
 * 生成自然语言描述，不与普通 Memory Record 混存（既有
 * taste-profile.mjs 的 confirmed facts 聚合保持不变，本模块补
 * 行为/特征分布维度）。
 *
 * Audio Features 来源核实（2026-12-30，代码实锤，非 Spotify API）：
 * 特征来自第三方 MeloData（services/music-profile.mjs 按 ISRC 查
 * /tracks/{isrc}/features），仅在用户触发曲库画像分析时批量获取并
 * 缓存到 apps/api/data/music-features.json（feature-store.mjs）；
 * 推荐链路只读缓存（POST /music-features），从不实时抓取。因此
 * 覆盖率取决于画像分析跑过多少曲库，冷启动/未分析时为 0——Taste
 * 特征维度是增强而非依赖，缺失时降级为歌手分布 + 行为信号，
 * degraded=true 明示，不假定特征可用。
 */
import { aggregateBehaviorSignals, classifyBehavior } from './behavior-signals.mjs'

export const TASTE_FEATURE_KEYS = Object.freeze(['bpm', 'energy', 'danceability', 'valence', 'acousticness', 'instrumentalness'])
const RECENT_WINDOW_MS = 30 * 86_400_000

/**
 * 纯函数派生。输入 listening events（原始事件）与 featuresByIsrc
 * （ISRC 大写无连字符 -> 特征对象，可为空）。同一首歌多次播放只在
 * 特征分布里计一次（分布描述品味，不描述曝光量）；歌手分布按
 * 行为信号分加权（负分歌手不进入正向分布，单独保留在信号层）。
 */
export function deriveTasteProfile(events, { featuresByIsrc = {}, now = Date.now() } = {}) {
  const list = (events ?? []).filter((event) => event?.track?.uri ?? event?.trackUri)
  const signals = aggregateBehaviorSignals(list, { now })

  const positiveArtists = signals.artists.filter((entry) => entry.score > 0)
  const artistTotal = positiveArtists.reduce((sum, entry) => sum + entry.score, 0)
  const artistDistribution = positiveArtists.slice(0, 20).map((entry) => ({
    artist: entry.artist,
    share: artistTotal ? round(entry.score / artistTotal) : 0,
    score: entry.score,
    eventCount: entry.eventCount,
  }))

  // 特征分布：以「有正行为信号的曲目」为样本，避免自动连播曝光污染品味。
  const positiveTracks = signals.tracks.filter((entry) => entry.score > 0)
  const isrcByUri = new Map()
  for (const event of list) {
    const uri = event.track?.uri ?? event.trackUri
    const isrc = normalizeIsrc(event.track?.isrc ?? event.trackIsrc)
    if (uri && isrc && !isrcByUri.has(uri)) isrcByUri.set(uri, isrc)
  }
  const featureSamples = {}
  let tracksWithFeatures = 0
  for (const track of positiveTracks) {
    const features = featuresByIsrc[isrcByUri.get(track.uri) ?? '']
    if (!features) continue
    let counted = false
    for (const key of TASTE_FEATURE_KEYS) {
      const value = features[key]
      if (typeof value !== 'number' || !Number.isFinite(value)) continue
      ;(featureSamples[key] ??= []).push(value)
      counted = true
    }
    if (counted) tracksWithFeatures += 1
  }
  const featureDistributions = {}
  for (const key of TASTE_FEATURE_KEYS) {
    const values = featureSamples[key]
    if (!values?.length) continue
    const sorted = [...values].sort((a, b) => a - b)
    featureDistributions[key] = {
      mean: round(values.reduce((sum, value) => sum + value, 0) / values.length),
      median: round(sorted[Math.floor(sorted.length / 2)]),
      sampleSize: values.length,
      coverage: positiveTracks.length ? round(values.length / positiveTracks.length) : 0,
    }
  }
  const featureCoverage = positiveTracks.length ? round(tracksWithFeatures / positiveTracks.length) : 0

  return {
    artistDistribution,
    featureDistributions,
    sampleSize: list.length,
    positiveTrackCount: positiveTracks.length,
    featureCoverage,
    // 特征覆盖不足一半时明示降级：排序只用歌手/行为/元数据维度。
    degraded: featureCoverage < 0.5,
    recentChanges: recentArtistChanges(list, now),
    derivedAt: new Date(now).toISOString(),
  }
}

/** 近 30 天 vs 此前 30 天的歌手正信号份额变化（只报有样本的歌手）。 */
function recentArtistChanges(events, now) {
  const windows = [{ from: now - RECENT_WINDOW_MS, to: now, scores: new Map() },
    { from: now - 2 * RECENT_WINDOW_MS, to: now - RECENT_WINDOW_MS, scores: new Map() }]
  for (const event of events) {
    const occurredAt = Date.parse(event.occurredAt)
    const artist = event.track?.artist ?? event.trackArtist
    if (!artist || !Number.isFinite(occurredAt)) continue
    const window = windows.find((item, index) => occurredAt >= item.from && (index === 0 ? occurredAt <= item.to : occurredAt < item.to))
    if (!window) continue
    const kind = classifyBehavior(event)
    if (!['user_search_play', 'recommendation_completed', 'favorite', 'repeat_request', 'candidate_selected'].includes(kind)) continue
    window.scores.set(artist, (window.scores.get(artist) ?? 0) + 1)
  }
  const share = (window, artist) => {
    const total = [...window.scores.values()].reduce((sum, value) => sum + value, 0)
    return total ? (window.scores.get(artist) ?? 0) / total : 0
  }
  const artists = new Set([...windows[0].scores.keys(), ...windows[1].scores.keys()])
  return [...artists]
    .map((artist) => ({ artist, recentShare: round(share(windows[0], artist)), previousShare: round(share(windows[1], artist)) }))
    .map((entry) => ({ ...entry, delta: round(entry.recentShare - entry.previousShare) }))
    .filter((entry) => entry.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 10)
}

export function normalizeIsrc(value) {
  if (typeof value !== 'string') return null
  const normalized = value.replaceAll('-', '').trim().toUpperCase()
  return /^[A-Z0-9]{12}$/.test(normalized) ? normalized : null
}

function round(value) { return Math.round(value * 1000) / 1000 }
