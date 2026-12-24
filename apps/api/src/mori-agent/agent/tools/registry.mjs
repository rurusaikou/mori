import { createSearchMusicTool, createRecommendMusicTool, createPlaybackControlTool } from '../../music/index.mjs'
import { createMockMemoryRepository } from '../../memory/repository/mock-repository.mjs'
import { createSearchMemoryTool } from './search-memory.mjs'
import { createGetTrackInsightTool } from './get-track-insight.mjs'

export function createRuntimeTools(state, options, musicSearchMode, context = null) {
  // 正式 Agent 只在 composition root 注入服务端仓储；Playground 才读取 fakeMemory。
  const usesServerMemory = Boolean(options.memoryRepository?.available && options.memoryUserId)
  const repository = usesServerMemory ? options.memoryRepository : createMockMemoryRepository(state.fakeMemory)
  const tools = [
    createSearchMemoryTool(repository, usesServerMemory ? { userId: options.memoryUserId } : undefined),
    createPlaybackControlTool(),
  ]
  // 注入式测试/兼容 Provider 没有 availability 元数据时仍视为可调用；正式 Lookup
  // 总会提供该字段，因此生产环境的 NO_ALLOWED_PROVIDER 可以准确隐藏 Tool。
  const hasKnowledgeLookup = typeof options.musicKnowledgeLookup === 'function'
    && options.musicKnowledgeLookup.availability?.available !== false
  const insightMode = options.trackInsightMode ?? 'evidence'
  const hasTargetEvidence = insightMode === 'evidence' && Boolean(context?.targetTrack && options.songUnderstandingAgent?.readEvidence)
  // legacy 只供隔离测试或显式调用旧歌曲分析能力；正式 Runtime 始终传 evidence。
  // 默认 evidence 可避免调用方漏传配置时意外触发额外的歌曲理解模型。
  const hasLegacyInsight = insightMode === 'legacy' && Boolean(options.songUnderstandingAgent)
  // 依赖对象存在不等于能力可用。没有允许使用的 Provider、也没有当前歌曲证据时，
  // 不向模型暴露一个必然返回 unavailable 的 Tool。
  if (hasKnowledgeLookup || hasTargetEvidence || hasLegacyInsight) tools.push(createGetTrackInsightTool(context, options.songUnderstandingAgent, options.musicKnowledgeLookup, {
    trackInsightMode: insightMode,
    entityLookupAvailable: hasKnowledgeLookup,
  }))
  // 正式音乐 Tool 只返回待 Extension 执行的请求。OAuth 与完整曲库不进入 Agent API。
  if (musicSearchMode === 'library') {
    tools.push(createSearchMusicTool('delegate'))
    tools.push(createRecommendMusicTool())
  } else if (musicSearchMode === 'mock') tools.push(createSearchMusicTool('mock'))
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]))
}

