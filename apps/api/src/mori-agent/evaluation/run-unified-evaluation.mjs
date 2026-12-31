import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MORI_AGENT_PROMPT_VERSION } from '../response/generation/prompts.mjs'
import { recentCapabilityLogs } from '../infrastructure/logger.mjs'
import { createAgentLlm } from '../infrastructure/agent-llm.mjs'
import { loadMoriPersona } from '../persona/persona-loader.mjs'
import { createMoriAgent } from '../agent/runtime/index.mjs'
import { UNIFIED_CONVERSATION_CASES } from './conversation-cases.mjs'
import { evaluateConversationCase, summarizeEvaluationRun } from './conversation-evaluator.mjs'
import { evaluationPersona, selectedEvaluationCases } from './experiment-variants.mjs'

const evaluationVariant = process.env.MORI_EVAL_VARIANT?.trim() || 'baseline'
// 老基线默认仍跑 Unified。显式选 langgraph 才复测正式入口，不受开发服务器配置干扰。
const runtime = process.env.MORI_EVAL_RUNTIME?.trim() || 'unified'
const personaMode = process.env.MORI_EVAL_PERSONA_MODE === 'compact' ? 'compact' : 'full'
const schemaMode = ['compact', 'flat'].includes(process.env.MORI_EVAL_MUSIC_SCHEMA_MODE) ? process.env.MORI_EVAL_MUSIC_SCHEMA_MODE : 'legacy'
const timePlacement = process.env.MORI_EVAL_TIME_PLACEMENT === 'tail' ? 'tail' : 'inline'
const fullPersona = await loadMoriPersona()

const agent = createMoriAgent(createAgentLlm(), {
  runtime,
  // library 模式只生成动作计划，不访问真实 Spotify；否则无法评测音乐动作。
  musicSearchMode: 'library',
  persona: evaluationPersona(fullPersona, personaMode),
  musicToolSchemaMode: schemaMode, timePlacement,
  logSource: 'debug', observabilityMode: 'TRACE',
})

const results = []
const evaluationCases = selectedEvaluationCases(UNIFIED_CONVERSATION_CASES)
// Phase 0（M0）可复现基线：输出必须能回答“哪份代码、什么推理参数跑的”。
// temperature 未在 agent-llm 中设置（用 Provider/Ollama 默认），如实记 null 不编造。
function gitValue(args) {
  try {
    const root = fileURLToPath(new URL('../../../../../', import.meta.url))
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  } catch { return null }
}
const commit = gitValue(['rev-parse', 'HEAD']) || null
const worktreeStatus = gitValue(['status', '--porcelain'])
const commitDirty = worktreeStatus === null ? null : worktreeStatus.length > 0
const inference = {
  model: process.env.MORI_LLM_MODEL ?? null,
  apiStyle: process.env.MORI_LLM_API_STYLE?.trim().toLowerCase() || 'responses',
  reasoningEffort: process.env.MORI_LLM_REASONING_EFFORT?.trim().toLowerCase() || null,
  temperature: null,
  maxTokens: { initial: 500, factRepair: 300, finalResponse: 500 },
  deadlineMs: Number(process.env.MORI_AGENT_DEADLINE_MS) || 25_000,
  timeoutMs: Number(process.env.MORI_LLM_TIMEOUT_MS) || 30_000,
  promptVersion: MORI_AGENT_PROMPT_VERSION,
}
console.log(JSON.stringify({ type: 'evaluation_configuration', variant: evaluationVariant, runtime, personaMode, schemaMode, timePlacement, caseCount: evaluationCases.length, commit, commitDirty, inference, model: inference.model }))
for (const testCase of evaluationCases) {
  const result = await agent.execute(structuredClone(testCase.input), { onStreamEvent: () => {} })
  if (!result.success && /fetch failed|ECONNREFUSED|ENOTFOUND/u.test(result.error ?? '')) {
    console.error(`Unified conversation evaluation aborted: model endpoint unavailable (${result.error})`)
    process.exitCode = 2
    break
  }
  const entries = recentCapabilityLogs().filter((entry) => entry.runId === result.meta?.runId)
  const evaluation = evaluateConversationCase(testCase, result)
  evaluation.runId = result.meta?.runId ?? null
  evaluation.directRoute = entries.find((entry) => entry.stage === 'agent_router_direct')?.kind ?? null
  evaluation.matchedRule = entries.find((entry) => entry.stage === 'agent_router_direct')?.matchedRule ?? null
  evaluation.routerMiss = entries.some((entry) => entry.stage === 'agent_router_miss')
  evaluation.modelOutputs = entries.filter((entry) => entry.stage === 'agent_model_raw_output').map((entry) => ({ phase: entry.phase, content: entry.raw?.content, toolCalls: entry.raw?.toolCalls }))
  evaluation.ttftMs = entries.find((entry) => entry.stage === 'agent_unified_first_delta')?.ttftMs ?? null
  evaluation.postprocessing = entries.filter((entry) => entry.stage === 'agent_response_postprocessing').map((entry) => ({ phase: entry.phase, processors: entry.processors }))
  results.push(evaluation)
  console.log(JSON.stringify({ ...evaluation, model: result.meta?.model, modelCalls: result.meta?.modelCalls ?? null, latencyMs: result.meta?.latency }))
}

if (results.length) {
  const failed = results.filter((result) => !result.passed)
  console.log(`Unified conversation evaluation: ${results.length - failed.length}/${results.length} passed`)
  console.log(JSON.stringify({ type: 'evaluation_summary', commit, commitDirty, inference, ...summarizeEvaluationRun(results, evaluationVariant) }))
  if (failed.length) process.exitCode = 1
}
