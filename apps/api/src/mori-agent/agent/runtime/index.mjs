import { createLangGraphMoriAgent, createUnifiedMoriAgent } from './unified-runtime.mjs'

/**
 * LangGraph 是默认正式 Runtime（router -> context -> companion -> tools 单图，
 * 图只编译一次）。Unified 与之共用同一组节点实现，仅作显式回退对照
 * （MORI_AGENT_RUNTIME=unified）；Graph/Legacy 两套旧 Runtime 已删除。
 * 不做 Runtime 失败后自动重跑，因为那会重复 LLM、Tool 甚至播放计划。
 */
export function createMoriAgent(llm, options = {}) {
  const runtime = options.runtime ?? process.env.MORI_AGENT_RUNTIME ?? 'langgraph'
  if (runtime === 'langgraph') return createLangGraphMoriAgent(options.agentLlm ?? llm, options)
  if (runtime === 'unified') return createUnifiedMoriAgent(options.agentLlm ?? llm, options)
  throw new Error(`不支持的 MORI_AGENT_RUNTIME：${runtime}（可选 langgraph / unified）`)
}

export { createLangGraphMoriAgent, createUnifiedMoriAgent }
