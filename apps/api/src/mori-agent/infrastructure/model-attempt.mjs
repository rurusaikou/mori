import { capabilityStage, capabilityObservation } from './logger.mjs'
const promptChars = messages => messages.reduce((sum, message) => sum + String(message.content ?? '').length, 0)
const estimateTokens = chars => Math.ceil(Number(chars || 0) / 4)
export async function runUnifiedModelAttempt({ agentLlm, request, onStreamEvent, logRun, phase, validateText }) {
  logRun.modelCalls = (logRun.modelCalls ?? 0) + 1
  const startedAt = Date.now()
  let firstDeltaAt = null
  const chunks = []
  const forwardedChunks = []
  // 真流式：回复文本经句级事实门逐句转发（见 forwardSafeSentences）。
  const holdForMusicFactCheck = false
  const streamHoldReason = null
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
  // 句级事实门：完整句子通过校验才转发；含未核实作品名/播放断言/协议文本的
  // 句子及其后内容扣留，等节点层用校验后的完整回复纠正。普通闲聊句即时流出。
  let pendingText = ''
  let gateBlocked = false
  const forwardSafeSentences = (delta) => {
    if (gateBlocked) return
    pendingText += delta
    let boundary
    while ((boundary = pendingText.search(/[。！？!?\n]/u)) !== -1) {
      const sentence = pendingText.slice(0, boundary + 1)
      if (validateText?.(forwardedChunks.join('') + sentence)) { gateBlocked = true; pendingText = ''; return }
      pendingText = pendingText.slice(boundary + 1)
      forwardedChunks.push(sentence)
      onStreamEvent({ type: 'delta', text: sentence })
    }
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
        if (!holdForMusicFactCheck && onStreamEvent) forwardSafeSentences(event.delta)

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

