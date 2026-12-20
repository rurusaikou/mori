import { capabilityStage, capabilityObservation } from './logger.mjs'
const promptChars = messages => messages.reduce((sum, message) => sum + String(message.content ?? '').length, 0)
const estimateTokens = chars => Math.ceil(Number(chars || 0) / 4)
export async function runUnifiedModelAttempt({ agentLlm, request, onStreamEvent, logRun, phase }) {
  logRun.modelCalls = (logRun.modelCalls ?? 0) + 1
  const startedAt = Date.now()
  let firstDeltaAt = null
  const chunks = []
  const forwardedChunks = []
  const holdForMusicFactCheck = true
  const streamHoldReason = 'PUBLIC_OUTPUT_VALIDATION'
  const requestPromptChars = promptChars(request.messages)
  const toolSchemaChars = JSON.stringify(request.tools).length
  capabilityStage(logRun, 'agent_unified_model_started', {
    phase, modelCalls: logRun.modelCalls, messageCount: request.messages.length,
    promptChars: requestPromptChars, toolSchemaChars, estimatedPromptTokens: estimateTokens(requestPromptChars + toolSchemaChars),
    toolCount: request.tools.length, maxTokens: request.maxTokens,
  })
  if (logRun.observabilityMode === 'TRACE') {
    const requestSnapshot = typeof agentLlm.requestSnapshot === 'function'
      ? agentLlm.requestSnapshot(request)
      : { apiStyle: 'injected_transport', endpoint: null, body: { messages: request.messages, tools: request.tools, toolChoice: request.toolChoice, maxTokens: request.maxTokens } }
    capabilityObservation(logRun, 'TRACE', 'agent_model_request_snapshot', { phase, modelCall: logRun.modelCalls, request: requestSnapshot })
  }
  let response
  try {
    response = typeof agentLlm.stream === 'function' && onStreamEvent
      ? await agentLlm.stream(request, (event) => {
        if (event.type !== 'text_delta') return
        // 空白增量不是用户可见首字，不能用于 TTFT；仍保留在累计内容中，
        // 让最终 Decision Contract 判断它是否只是一个空回复。
        if (firstDeltaAt === null && event.delta.trim()) {
          firstDeltaAt = Date.now()
          capabilityStage(logRun, 'agent_unified_first_delta', { phase, ttftMs: firstDeltaAt - startedAt })
        }
        chunks.push(event.delta)

      })
      : await agentLlm(request)
  } catch (cause) {
    capabilityStage(logRun, 'agent_unified_transport_failed', {
      phase, error: cause instanceof Error ? cause.message : String(cause),
      modelCalls: logRun.modelCalls, messageCount: request.messages.length,
      promptChars: requestPromptChars, toolSchemaChars, estimatedPromptTokens: estimateTokens(requestPromptChars + toolSchemaChars), toolCount: request.tools.length,
      maxTokens: request.maxTokens, modelLatencyMs: Date.now() - startedAt,
      receivedTextLength: chunks.join('').length,
    })
    throw cause
  }
  const modelLatencyMs = Date.now() - startedAt
  logRun.timings.modelMs = (logRun.timings.modelMs ?? 0) + modelLatencyMs
  capabilityObservation(logRun, 'TRACE', 'agent_model_raw_output', {
    phase, modelCall: logRun.modelCalls,
    raw: { providerProtocol: response.providerProtocol ?? null, providerToolArguments: response.rawToolArguments ?? null, content: response.content ?? '', toolCalls: response.toolCalls ?? [], completion: response.completion ?? null, tokenUsage: response.tokenUsage ?? null, model: response.model ?? null },
    stream: { chunkCount: chunks.length, receivedChars: chunks.join('').length, forwardedChars: forwardedChunks.reduce((sum, chunk) => sum + chunk.length, 0), held: holdForMusicFactCheck, holdReason: streamHoldReason },
  })
  return {
    phase, response, chunks, forwardedChunks,
    userVisibleStreamedChars: forwardedChunks.reduce((sum, chunk) => sum + chunk.length, 0),
    streamHeld: holdForMusicFactCheck,
    streamHoldReason,
    requestPromptChars, toolSchemaChars,
    modelLatencyMs,
    ttftMs: firstDeltaAt === null ? null : firstDeltaAt - startedAt,
  }
}

