/** A transport failure is distinct from a completed model decision with invalid arguments. */
export class ModelTransportError extends Error {
  constructor(code, message, { upstreamStatus, retryable = false, cause } = {}) {
    super(message, { cause })
    this.code = code
    this.upstreamStatus = upstreamStatus
    this.retryable = retryable
    this.statusCode = code === 'MODEL_TIMEOUT' ? 504 : 502
  }
}

export function createAgentLlm({ fetchImpl = fetch, env = process.env } = {}) {
  // Fetch 与 TRACE 共用同一个构造器。流式选项只在实际使用该协议时插入。
  function build({ messages, tools = [], toolChoice = 'auto', maxTokens = 1200 }, stream) {
    const apiStyle = env.MORI_LLM_API_STYLE?.trim().toLowerCase() || 'responses'
    if (!['responses', 'chat_completions', 'ollama_native'].includes(apiStyle)) throw new Error(`MORI_LLM_API_STYLE 不支持：${apiStyle}`)
    const model = env.MORI_LLM_MODEL?.trim()
    const endpoint = resolveEndpoint(env.MORI_LLM_ENDPOINT?.trim(), apiStyle)
    if (!model || !endpoint) throw new Error('Agent LLM 未配置')
    const params = { model, messages, tools, toolChoice, maxTokens, reasoningEffort: configuredReasoningEffort(env) }
    const native = nativeOllamaRequest(env, endpoint, params, stream)
    if (native) return { apiStyle: 'ollama_native', ...native }
    const body = apiStyle === 'responses' ? responsesBody(params) : chatCompletionsBody(params)
    if (stream) {
      body.stream = true
      if (apiStyle !== 'responses') body.stream_options = { include_usage: true }
    }
    return { apiStyle, endpoint, body }
  }

  async function send(request, onEvent) {
    const { apiStyle, endpoint, body } = build(request, Boolean(onEvent))
    const native = apiStyle === 'ollama_native'
    const headers = { 'Content-Type': 'application/json' }
    if (onEvent) headers.Accept = 'text/event-stream'
    const key = env.MORI_LLM_API_KEY?.trim()
    if (key && env.MORI_LLM_SEND_API_KEY?.trim().toLowerCase() !== 'false') headers.Authorization = `Bearer ${key}`
    const timeout = AbortSignal.timeout(positiveInteger(env.MORI_LLM_TIMEOUT_MS, 30_000))
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
    let response
    try {
      response = await fetchImpl(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal })
      if (!response.ok) {
        const result = await response.json().catch(() => null)
        const message = result?.error?.message ?? result?.error
        throw new ModelTransportError('MODEL_HTTP_ERROR', typeof message === 'string' ? message : `Agent LLM 请求失败（${response.status}）`, {
          upstreamStatus: response.status, retryable: response.status >= 500,
        })
      }
      if (onEvent) {
        if (!response.body) throw new ModelTransportError('MODEL_INCOMPLETE', 'Agent LLM 流响应没有 Body')
        const consume = native ? consumeOllamaStream : apiStyle === 'responses' ? consumeResponsesStream : consumeChatStream
        return await consume(response.body, body.model, onEvent)
      }
      const result = await response.json()
      if (result?.error) throw new ModelTransportError('MODEL_PROVIDER_ERROR', result.error.message ?? result.error)
      const parse = native ? parseOllama : apiStyle === 'responses' ? parseResponses : parseChatCompletions
      return parse(result, body.model)
    } catch (cause) {
      if (request.signal?.aborted) throw request.signal.reason
      if (timeout.aborted || cause?.name === 'TimeoutError') throw new ModelTransportError('MODEL_TIMEOUT', '模型请求超时', { cause })
      if (cause instanceof ModelTransportError) throw cause
      // 收到响应后无法排除已有工具片段，禁止因解码、流中断或参数错误重放。
      const code = cause instanceof SyntaxError ? 'MODEL_DECODE_ERROR' : !response || cause instanceof TypeError ? 'MODEL_NETWORK_ERROR' : 'MODEL_PROTOCOL_ERROR'
      throw new ModelTransportError(code, cause?.message ?? String(cause), { cause, retryable: !response && cause instanceof TypeError })
    }
  }

  const runAgentLlm = request => send(request)
  runAgentLlm.stream = (request, onEvent = () => {}) => send(request, onEvent)
  runAgentLlm.requestSnapshot = (request, stream = false) => {
    const snapshot = build(request, stream)
    return { ...snapshot, endpoint: safeEndpoint(snapshot.endpoint) }
  }
  return runAgentLlm
}

