/**
 * 作用：组合 Mori API 的 HTTP 边界、路由和音乐画像服务。
 * 输入：/logs、/music-profile 请求及服务端环境变量。
 * 输出：监听 localhost 的受 Origin 和请求体大小限制的 JSON API。
 */
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { isAllowedOrigin, json } from './http.mjs'
import { logError, logInfo } from './logging.mjs'
import { enableServerLogRetention } from './mori-agent/infrastructure/logger.mjs'
import { handleLogsRoute } from './routes/logs.mjs'
import { createMusicProfileRoute, createCachedMusicFeaturesRoute } from './routes/music-profile.mjs'
import { createCapabilityRegistry } from './mori-agent/agent/decision/capability-registry.mjs'
import { createCapabilityRoutes } from './routes/capabilities.mjs'
import { createAgentRoutes } from './routes/agent.mjs'
import { createCapabilityLlm } from './mori-agent/infrastructure/llm.mjs'
import { createAgentLlm } from './mori-agent/infrastructure/agent-llm.mjs'
import { createMoriAgent } from './mori-agent/agent/runtime/index.mjs'
import { createFeatureStore } from './services/feature-store.mjs'
import { createMusicProfileService } from './services/music-profile.mjs'
import { createMusicPortraitService } from './services/music-portrait.mjs'
import { createEmbeddingProvider } from './mori-agent/memory/repository/embedding-provider.mjs'
import { createPostgresMemoryRepository } from './mori-agent/memory/repository/postgres-repository.mjs'
import { createMemoryRoutes } from './routes/memory.mjs'
import { createMemoryCapability } from './mori-agent/memory/extraction/memory.service.mjs'
import { createSongUnderstandingAgent } from './mori-agent/music/knowledge/song-understanding-agent.mjs'
import { createSongEvidenceProviders } from './mori-agent/music/providers/providers.mjs'
import { createMusicKnowledgeProviders, musicKnowledgeProviderAvailability } from './mori-agent/music/providers/providers.mjs'
import { createMusicKnowledgeLookup } from './mori-agent/music/knowledge/music-knowledge-lookup.mjs'
import { createTrackInsightRepository } from './mori-agent/music/knowledge/insight-repository.mjs'
import { createPostTurnMemoryProcessor } from './mori-agent/memory/lifecycle/post-turn-processor.mjs'
import { createMemoryConsolidation, resolveCandidateTtlDays } from './mori-agent/memory/lifecycle/consolidation.mjs'
import { createThreadHistory } from './mori-agent/memory/archive/thread-history.mjs'
import { createDurablePostTurnProcessor, createMemoryJobRunner, memoryJobsEnabled, postTurnJobHandler } from './mori-agent/memory/lifecycle/memory-jobs.mjs'
import { createMemoryMaintenance, memoryMaintenanceEnabled } from './mori-agent/memory/lifecycle/memory-maintenance.mjs'
import { loadRecommendationContext } from './mori-agent/music/recommendation/recommendation-context.mjs'

