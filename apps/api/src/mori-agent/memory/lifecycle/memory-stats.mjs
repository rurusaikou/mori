/**
 * Phase 5 可观测性汇总（设计 §14）：把能从 DB/日志直接算出的
 * 记忆指标收敛成一个纯函数 + repository.memoryStats 查询。
 * 口径如实标注、分母为 0 时比率为 null，不编造未测量数值：
 * - candidateBacklog：status=candidate 存量（待用户确认积压）。
 * - confirmationRate：confirmed / (confirmed + rejected)，
 *   只算已裁决记录，candidate/archived 不进分母。
 * - archiveRate：archived / 全部记录（TTL 清理占比）。
 * - jobFailureRate：failed / (completed + failed) 终态任务。
 * - gateSkipRate / recallHitRate / cacheHitRate：来自日志计数
 *   入参（ingestion_gate_skipped、search matchCount>0、
 *   music_knowledge cache_hit/miss），无日志入参时为 null。
 */

function rate(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null
  return numerator / denominator
}

export function summarizeMemoryStats({
  statusCounts = {}, kindCounts = {}, jobCounts = {}, tombstoneCount = 0,
  profileVersion = null, conversationCount = 0, listeningEventCount = 0,
  recommendationEventCount = 0, gate = null, recall = null, cache = null,
} = {}) {
  const count = (map, key) => Number(map?.[key]) || 0
  const total = Object.values(statusCounts).reduce((sum, value) => sum + (Number(value) || 0), 0)
  const confirmed = count(statusCounts, 'confirmed')
  const rejected = count(statusCounts, 'rejected')
  return {
    totalMemories: total,
    statusCounts,
    kindCounts,
    candidateBacklog: count(statusCounts, 'candidate'),
    confirmedCount: confirmed,
    confirmationRate: rate(confirmed, confirmed + rejected),
    archiveRate: rate(count(statusCounts, 'archived'), total),
    tombstoneCount,
    profileVersion,
    conversationCount,
    listeningEventCount,
    recommendationEventCount,
    jobs: {
      ...jobCounts,
      failureRate: rate(count(jobCounts, 'failed'), count(jobCounts, 'completed') + count(jobCounts, 'failed')),
    },
    gateSkipRate: gate ? rate(gate.skipped, gate.skipped + gate.passed) : null,
    recallHitRate: recall ? rate(recall.hits, recall.searches) : null,
    semanticCacheHitRate: cache ? rate(cache.hits, cache.hits + cache.misses) : null,
  }
}
