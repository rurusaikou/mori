import { createAgentLlm } from '../shared/agent-llm.mjs'
import { loadMoriPersona } from '../persona/persona-loader.mjs'
import { createUnifiedMoriAgent } from '../runtime/unified-runtime.mjs'
import { UNIFIED_CONVERSATION_CASES } from './conversation-cases.mjs'
import { evaluateConversationCase, summarizeEvaluationRun } from './conversation-evaluator.mjs'
import { evaluationPersona, selectedEvaluationCases } from './experiment-variants.mjs'

const evaluationVariant = process.env.MORI_EVAL_VARIANT?.trim() || 'baseline'
const personaMode = process.env.MORI_EVAL_PERSONA_MODE === 'compact' ? 'compact' : 'full'
const schemaMode = process.env.MORI_EVAL_MUSIC_SCHEMA_MODE === 'compact' ? 'compact' : 'legacy'
const fullPersona = await loadMoriPersona()

const agent = createUnifiedMoriAgent(createAgentLlm(), {
  // library 模式只生成动作计划，不访问真实 Spotify；否则无法评测音乐动作。
  musicSearchMode: 'library',
  persona: evaluationPersona(fullPersona, personaMode),
  musicToolSchemaMode: schemaMode,
  logSource: 'debug',
})

const results = []
const evaluationCases = selectedEvaluationCases(UNIFIED_CONVERSATION_CASES)
console.log(JSON.stringify({ type: 'evaluation_configuration', variant: evaluationVariant, personaMode, schemaMode, caseCount: evaluationCases.length, model: process.env.MORI_LLM_MODEL ?? null }))
for (const testCase of evaluationCases) {
  const result = await agent.execute(testCase.input)
  if (!result.success && /fetch failed|ECONNREFUSED|ENOTFOUND/u.test(result.error ?? '')) {
    console.error(`Unified conversation evaluation aborted: model endpoint unavailable (${result.error})`)
    process.exitCode = 2
    break
  }
  const evaluation = evaluateConversationCase(testCase, result)
  results.push(evaluation)
  console.log(JSON.stringify({ ...evaluation, model: result.meta?.model, modelCalls: result.meta?.modelCalls ?? null, latencyMs: result.meta?.latency }))
}

if (results.length) {
  const failed = results.filter((result) => !result.passed)
  console.log(`Unified conversation evaluation: ${results.length - failed.length}/${results.length} passed`)
  console.log(JSON.stringify({ type: 'evaluation_summary', ...summarizeEvaluationRun(results, evaluationVariant) }))
  if (failed.length) process.exitCode = 1
}