const port = Number(process.env.MORI_API_PORT || 3211)
const dataDirectory = fileURLToPath(new URL('../data/', import.meta.url))
const featureStore = await createFeatureStore(dataDirectory)
const generateMusicPortrait = createMusicPortraitService({ logInfo, logError })
const analyzeMusicProfile = createMusicProfileService({
  featureStore,
  logInfo,
  generateMusicPortrait,
  melodataBaseUrl: process.env.MELODATA_BASE_URL?.trim(),
})
const handleCachedMusicFeaturesRoute = createCachedMusicFeaturesRoute(featureStore)
const handleMusicProfileRoute = createMusicProfileRoute(analyzeMusicProfile)
const handleCapabilityRequest = createCapabilityRoutes(createCapabilityRegistry())
const structuredLlm = createCapabilityLlm()
const conversationLlm = createAgentLlm()
const memoryEmbedding = createEmbeddingProvider({ env: process.env })
const memoryRepository = await createPostgresMemoryRepository({
  connectionString: process.env.MORI_MEMORY_DATABASE_URL?.trim(),
  embeddingProvider: memoryEmbedding,
  logInfo,
  logError,
})
// V0.1 暂无账号系统；开发身份必须由服务端环境变量固定，不能相信 Extension 请求体。
const memoryUserId = process.env.MORI_MEMORY_USER_ID?.trim() || (memoryRepository.available ? 'mori-local-user' : null)
const threadSaver = await memoryRepository.createThreadSaver?.()
// 记忆链路状态必须在启动日志一眼可见：静默回退到 LOCAL_MEMORY 是此前
// “记忆没实现”的直接原因（DB 未配置或 userId 缺失时每轮零召回且无提示）。
logInfo('memory', 'chain_status', {
  repositoryAvailable: memoryRepository.available,
  threadBackend: threadSaver ? 'PostgresSaver' : 'MemorySaver',
  backend: memoryRepository.backend ?? null,
  unavailableReason: memoryRepository.available ? null : (memoryRepository.reason ?? 'unknown'),
  memoryUserId,
  embeddingConfigured: Boolean(memoryEmbedding),
  postTurnExtraction: Boolean(memoryRepository.available && memoryUserId),
})
const memoryCandidateCapability = createMemoryCapability(structuredLlm)
const directPostTurnProcessor = createPostTurnMemoryProcessor({
  extractor: (input) => memoryCandidateCapability.execute(input),
  repository: memoryRepository,
  userId: memoryUserId,
  logInfo,
  logError,
})
const memoryConsolidation = createMemoryConsolidation({
  candidateTtlDays: resolveCandidateTtlDays(),
  repository: memoryRepository, userId: memoryUserId,
  extractor: (input) => memoryCandidateCapability.execute(input), logInfo, logError,
})
// M7 Durable Memory Jobs：post-turn 抽取与巩固经持久化队列调度，
// 启动恢复崩溃遗留任务；MORI_MEMORY_JOBS=off 回滚直通。
// 用户确认/拒绝/修改/删除不经队列，routes 直达 repository 立即生效。
// Phase 5 长期维护：candidate TTL 归档 + Taste/摘要/画像快照定期
// 重算（指纹不变不写新版本），经 memory_jobs 调度不抢主链。
const memoryMaintenance = createMemoryMaintenance({
  repository: memoryRepository, userId: memoryUserId,
  candidateTtlDays: resolveCandidateTtlDays(),
  refreshProfileSnapshot: () => loadRecommendationContext({ repository: memoryRepository, userId: memoryUserId, featureStore }),
  logInfo, logError,
})
const memoryJobRunner = createMemoryJobRunner({
  repository: memoryRepository,
  userId: memoryUserId,
  handlers: {
    post_turn_extraction: postTurnJobHandler(directPostTurnProcessor),
    consolidation: () => memoryConsolidation.runOnce(),
    memory_maintenance: () => memoryMaintenance.runOnce(),
  },
  batchSize: Number(process.env.MORI_MEMORY_JOB_BATCH_SIZE) || 1,
  maxWaitMs: Number(process.env.MORI_MEMORY_JOB_MAX_WAIT_MS) || 60_000,
  logInfo,
  logError,
})
const postTurnMemoryProcessor = createDurablePostTurnProcessor({
  processor: directPostTurnProcessor, runner: memoryJobRunner, enabled: memoryJobsEnabled(),
})
async function scheduleConsolidation() {
  if (!memoryJobsEnabled()) return memoryConsolidation.runOnce()
  const bucket = new Date().toISOString().slice(0, 13)
  await memoryJobRunner.enqueue({ jobType: 'consolidation', sourceRefs: {}, idempotencyKey: `consolidation:${bucket}` })
  return memoryJobRunner.maybeFlush('manual')
}
async function scheduleMaintenance() {
  if (!memoryMaintenanceEnabled()) return { ran: false, reason: 'disabled' }
  if (!memoryJobsEnabled()) return memoryMaintenance.runOnce()
  const bucket = new Date().toISOString().slice(0, 13)
  await memoryJobRunner.enqueue({ jobType: 'memory_maintenance', sourceRefs: {}, idempotencyKey: `memory_maintenance:${bucket}` })
  return memoryJobRunner.maybeFlush('manual')
}
if (memoryRepository.available && memoryUserId) {
  void (async () => {
    if (memoryJobsEnabled()) {
      await memoryJobRunner.recover().catch(() => undefined)
      await memoryJobRunner.runDue().catch(() => undefined)
    }
    await scheduleConsolidation().catch(() => undefined)
    await scheduleMaintenance().catch(() => undefined)
  })()
  setInterval(() => void scheduleConsolidation().catch(() => undefined), 6 * 60 * 60 * 1000).unref()
  setInterval(() => void scheduleMaintenance().catch(() => undefined), 6 * 60 * 60 * 1000).unref()
}
const trackInsightRepository = createTrackInsightRepository()
const songUnderstandingAgent = createSongUnderstandingAgent({
  llm: structuredLlm,
  resolveFeatures: (isrc) => featureStore.get(isrc),
  providers: createSongEvidenceProviders(),
  repository: trackInsightRepository,
  logInfo,
  logError,
})
const musicKnowledgeProviders = createMusicKnowledgeProviders()
logInfo('music_knowledge', 'provider_availability', { musicKnowledge: musicKnowledgeProviderAvailability(musicKnowledgeProviders) })
const musicKnowledgeLookup = createMusicKnowledgeLookup({
  prefetch: process.env.MORI_TRACK_BACKGROUND_PREFETCH === 'true',
  providers: musicKnowledgeProviders, cache: trackInsightRepository, logInfo, logError,
})
const handleAgentRequest = createAgentRoutes({
  threads: createThreadHistory(threadSaver), musicKnowledgeLookup,
  productAgent: createMoriAgent(structuredLlm, { agentLlm: conversationLlm, musicSearchMode: 'library', musicToolSchemaMode: process.env.MORI_MUSIC_TOOL_SCHEMA_MODE === 'legacy' ? 'legacy' : process.env.MORI_MUSIC_TOOL_SCHEMA_MODE === 'compact' ? 'compact' : 'flat', memoryRepository, memoryUserId, songUnderstandingAgent, musicKnowledgeLookup }),
  playgroundAgent: createMoriAgent(structuredLlm, { agentLlm: conversationLlm, logSource: 'debug' }),
  memoryRepository,
  memoryUserId,
  postTurnMemoryProcessor,
  featureStore,
})
const handleMemoryRequest = createMemoryRoutes({ repository: memoryRepository, userId: memoryUserId })

