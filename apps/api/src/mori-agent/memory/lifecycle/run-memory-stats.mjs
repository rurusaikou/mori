/**
 * Phase 5 可观测性脚本：`pnpm memory:stats`。
 * 连 MORI_MEMORY_DATABASE_URL 读 DB 侧计数并输出汇总 JSON；
 * 未配置 DB 时如实输出 available:false，不编造指标。
 * gate/召回/语义缓存命中率来自运行日志计数，不在此脚本伪造，
 * 口径见 memory-stats.mjs（summarizeMemoryStats 入参）。
 */
import { createPostgresMemoryRepository } from '../repository/postgres-repository.mjs'
import { summarizeMemoryStats } from './memory-stats.mjs'

const repository = await createPostgresMemoryRepository({
  connectionString: process.env.MORI_MEMORY_DATABASE_URL?.trim(),
  initializeSchema: false,
})
try {
  if (!repository.available) {
    console.log(JSON.stringify({ type: 'memory_stats', available: false, reason: repository.reason ?? 'unavailable' }, null, 2))
  } else {
    const userId = process.env.MORI_MEMORY_USER_ID?.trim() || 'mori-local-user'
    const raw = await repository.memoryStats({ userId })
    console.log(JSON.stringify({ type: 'memory_stats', available: true, userId, ...summarizeMemoryStats(raw) }, null, 2))
  }
} catch (error) {
  // 旧库缺表与“数量为零”性质不同，不在排障路径自动执行迁移。
  const missingSchema = ['42P01', '42703'].includes(error?.code)
  console.error(JSON.stringify({ type: 'memory_stats', available: false,
    reason: missingSchema ? 'schema_not_ready' : 'query_failed', code: error?.code ?? null }))
  process.exitCode = 1
} finally {
  await repository.close?.()
}