// 对兼容端点只自动切换首轮工具请求。显式 /api/chat 的工具回传也必须使用
// Ollama 对象参数，否则服务端会把 OpenAI 的 JSON 字符串再次当作对象解析。
function nativeOllamaRequest(env, endpoint, { model, messages, tools, toolChoice, maxTokens, reasoningEffort }, stream = false) {
  const url = new URL(endpoint)
  if (url.pathname !== '/api/chat' && (!tools.length || toolChoice !== 'auto' || messages.some(m => m.role === 'tool' || m.toolCalls?.length))) return null
  const mode = env.MORI_AGENT_OLLAMA_NATIVE?.trim().toLowerCase()
  const localOllama = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.port === '11434' && ['/v1/chat/completions','/api/chat'].includes(url.pathname)
  if (url.pathname !== '/api/chat' && (mode === 'false' || (mode !== 'true' && !localOllama))) return null
  url.pathname = '/api/chat'
  const names = new Map()
  const nativeMessages = messages.map(message => {
    if (message.role === 'tool') return { role: 'tool', tool_name: names.get(message.toolCallId), content: message.content }
    if (!message.toolCalls?.length) return chatMessage(message)
    const tool_calls = message.toolCalls.map(call => {
      names.set(call.id, call.name)
      return { function: { name: call.name, arguments: call.arguments } }
    })
    return { role: 'assistant', content: message.content ?? '', tool_calls }
  })
  return { endpoint: url.toString(), body: {
    model, messages: nativeMessages, stream,
    ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) } : {}),
    options: { num_predict: maxTokens },
    ...(reasoningEffort === 'none' ? { think: false } : {}),
  } }
}

// Ollama /api/chat 流式返回 NDJSON：每行一个 chunk，content 增量在 message.content，
// tool_calls 通常随最后一行到达，done=true 的行带 token 统计。
async function consumeOllamaStream(body, fallbackModel, onEvent) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  let model = fallbackModel
  let toolCalls = []
  let final = null
  const consumeLine = (line) => {
    if (!line.trim()) return
    const chunk = JSON.parse(line)
    if (chunk.error) throw new ModelTransportError('MODEL_PROVIDER_ERROR', chunk.error, { retryable: !content && !toolCalls.length && !chunk.message?.tool_calls?.length })
    model = chunk.model || model
    const delta = chunk.message?.content ?? ''
    if (delta) { content += delta; onEvent({ type: 'text_delta', delta }) }
    if (chunk.message?.tool_calls?.length) toolCalls = chunk.message.tool_calls
    if (chunk.done) final = chunk
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done })
      let boundary
      while ((boundary = buffer.indexOf('\n')) !== -1) {
        consumeLine(buffer.slice(0, boundary))
        buffer = buffer.slice(boundary + 1)
      }
      if (done) break
    }
    if (buffer.trim()) consumeLine(buffer)
  } finally {
    reader.releaseLock()
  }
  if (!final) throw new ModelTransportError('MODEL_INCOMPLETE', 'Ollama native stream incomplete')
  return parseOllama({ ...final, message: { content, tool_calls: toolCalls } }, fallbackModel)
}

function parseOllama(result, fallbackModel) {
  if (!result?.message || result.error || result.done !== true) throw new ModelTransportError('MODEL_INCOMPLETE', result?.error || 'Ollama native response incomplete')
  const raw = result.message.tool_calls ?? []
  const toolCalls = raw.map(call => ({ id: String(call.id || `call-${randomId()}`), name: String(call.function?.name ?? ''), arguments: parseArguments(call.function?.arguments) }))
  const finishReason = result.done_reason ?? 'stop'
  return { content: result.message.content ?? '', toolCalls, model: result.model || fallbackModel,
    rawToolArguments: raw.map(call => ({ name: call.function?.name, arguments: call.function?.arguments })),
    providerProtocol: { style: 'ollama_native', done: result.done, doneReason: finishReason, toolCallCount: raw.length },
    tokenUsage: { prompt_tokens: result.prompt_eval_count ?? 0, completion_tokens: result.eval_count ?? 0, total_tokens: (result.prompt_eval_count ?? 0) + (result.eval_count ?? 0) },
    completion: chatCompletion(finishReason),
  }
}

function safeEndpoint(value) {
  if (!value) return null
  const url = new URL(value)
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  return url.toString()
}