createServer(async (request, response) => {
  const isDevelopmentAgentRoute = request.url?.startsWith('/agent-playground') || request.url === '/agent/playground/run'
  // Playground is a same-origin development surface. The formal /agent/run endpoint deliberately
  // continues through the extension Origin check below.
  if (isDevelopmentAgentRoute && await handleAgentRequest(request, response)) return
  // Capability Lab is a same-origin, development-only surface and performs its own route gating.
  if (await handleCapabilityRequest(request, response)) return
  if (!isAllowedOrigin(request)) { json(request, response, 403, { error: 'Origin is not allowed' }); return }
  if (request.method === 'OPTIONS') { json(request, response, 204, null); return }
  if (request.method === 'GET' && request.url === '/health') {
    json(request, response, 200, { ok: true, memory: { available: memoryRepository.available, backend: memoryRepository.backend ?? null, userIdConfigured: Boolean(memoryUserId), embeddingConfigured: Boolean(memoryEmbedding) } })
    return
  }
  if (await handleAgentRequest(request, response)) return
  if (await handleMemoryRequest(request, response)) return
  if (request.method === 'POST' && request.url === '/logs') { await handleLogsRoute(request, response); return }
  if (request.method === 'POST' && request.url === '/music-features') { await handleCachedMusicFeaturesRoute(request, response); return }
  if (request.method === 'POST' && request.url === '/music-profile') { await handleMusicProfileRoute(request, response); return }
  json(request, response, 404, { error: 'Not found' })
}).listen(port, '127.0.0.1', () => {
  enableServerLogRetention()
  logInfo('server', 'listening', { url: `http://127.0.0.1:${port}`, cachedFeatures: featureStore.size })
})
