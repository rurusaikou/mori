import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgentLlm } from '../../../src/mori-agent/infrastructure/agent-llm.mjs'

const tool = {
  name: 'search_memory',
  description: '搜索相关记忆',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
}

test('request snapshot uses the real protocol body and never includes credentials', () => {
  const llm = createAgentLlm({ env: {
    MORI_LLM_ENDPOINT: 'http://user:password@llm.test/v1/chat/completions?api_key=secret', MORI_LLM_MODEL: 'snapshot-model',
    MORI_LLM_API_STYLE: 'chat_completions', MORI_LLM_API_KEY: 'top-secret', MORI_LLM_REASONING_EFFORT: 'low',
  } })
  const snapshot = llm.requestSnapshot({ messages: [{ role: 'user', content: '你好' }], tools: [tool], toolChoice: 'auto', maxTokens: 321 })
  assert.equal(snapshot.body.model, 'snapshot-model')
  assert.equal(snapshot.body.max_tokens, 321)
  assert.equal(snapshot.body.reasoning_effort, 'low')
  assert.equal(snapshot.body.tools[0].function.name, 'search_memory')
  assert.equal(snapshot.endpoint, 'http://llm.test/v1/chat/completions')
  assert.doesNotMatch(JSON.stringify(snapshot), /top-secret|password|api_key/u)
})

test('Chat Completions transport keeps message roles and parses a native function call', async () => {
  let requestBody
  const llm = createAgentLlm({
    env: { MORI_LLM_ENDPOINT: 'http://llm.test/v1/chat/completions', MORI_LLM_MODEL: 'test-model', MORI_LLM_API_STYLE: 'chat_completions' },
    fetchImpl: async (_url, request) => {
      requestBody = JSON.parse(request.body)
      return jsonResponse({ model: 'test-model', choices: [{ message: { content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'search_memory', arguments: '{"query":"日语课"}' } }] } }], usage: { total_tokens: 12 } })
    },
  })
  const result = await llm({
    messages: [{ role: 'system', content: 'Persona' }, { role: 'user', content: '最近的课怎么样' }, { role: 'assistant', content: '聊得很开心。' }, { role: 'user', content: '老师呢？' }],
    tools: [tool],
  })

  assert.deepEqual(requestBody.messages.map((message) => message.role), ['system', 'user', 'assistant', 'user'])
  assert.equal(requestBody.messages[1].content, '最近的课怎么样')
  assert.equal(requestBody.tools[0].function.name, 'search_memory')
  assert.deepEqual(result.toolCalls, [{ id: 'call-1', name: 'search_memory', arguments: { query: '日语课' } }])
  assert.equal(result.tokenUsage.total_tokens, 12)
  assert.equal(result.completion.status, 'unknown')
})

test('Responses transport round-trips function call and tool observation items', async () => {
  let requestBody
  const llm = createAgentLlm({
    env: { MORI_LLM_ENDPOINT: 'http://llm.test/v1/responses', MORI_LLM_MODEL: 'test-model', MORI_LLM_API_STYLE: 'responses' },
    fetchImpl: async (_url, request) => {
      requestBody = JSON.parse(request.body)
      return jsonResponse({
        status: 'completed', model: 'test-model',
        output: [
          { type: 'message', content: [{ type: 'output_text', text: '我记得你刚上完日语课。' }] },
          { type: 'function_call', call_id: 'call-2', name: 'search_memory', arguments: '{"query":"老师"}' },
        ],
        usage: { total_tokens: 18 },
      })
    },
  })
  const result = await llm({
    messages: [
      { role: 'system', content: 'Persona' },
      { role: 'user', content: '刚上完日语课' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'search_memory', arguments: { query: '日语课' } }] },
      { role: 'tool', toolCallId: 'call-1', content: '{"ok":true}' },
    ],
    tools: [tool],
  })

  assert.deepEqual(requestBody.input.map((item) => item.type ?? item.role), ['system', 'user', 'function_call', 'function_call_output'])
  assert.equal(requestBody.input[2].call_id, 'call-1')
  assert.equal(requestBody.input[3].output, '{"ok":true}')
  assert.equal(requestBody.tools[0].name, 'search_memory')
  assert.deepEqual(result.toolCalls, [{ id: 'call-2', name: 'search_memory', arguments: { query: '老师' } }])
  assert.equal(result.content, '我记得你刚上完日语课。')
  assert.equal(result.completion.status, 'completed')
})

