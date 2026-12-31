/**
 * Phase 5 长期稳定运行维护任务（设计 v1.0 §5.7/§6.6/§12）：
 * 经 memory_jobs 定期调度（server 启动 + 每 6 小时，幂等键按小时
 * 分桶），不引入新队列。各步幂等、互不阻断：
 * 1. Candidate TTL 清理：超期 candidate 归档（archived）。
 * 2. Taste Profile 定期重算（derived_profile 维度）。
 * 3. 长期摘要定期重算（指纹不变不重写，见 refreshLongTermSummary）。
 * 4. Profile Snapshot 定期刷新：注入的 refreshProfileSnapshot
 *    走 loadRecommendationContext，指纹不变不递增 profile_version。
 * 单步失败只记日志不拖垮其余步骤；全部失败才抛错进 jobs 重试
 * （多半是 DB 不可用，整任务重试才有意义）。
 */
import { resolveCandidateTtlDays } from './consolidation.mjs'

export function memoryMaintenanceEnabled(env = process.env) {
  const value = String(env?.MORI_MEMORY_MAINTENANCE ?? '').trim().toLowerCase()
  return !['off', '0', 'false'].includes(value)
}

export function createMemoryMaintenance({
  repository, userId, candidateTtlDays = resolveCandidateTtlDays(),
  refreshProfileSnapshot = null, logInfo = () => {}, logError = () => {},
} = {}) {
  return {
    async runOnce() {
      if (!repository?.available || !userId) return { ran: false, reason: 'unavailable' }
      const steps = [
        ['expire_candidates', async () => {
          if (!Number.isSafeInteger(candidateTtlDays) || candidateTtlDays <= 0) return { expired: 0, skipped: 'ttl_disabled' }
          return { expired: await repository.expireCandidates({ userId, days: candidateTtlDays }) }
        }],
        ['refresh_taste_profile', async () => {
          const profile = await repository.refreshTasteProfile({ userId })
          return { tasteDimensionCount: profile?.length ?? 0 }
        }],
        ['refresh_long_term_summary', async () => {
          if (typeof repository.refreshLongTermSummary !== 'function') return { summaryRegenerated: false, skipped: 'unsupported' }
          const summary = await repository.refreshLongTermSummary({ userId })
          return { summaryRegenerated: Boolean(summary?.regenerated), summaryPresent: Boolean(summary) }
        }],
        ['refresh_profile_snapshot', async () => {
          if (typeof refreshProfileSnapshot !== 'function') return { profileVersion: null, skipped: 'unsupported' }
          const loaded = await refreshProfileSnapshot()
          return { profileVersion: loaded?.profileVersion ?? null }
        }],
      ]
      const result = { ran: true, expired: 0, tasteDimensionCount: 0, summaryRegenerated: false, profileVersion: null, errors: [] }
      for (const [step, run] of steps) {
        try {
          Object.assign(result, await run())
        } catch (error) {
          result.errors.push(step)
          logError('memory', 'memory_maintenance_step_failed', error, { userId, step })
        }
      }
      if (result.errors.length === steps.length) {
        throw new Error(`memory maintenance failed: ${result.errors.join(',')}`)
      }
      logInfo('memory', 'memory_maintenance_completed', { userId, ...result })
      return result
    },
  }
}
