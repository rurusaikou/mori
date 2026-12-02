import { createAgentLlm } from '../shared/agent-llm.mjs'
import { loadMoriPersona } from '../persona/persona-loader.mjs'
import { createUnifiedMoriAgent } from '../runtime/unified-runtime.mjs'
import { UNIFIED_CONVERSATION_CASES } from './conversation-cases.mjs'
import { evaluateConversationCase } from './conversation-evaluator.mjs'

const agent = createUnifiedMoriAgent(createAgentLlm(), {
  // library 模式只生成动作计划，不访问真实 Spotify；否则无法评测音乐动作。
  musicSearchMode: 'library',
  persona: await loadMoriPersona(),
  logSource: 'debug',
})

const results = []
for (const testCase of UNIFIED_CONVERSATION_CASES) {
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
  if (failed.length) process.exitCode = 1
}
