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
})
try {
  if (!repository.available) {
    console.log(JSON.stringify({ type: 'memory_stats', available: false, reason: repository.reason ?? 'unavailable' }, null, 2))
  } else {
    const userId = process.env.MORI_MEMORY_USER_ID?.trim() || 'mori-local-user'
    const raw = await repository.memoryStats({ userId })
    console.log(JSON.stringify({ type: 'memory_stats', available: true, userId, ...summarizeMemoryStats(raw) }, null, 2))
  }
} finally {
  await repository.close?.()
}