async function consumeChatStream(body, fallbackModel, onEvent) {
  let content = ''
  let model = fallbackModel
  let tokenUsage = null
  let finishReason = null
  const calls = new Map()
  for await (const data of readSseData(body)) {
    if (data === '[DONE]') break
    const chunk = JSON.parse(data)
    if (chunk.error) throw new ModelTransportError('MODEL_PROVIDER_ERROR', chunk.error.message ?? chunk.error)
    model = chunk.model || model
    tokenUsage = chunk.usage ?? tokenUsage
    finishReason = chunk.choices?.[0]?.finish_reason ?? finishReason
    const delta = chunk.choices?.[0]?.delta
    if (typeof delta?.content === 'string') {
      content += delta.content
      onEvent({ type: 'text_delta', delta: delta.content })
    }
    for (const update of delta?.tool_calls ?? []) {
      const current = calls.get(update.index) ?? { id: '', name: '', argumentsText: '' }
      if (update.id) current.id = update.id
      if (update.function?.name) current.name += update.function.name
      if (update.function?.arguments) current.argumentsText += update.function.arguments
      calls.set(update.index, current)
    }
  }
  const toolCalls = [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => ({
    id: call.id || `call-${randomId()}`,
    name: call.name,
    arguments: parseArguments(call.argumentsText || '{}'),
  }))
  return { content, toolCalls, model, tokenUsage, rawToolArguments: [...calls.values()].map(call => ({name: call.name, arguments: call.argumentsText})), completion: chatCompletion(finishReason) }
}

async function consumeResponsesStream(body, fallbackModel, onEvent) {
  let content = ''
  let model = fallbackModel
  let tokenUsage = null
  let completion = { status: 'unknown', finishReason: null, incompleteDetails: null }
  const calls = new Map()
  for await (const data of readSseData(body)) {
    if (data === '[DONE]') break
    const event = JSON.parse(data)
    if (event.type === 'error') throw new ModelTransportError('MODEL_PROVIDER_ERROR', event.message ?? 'Agent LLM 流请求失败')
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      content += event.delta
      onEvent({ type: 'text_delta', delta: event.delta })
    } else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
      calls.set(event.output_index, {
        id: String(event.item.call_id ?? event.item.id ?? ''), name: String(event.item.name ?? ''), argumentsText: String(event.item.arguments ?? ''),
      })
    } else if (event.type === 'response.function_call_arguments.delta') {
      const current = calls.get(event.output_index) ?? { id: String(event.call_id ?? event.item_id ?? ''), name: String(event.name ?? ''), argumentsText: '' }
      current.argumentsText += event.delta ?? ''
      calls.set(event.output_index, current)
    } else if (event.type === 'response.output_item.done' && event.item?.type === 'function_call') {
      const current = calls.get(event.output_index) ?? { id: '', name: '', argumentsText: '' }
      current.id = String(event.item.call_id ?? event.item.id ?? current.id)
      current.name = String(event.item.name ?? current.name)
      current.argumentsText = String(event.item.arguments ?? current.argumentsText)
      calls.set(event.output_index, current)
    } else if (event.type === 'response.completed' && event.response) {
      const completed = parseResponses(event.response, model)
      model = completed.model
      tokenUsage = completed.tokenUsage
      completion = completed.completion
      if (!content && completed.content) {
        content = completed.content
        onEvent({ type: 'text_delta', delta: completed.content })
      }
      if (completed.toolCalls.length) return completed
    } else if (event.type === 'response.incomplete' && event.response) {
      const incomplete = parseResponses(event.response, model)
      return {
        ...incomplete,
        content: incomplete.content || content,
        tokenUsage: incomplete.tokenUsage ?? tokenUsage,
      }
    } else if (event.type === 'response.failed') {
      throw new ModelTransportError('MODEL_PROVIDER_ERROR', event.response?.error?.message || 'Agent LLM 流请求失败')
    }
  }
  const toolCalls = [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => ({
    id: call.id || `call-${randomId()}`,
    name: call.name,
    arguments: parseArguments(call.argumentsText || '{}'),
  }))
  return { content, toolCalls, model, tokenUsage, completion }
}

async function* readSseData(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done })
      let boundary
      while ((boundary = buffer.search(/\r?\n\r?\n/u)) !== -1) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/u, '')
        const data = block.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (data) yield data
      }
      if (done) break
    }
    if (buffer.startsWith('data:')) yield buffer.slice(5).trimStart()
  } finally {
    reader.releaseLock()
  }
}


function randomId() { return Math.random().toString(36).slice(2, 10) }

function responsesBody({ model, messages, tools, toolChoice, maxTokens, reasoningEffort }) {
  return {
    model,
    max_output_tokens: maxTokens,
    input: responsesInput(messages),
    ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
    ...(tools.length ? { tools: tools.map(responsesTool), tool_choice: responsesToolChoice(toolChoice) } : {}),
  }
}

