/**
 * Phase 2 行为来源权重聚合（设计 v1.0 §8.3 / ADR-004）。
 *
 * 行为统计信号与偏好断言分权：本模块只产出供推荐排序使用的 implicit
 * signals，绝不生成「用户喜欢 X」的偏好断言、不进 LLM 上下文作用户事实。
 * 权重为未校准的初始实验参数，聚合考虑时间衰减与重复曝光递减，
 * 不简单累加（防系统曝光自我强化）。
 *
 * 信号生产者现状（2026-12-30 代码核实）：
 * - user_search_play：action-result 中 SEARCH 成功（用户明确点播）；
 *   Extension UI 主动播放（source=user_selected 的 started）同类。
 * - recommendation_completed / autoplay_completed / paused / quick_skip：
 *   Extension 播放状态跃迁（syncListeningTransition）上报的
 *   completed/paused/skipped + source。skipped 只在位置可确认很短时
 *   才算 quick_skip，否则 kind=skipped 权重 0，不编造「不喜欢」。
 * - favorite / repeat_request / candidate_selected：当前无可靠生产者
 *   （曲库收藏状态不是收藏事件、PREVIOUS 可能是误触、提议接受与普通
 *   推荐请求在 action-result 层不可区分），权重表先行定义，生产者
 *   出现前不产生这类事件，聚合对未知 kind 一律按 unknown 权重 0。
 */
export const BEHAVIOR_WEIGHTS = Object.freeze({
  favorite: 3.0,
  repeat_request: 2.5,
  user_search_play: 2.0,
  candidate_selected: 1.5,
  recommendation_completed: 0.5,
  autoplay_completed: 0.1,
  paused: 0,
  quick_skip: -0.5,
  // 以下为过程/曝光事件，不是偏好信号：
  recommendation_started: 0,
  autoplay_started: 0,
  skipped: 0,
  started: 0,
  completed: 0,
  unknown: 0,
})

export const BEHAVIOR_KINDS = Object.freeze(Object.keys(BEHAVIOR_WEIGHTS))

// 主动快速跳过的位置上限：超过则只能确认「没听完」，不能确认快速拒绝。
export const QUICK_SKIP_MAX_POSITION_MS = 30_000
export const BEHAVIOR_HALF_LIFE_DAYS = 30

/**
 * 把一条 listening event 归类为行为 kind。显式 behaviorKind（服务端
 * action-result 写入时已确定）优先；其余由 type+source+位置确定，
 * 确定不了返回 unknown，不推断。
 */
export function classifyBehavior(event) {
  if (!event || typeof event !== 'object') return 'unknown'
  if (BEHAVIOR_KINDS.includes(event.behaviorKind)) return event.behaviorKind
  const type = event.type ?? event.eventType
  const source = event.source
  if (type === 'paused') return 'paused'
  if (type === 'skipped') {
    const positionMs = Number(event.positionMs)
    return Number.isFinite(positionMs) && positionMs <= QUICK_SKIP_MAX_POSITION_MS ? 'quick_skip' : 'skipped'
  }
  if (type === 'completed') {
    if (source === 'agent_selected') return 'recommendation_completed'
    if (source === 'autoplay') return 'autoplay_completed'
    // user_selected 的正信号已在 started 计入，completed 不重复计分。
    if (source === 'user_selected') return 'completed'
    return 'unknown'
  }
  if (type === 'started') {
    if (source === 'user_selected') return 'user_search_play'
    if (source === 'agent_selected') return 'recommendation_started'
    if (source === 'autoplay') return 'autoplay_started'
    return 'unknown'
  }
  return 'unknown'
}

/**
 * 纯函数聚合：events -> { tracks, artists, sampleSize, kindCounts }。
 * 每条事件贡献 = 权重 × 时间衰减（半衰期 30 天）× 同曲同 kind 重复
 * 曝光递减（第 n 次 × 1/(1+0.5n)，按时间倒序，最新一次全额）。
 * tracks/artists 只保留非零分条目，按 |score| 降序截断。
 */
export function aggregateBehaviorSignals(events, { now = Date.now(), halfLifeDays = BEHAVIOR_HALF_LIFE_DAYS, limit = 50 } = {}) {
  const kindCounts = {}
  const contributions = []
  for (const event of events ?? []) {
    const uri = event?.track?.uri ?? event?.trackUri
    if (!uri) continue
    const kind = classifyBehavior(event)
    kindCounts[kind] = (kindCounts[kind] ?? 0) + 1
    const weight = BEHAVIOR_WEIGHTS[kind]
    if (!weight) continue
    const occurredAt = Date.parse(event.occurredAt)
    const ageDays = Number.isFinite(occurredAt) ? Math.max(0, (now - occurredAt) / 86_400_000) : 0
    const decay = 0.5 ** (ageDays / halfLifeDays)
    contributions.push({
      uri, kind, value: weight * decay, occurredAt: Number.isFinite(occurredAt) ? occurredAt : now,
      title: event.track?.title ?? event.trackTitle ?? null,
      artist: event.track?.artist ?? event.trackArtist ?? null,
    })
  }
  // 同曲同 kind 重复曝光递减：最新一次全额，越旧的重复贡献越小。
  const repeatIndex = new Map()
  for (const item of [...contributions].sort((a, b) => b.occurredAt - a.occurredAt)) {
    const key = `${item.uri}\u0000${item.kind}`
    const index = repeatIndex.get(key) ?? 0
    repeatIndex.set(key, index + 1)
    item.value *= 1 / (1 + 0.5 * index)
  }
  const tracks = new Map()
  const artists = new Map()
  for (const item of contributions) {
    const track = tracks.get(item.uri) ?? { uri: item.uri, title: item.title, artist: item.artist, score: 0, eventCount: 0, lastAt: 0 }
    track.score += item.value
    track.eventCount += 1
    track.lastAt = Math.max(track.lastAt, item.occurredAt)
    if (!track.title && item.title) track.title = item.title
    if (!track.artist && item.artist) track.artist = item.artist
    tracks.set(item.uri, track)
    if (item.artist) {
      const artist = artists.get(item.artist) ?? { artist: item.artist, score: 0, eventCount: 0, lastAt: 0 }
      artist.score += item.value
      artist.eventCount += 1
      artist.lastAt = Math.max(artist.lastAt, item.occurredAt)
      artists.set(item.artist, artist)
    }
  }
  const finalize = (entries) => entries
    .map((entry) => ({ ...entry, score: round(entry.score) }))
    .filter((entry) => entry.score !== 0)
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || b.lastAt - a.lastAt)
    .slice(0, limit)
  return {
    tracks: finalize([...tracks.values()]),
    artists: finalize([...artists.values()]),
    sampleSize: (events ?? []).length,
    kindCounts,
  }
}

function round(value) { return Math.round(value * 1000) / 1000 }