test('Chat Completions stream emits text deltas and assembles fragmented tool arguments', async () => {
  let requestBody
  const chunks = [
    { choices: [{ delta: { content: '你好，' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'stream-call', type: 'function', function: { name: 'search_memory', arguments: '{"query":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"日语课"}' } }] } }] },
    { choices: [], usage: { total_tokens: 14 } },
  ]
  const llm = createAgentLlm({
    env: { MORI_LLM_ENDPOINT: 'http://llm.test/v1/chat/completions', MORI_LLM_MODEL: 'test-model', MORI_LLM_API_STYLE: 'chat_completions' },
    fetchImpl: async (_url, request) => {
      requestBody = JSON.parse(request.body)
      return sseResponse(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n')
    },
  })
  const events = []
  const result = await llm.stream({ messages: [{ role: 'user', content: '记得日语课吗？' }], tools: [tool] }, (event) => events.push(event))

  assert.equal(requestBody.stream, true)
  assert.equal(result.content, '你好，')
  assert.deepEqual(result.toolCalls, [{ id: 'stream-call', name: 'search_memory', arguments: { query: '日语课' } }])
  assert.deepEqual(events, [{ type: 'text_delta', delta: '你好，' }])
  assert.equal(result.completion.status, 'unknown')
})

test('Responses stream emits text deltas and parses completed function call output', async () => {
  let requestBody
  const events = [
    { type: 'response.output_text.delta', delta: '我来查一下。' },
    { type: 'response.output_item.added', output_index: 1, item: { id: 'item-1', type: 'function_call', call_id: 'response-call', name: 'search_memory', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"query":"日语课"}' },
    { type: 'response.completed', response: {
      status: 'completed', model: 'test-model', output_text: '我来查一下。',
      output: [{ type: 'function_call', call_id: 'response-call', name: 'search_memory', arguments: '{"query":"日语课"}' }],
      usage: { total_tokens: 16 },
    } },
  ]
  const llm = createAgentLlm({
    env: { MORI_LLM_ENDPOINT: 'http://llm.test/v1/responses', MORI_LLM_MODEL: 'test-model', MORI_LLM_API_STYLE: 'responses' },
    fetchImpl: async (_url, request) => {
      requestBody = JSON.parse(request.body)
      return sseResponse(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
    },
  })
  const deltas = []
  const result = await llm.stream({ messages: [{ role: 'user', content: '你记得日语课吗？' }], tools: [tool] }, (event) => deltas.push(event.delta))

  assert.equal(requestBody.stream, true)
  assert.deepEqual(deltas, ['我来查一下。'])
  assert.deepEqual(result.toolCalls, [{ id: 'response-call', name: 'search_memory', arguments: { query: '日语课' } }])
  assert.equal(result.tokenUsage.total_tokens, 16)
  assert.equal(result.completion.status, 'completed')
})

test('Agent transport forwards reasoning effort to both API styles', async () => {
  const bodies = []
  const fetchImpl = async (_url, request) => {
    bodies.push(JSON.parse(request.body))
    return jsonResponse({ status: 'completed', output: [], choices: [{ finish_reason: 'stop', message: { content: '好。' } }] })
  }
  const responses = createAgentLlm({ env: { MORI_LLM_ENDPOINT: 'http://llm.test/v1/responses', MORI_LLM_MODEL: 'm', MORI_LLM_API_STYLE: 'responses', MORI_LLM_REASONING_EFFORT: 'low' }, fetchImpl })
  const chat = createAgentLlm({ env: { MORI_LLM_ENDPOINT: 'http://llm.test/v1/chat/completions', MORI_LLM_MODEL: 'm', MORI_LLM_API_STYLE: 'chat_completions', MORI_LLM_REASONING_EFFORT: 'none' }, fetchImpl })

  await responses({ messages: [{ role: 'user', content: 'hi' }] })
  await chat({ messages: [{ role: 'user', content: 'hi' }] })
  assert.deepEqual(bodies[0].reasoning, { effort: 'low' })
  assert.equal(bodies[1].reasoning_effort, 'none')
})

test('Responses stream preserves incomplete details instead of returning an ordinary empty result', async () => {
  const events = [{ type: 'response.incomplete', response: {
    status: 'incomplete', model: 'test-model', output: [], output_text: '',
    incomplete_details: { reason: 'max_output_tokens' }, usage: { output_tokens: 500 },
  } }]
  const llm = createAgentLlm({
    env: { MORI_LLM_ENDPOINT: 'http://llm.test/v1/responses', MORI_LLM_MODEL: 'test-model', MORI_LLM_API_STYLE: 'responses' },
    fetchImpl: async () => sseResponse(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')),
  })
  const result = await llm.stream({ messages: [{ role: 'user', content: '今天听什么' }] })

  assert.equal(result.completion.status, 'incomplete')
  assert.equal(result.completion.finishReason, 'max_output_tokens')
  assert.deepEqual(result.completion.incompleteDetails, { reason: 'max_output_tokens' })
})

test('Chat stream preserves finish_reason=length', async () => {
  const chunks = [
    { choices: [{ delta: { content: '' }, finish_reason: 'length' }], usage: { completion_tokens: 500 } },
  ]
  const llm = createAgentLlm({
    env: { MORI_LLM_ENDPOINT: 'http://llm.test/v1/chat/completions', MORI_LLM_MODEL: 'test-model', MORI_LLM_API_STYLE: 'chat_completions' },
    fetchImpl: async () => sseResponse(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'),
  })
  const result = await llm.stream({ messages: [{ role: 'user', content: '今天听什么' }] })

  assert.equal(result.completion.status, 'incomplete')
  assert.equal(result.completion.finishReason, 'length')
})

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
}

function sseResponse(value) {
  return new Response(value, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

test('local Ollama tool decisions stream NDJSON and preserve object arguments', async () => {
  const requests = []
  const llm = createAgentLlm({ env: { MORI_LLM_ENDPOINT: 'http://127.0.0.1:11434', MORI_LLM_MODEL: 'qwen3.5:4b', MORI_LLM_API_STYLE: 'chat_completions', MORI_LLM_REASONING_EFFORT: 'none' }, fetchImpl: async (url, request) => {
    requests.push({ url, body: JSON.parse(request.body) })
    const lines = [
      { done: false, message: { content: '好，' } },
      { done: true, done_reason: 'stop', message: { content: '', tool_calls: [{ function: { name: 'play_music', arguments: { artist: '徐佳莹' } } }] }, prompt_eval_count: 42, eval_count: 10 },
    ]
    return new Response(lines.map((line) => JSON.stringify(line)).join('\n') + '\n', { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } })
  } })
  const request = { messages: [{ role: 'user', content: '播放徐佳莹的歌' }], tools: [{ name: 'play_music', description: '播放音乐', parameters: { type: 'object', properties: { artist: { type: 'string' } } } }], maxTokens: 500 }
  const deltas = []
  const result = await llm.stream(request, (event) => deltas.push(event.delta))
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'http://127.0.0.1:11434/api/chat')
  assert.equal(requests[0].body.stream, true)
  assert.deepEqual(deltas, ['好，'])
  assert.equal(result.content, '好，')
  assert.equal(requests[0].body.think, false)
  assert.equal(requests[0].body.options.num_predict, 500)
  assert.equal(result.toolCalls[0].name, 'play_music')
  assert.deepEqual(result.toolCalls[0].arguments, { artist: '徐佳莹' })
  assert.equal(result.providerProtocol.toolCallCount, 1)
  assert.equal(result.tokenUsage.total_tokens, 52)
})

test('native Ollama does not manufacture a tool call from ordinary text', async () => {
  const llm = createAgentLlm({ env: { MORI_LLM_ENDPOINT: 'http://localhost:11434', MORI_LLM_MODEL: 'qwen3.5:4b', MORI_LLM_API_STYLE: 'chat_completions' }, fetchImpl: async () => jsonResponse({ done: true, done_reason: 'stop', message: { content: '你好' } }) })
  const result = await llm({ messages: [{ role: 'user', content: 'hi' }], tools: [tool] })
  assert.equal(result.content, '你好')
  assert.deepEqual(result.toolCalls, [])
})

test('stream snapshots match sent JSON across all three transports', async () => {
  for (const apiStyle of ['responses', 'chat_completions', 'ollama_native']) {
    let body
    const llm = createAgentLlm({
      env: { MORI_LLM_MODEL: 'model', MORI_LLM_ENDPOINT: 'http://model.test', MORI_LLM_API_STYLE: apiStyle },
      fetchImpl: async (_, init) => {
        body = JSON.parse(init.body)
        return new Response(apiStyle === 'ollama_native' ? '{"message":{"content":"好"},"done":true}\n' : 'data: [DONE]\n\n')
      },
    })
    const request = { messages: [{ role: 'user', content: '测试' }], tools: [tool] }
    await llm.stream(request)
    assert.deepEqual(llm.requestSnapshot(request, true).body, body)
    assert.equal(body.stream, true)
    assert.notEqual(llm.requestSnapshot(request).body.stream, true)
  }
})

test('explicit Ollama endpoint keeps native object arguments on tool continuation', async () => {
  const messages = [
    { role: 'assistant', content: '', toolCalls: [{ id: 'call1', name: 'propose_music', arguments: { query: '轻快' } }] },
    { role: 'tool', toolCallId: 'call1', content: '{"ok":false}' },
  ]
  const llm = createAgentLlm({
    env: { MORI_LLM_ENDPOINT: 'http://localhost:11434/api/chat', MORI_LLM_API_STYLE: 'ollama_native', MORI_LLM_MODEL: 'qwen3.5:4b' },
    fetchImpl: async (_, init) => {
      const body = JSON.parse(init.body)
      assert.deepEqual(body.messages[0].tool_calls[0].function.arguments, { query: '轻快' })
      assert.equal(body.messages[1].tool_name, 'propose_music')
      assert.equal(body.tools, undefined)
      return Response.json({ done: true, message: { content: '好' } })
    },
  })
  assert.equal((await llm.stream({ messages, toolChoice: 'none' })).content, '好')
})

test('SSE EOF cannot promote unfinished tool fragments to a completed decision', async () => {
  const call = { id: 'c1', type: 'function', function: { name: 'play_music', arguments: '{}' } }
  const added = { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'c1', ...call.function } }
  for (const [style, frames] of [
    ['chat_completions', [{ choices: [{ delta: { tool_calls: [call] } }] }]],
    ['responses', [added]],
    ['responses', [added, { type: 'response.incomplete', response: { status: 'incomplete', output: [] } }]],
  ]) {
    const llm = createAgentLlm({
      env: { MORI_LLM_ENDPOINT: 'http://model.test', MORI_LLM_MODEL: 'test', MORI_LLM_API_STYLE: style },
      fetchImpl: async () => sseResponse(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')),
    })
    await assert.rejects(llm.stream({ messages: [] }), { code: 'MODEL_INCOMPLETE', retryable: false })
  }
})