function chatCompletionsBody({ model, messages, tools, toolChoice, maxTokens, reasoningEffort }) {
  return {
    model,
    max_tokens: maxTokens,
    messages: messages.map(chatMessage),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(tools.length ? { tools: tools.map(chatTool), tool_choice: chatToolChoice(toolChoice) } : {}),
  }
}

function responsesInput(messages) {
  const input = []
  for (const message of messages) {
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.toolCallId, output: message.content })
      continue
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      if (message.content) input.push({ role: 'assistant', content: message.content })
      for (const call of message.toolCalls) {
        input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) })
      }
      continue
    }
    input.push({ role: message.role, content: message.content })
  }
  return input
}

function chatMessage(message) {
  if (message.role === 'assistant' && message.toolCalls?.length) {
    return {
      role: 'assistant',
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })),
    }
  }
  if (message.role === 'tool') return { role: 'tool', tool_call_id: message.toolCallId, content: message.content }
  return { role: message.role, content: message.content }
}

function responsesTool(tool) {
  return { type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: tool.strict !== false }
}

function chatTool(tool) {
  return { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters, strict: tool.strict !== false } }
}

function responsesToolChoice(choice) {
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice
  return { type: 'function', name: choice }
}

function chatToolChoice(choice) {
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice
  return { type: 'function', function: { name: choice } }
}

function parseResponses(result, fallbackModel) {
  const output = result?.output ?? []
  const content = typeof result?.output_text === 'string'
    ? result.output_text
    : output.flatMap((item) => item?.content ?? []).filter((part) => part?.type === 'output_text').map((part) => part.text ?? '').join('')
  const toolCalls = output.filter((item) => item?.type === 'function_call').map((item) => ({
    id: String(item.call_id ?? item.id ?? ''),
    name: String(item.name ?? ''),
    arguments: parseArguments(item.arguments),
  }))
  const status = result?.status === 'incomplete' ? 'incomplete' : result?.status === 'failed' ? 'failed' : 'completed'
  return {
    content, toolCalls, rawToolArguments: output.filter(item => item?.type === 'function_call').map(item => ({name: item.name, arguments: item.arguments})), model: result?.model || fallbackModel, tokenUsage: result?.usage ?? null,
    completion: {
      status,
      finishReason: result?.incomplete_details?.reason ?? (status === 'completed' ? 'completed' : null),
      incompleteDetails: result?.incomplete_details ?? null,
    },
  }
}

function parseChatCompletions(result, fallbackModel) {
  const message = result?.choices?.[0]?.message
  const content = typeof message?.content === 'string'
    ? message.content
    : Array.isArray(message?.content) ? message.content.map((part) => part?.text ?? '').join('') : ''
  const toolCalls = (message?.tool_calls ?? []).map((call) => ({
    id: String(call.id ?? ''),
    name: String(call.function?.name ?? ''),
    arguments: parseArguments(call.function?.arguments),
  }))
  return {
    content, toolCalls, rawToolArguments: (message?.tool_calls ?? []).map(call => ({ name: call.function?.name, arguments: call.function?.arguments })), model: result?.model || fallbackModel, tokenUsage: result?.usage ?? null,
    completion: chatCompletion(result?.choices?.[0]?.finish_reason ?? null),
  }
}

function chatCompletion(finishReason) {
  const incomplete = ['length', 'content_filter'].includes(finishReason)
  return {
    status: incomplete ? 'incomplete' : finishReason ? 'completed' : 'unknown',
    finishReason,
    incompleteDetails: incomplete ? { reason: finishReason } : null,
  }
}

function parseArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') throw new Error('Agent LLM 返回了无效的 Tool 参数')
  try {
    const parsed = JSON.parse(value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('arguments must be an object')
    return parsed
  } catch {
    throw new Error('Agent LLM 返回了无效的 Tool 参数')
  }
}

function resolveEndpoint(value, apiStyle) {
  if (!value) return ''
  const url = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`)
  if (url.pathname === '/' || !url.pathname) url.pathname = apiStyle === 'responses' ? '/v1/responses' : apiStyle === 'ollama_native' ? '/api/chat' : '/v1/chat/completions'
  return url.toString()
}

function positiveInteger(value, fallback) {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function configuredReasoningEffort(env) {
  const value = env.MORI_LLM_REASONING_EFFORT?.trim().toLowerCase()
  if (!value) return null
  if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(value)) {
    throw new Error(`MORI_LLM_REASONING_EFFORT 不支持：${value}`)
  }
  return value
}
