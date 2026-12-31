/**
 * Phase 5 按类型衰减/生命周期策略统一口径（设计 v1.0 §5.7/§12）。
 *
 * 这里只声明确定性策略常量与纯函数，不做语义判断：
 * - Candidate：TTL 到期归档（archived），不删除、不写 tombstone，
 *   用户日后重提可再成候选；清理走 memory_maintenance 定期任务。
 * - Behavioral Signal：只参与推荐排序，权重按 30 天半衰期衰减
 *   （behavior-signals.mjs 聚合时计算，原始事件不删）。
 * - Confirmed Preference：永不自动删除；召回排序按 180 天半衰期
 *   降权（postgres-repository retrieveRelevant 的 recall_score），
 *   衰减只影响排序不影响存在与使用权限。
 * - Contextual Preference：按场景启用（scene tag），生命周期同
 *   confirmed，不提升为全局、不进 Taste/摘要。
 * - Moment / Music Association：不自动衰减，只用 last_mentioned_at
 *   提及冷却控制主动提及频率（context-gate）。
 * - Summary / Taste Profile / Profile Snapshot：派生数据，来源
 *   变化即失效并由维护任务重算；指纹不变不写新版本。
 * - Deleted / Rejected：tombstone 防后台重新生成，不保留完整内容。
 */

export const RECALL_HALF_LIFE_DAYS = 180
export const BEHAVIOR_HALF_LIFE_DAYS = 30
export const DEFAULT_CANDIDATE_TTL_DAYS = 30

export const MEMORY_LIFECYCLE_POLICY = Object.freeze({
  candidate: { action: 'archive_after_ttl', ttlDays: DEFAULT_CANDIDATE_TTL_DAYS, tombstone: false },
  behavioral_signal: { action: 'decay_weight', halfLifeDays: BEHAVIOR_HALF_LIFE_DAYS, autoDelete: false },
  confirmed_preference: { action: 'keep', recallHalfLifeDays: RECALL_HALF_LIFE_DAYS, autoDelete: false },
  contextual_preference: { action: 'keep_scene_scoped', recallHalfLifeDays: RECALL_HALF_LIFE_DAYS, autoDelete: false },
  moment: { action: 'keep_mention_cooldown', decay: false, autoDelete: false },
  association: { action: 'keep_mention_cooldown', decay: false, autoDelete: false },
  summary: { action: 'regenerate_from_confirmed', derived: true },
  taste_profile: { action: 'regenerate_from_confirmed', derived: true },
  profile_snapshot: { action: 'regenerate_on_fingerprint_change', derived: true },
  deleted: { action: 'tombstone', retainContent: false },
})

/** 半衰期衰减权重：ageDays<=0 为 1，每过一个半衰期减半。 */
export function decayWeight(ageDays, halfLifeDays) {
  if (!Number.isFinite(ageDays) || ageDays <= 0) return 1
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) return 1
  return 0.5 ** (ageDays / halfLifeDays)
}

/** 召回排序衰减（与 SQL recall_score 的 180 天半衰同口径）。 */
export function recallDecay(updatedAt, now = Date.now()) {
  const at = Date.parse(updatedAt)
  if (!Number.isFinite(at)) return 1
  return decayWeight(Math.max(0, (now - at) / 86_400_000), RECALL_HALF_LIFE_DAYS)
}

/** 行为信号衰减（与 behavior-signals 聚合的 30 天半衰同口径）。 */
export function behaviorDecay(occurredAt, now = Date.now()) {
  const at = typeof occurredAt === 'number' ? occurredAt : Date.parse(occurredAt)
  if (!Number.isFinite(at)) return 1
  return decayWeight(Math.max(0, (now - at) / 86_400_000), BEHAVIOR_HALF_LIFE_DAYS)
}

/**
 * 归档/删除/拒绝/ superseded 记录在任何查询面都不得出现。
 * 各 repository 查询以 status 白名单实现（confirmed，或内部路径
 * 显式 candidate）；本函数供测试与调用方做同一口径断言。
 */
export function isQueryableStatus(status, { includeCandidates = false } = {}) {
  return status === 'confirmed' || (includeCandidates && status === 'candidate')
}
