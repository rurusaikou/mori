import assert from 'node:assert/strict'
import test from 'node:test'
import { createMoriAgent } from '../../../src/mori-agent/agent/runtime/index.mjs'
import { createAgentLlm } from '../../../src/mori-agent/infrastructure/agent-llm.mjs'
import { buildMoriContext } from '../../../src/mori-agent/agent/context/context-builder.mjs'
import { DEFAULT_CONTEXT_BUDGET } from '../../../src/mori-agent/agent/context/context-budget.mjs'
import { recentCapabilityLogs } from '../../../src/mori-agent/infrastructure/logger.mjs'
import { createAgentState } from '../../../src/mori-agent/agent/state/state.mjs'

const base = {
  userMessage: '最近我很喜欢这首歌',
  currentTrack: { uri: 'spotify:track:current', title: '当前歌曲', artist: '歌手' },
  playbackState: { status: 'playing', currentTrack: { uri: 'spotify:track:current', title: '当前歌曲', artist: '歌手' }, previousTrack: null },
  worldState: { timeZone: 'Asia/Tokyo' },
  conversationHistory: [
    { role: 'user', content: '昨天在日语课上聊了很久', playbackTrack: null, discussionTrack: null },
    { role: 'assistant', content: '听起来你们聊得很投缘。', playbackTrack: null, discussionTrack: null },
  ],
  fakeMemory: [{ id: 'moment-1', content: '用户喜欢下课后和老师聊天', context: '日语课' }],
}
function assertAction(action, expected) {
  assert.ok(action && typeof action.actionId === 'string')
  assert.match(action.actionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu)
  const { actionId, ...payload } = action
  assert.deepEqual(payload, expected)
}

test('unified runtime uses persona context and preserves real conversation roles for direct replies', async () => {
  let request
  const runtime = createMoriAgent(async (value) => {
    request = value
    return { content: '这首歌最近让你很有感觉吗？', toolCalls: [], model: 'unified-test', tokenUsage: { total_tokens: 20 } }
  }, { runtime: 'unified', persona: 'Mori 是自然、坦率的音乐伙伴。', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute(base)

  assert.equal(result.success, true, result.error)
  assert.equal(result.finalResponse, '这首歌最近让你很有感觉吗？')
  assert.deepEqual(request.messages.map((message) => message.role), ['system', 'user', 'assistant', 'user'])
  assert.match(request.messages[0].content, /Mori 是自然、坦率的音乐伙伴/)
  assert.match(request.messages[0].content, /当前歌曲：当前歌曲 — 歌手/)
  assert.match(request.messages[0].content, /用户是否希望音乐开始、停止、继续或更换/)
  assert.match(request.messages[0].content, /Action Plan 不等于执行成功/)
  assert.match(request.messages[0].content, /没有 currentTrack 时不能用 NEXT 代替选歌/)
  assert.match(request.tools.find((tool) => tool.name === 'play_music').description, /播放用户指定的歌曲或按用户要求选歌/)
  assert.match(request.tools.find((tool) => tool.name === 'playback_control').description, /相对当前歌曲前后导航/)
  assert.equal(request.maxTokens, 500)
  assert.equal(request.messages[1].content, '昨天在日语课上聊了很久')
  assert.equal(request.tools.some((tool) => tool.name === 'playback_control'), true)
  assert.equal(request.tools.some((tool) => tool.name === 'get_music_context'), false)
  assert.equal('authorizationQuote' in request.tools.find((tool) => tool.name === 'play_music').parameters.properties, false)
})

test('TRACE observability reconstructs context, prompt, model, postprocessing and latency without another model call', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => {
    calls += 1
    return { content: '我也觉得这个联想挺妙。', toolCalls: [], model: 'observe-model', tokenUsage: { prompt_tokens: 640, completion_tokens: 8, total_tokens: 648 }, completion: { status: 'completed', finishReason: 'stop', incompleteDetails: null } }
  }, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test', observabilityMode: 'TRACE' })
  const result = await runtime.execute({ ...base, userMessage: '这个前奏很有意思' }, { requestId: 'observe-request', exchangeId: 'observe-exchange' })
  const entries = recentCapabilityLogs().filter((entry) => entry.runId === result.meta.runId)
  const stages = new Set(entries.map((entry) => entry.stage))
  for (const stage of ['agent_context_sources_collected','agent_context_selection_completed','agent_prompt_assembled','agent_model_request_snapshot','agent_model_raw_output','agent_response_postprocessing','agent_context_budget_summary','agent_latency_summary']) assert.ok(stages.has(stage), stage)
  assert.equal(calls, 1)
  assert.equal(entries.find((entry) => entry.stage === 'agent_model_request_snapshot').request.body.messages.at(-1).content, '这个前奏很有意思')
  assert.equal(entries.find((entry) => entry.stage === 'agent_model_raw_output').raw.content, '我也觉得这个联想挺妙。')
  assert.equal(entries.find((entry) => entry.stage === 'agent_prompt_assembled').requestId, 'observe-request')
  assert.equal(entries.find((entry) => entry.stage === 'agent_prompt_assembled').exchangeId, 'observe-exchange')
  const modelSummary = entries.find((entry) => entry.stage === 'agent_unified_model_response')
  assert.equal(modelSummary.tokenAccounting.actualPromptTokens, 640)
  assert.equal(modelSummary.tokenAccounting.estimateDelta, 640 - modelSummary.tokenAccounting.estimatedPromptTokens)
})

test('NORMAL observability keeps operational metrics without full prompt or model snapshots', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '先听一会儿。', toolCalls: [], model: 'observe-model', tokenUsage: { total_tokens: 6 },
  }), { runtime: 'unified', persona: 'Mori Persona', logSource: 'test', observabilityMode: 'NORMAL' })
  const result = await runtime.execute({ ...base, userMessage: '先听一会儿' }, { requestId: 'normal-request', exchangeId: 'normal-exchange' })
  const stages = new Set(recentCapabilityLogs().filter((entry) => entry.runId === result.meta.runId).map((entry) => entry.stage))

  assert.equal(stages.has('agent_latency_summary'), true)
  assert.equal(stages.has('agent_prompt_assembled'), false)
  assert.equal(stages.has('agent_model_request_snapshot'), false)
  assert.equal(stages.has('agent_model_raw_output'), false)
})

test('unified runtime does not expose playback controls without a current track', async () => {
  let request
  const runtime = createMoriAgent(async (value) => {
    request = value
    return { content: '现在没有可以继续的播放内容。', toolCalls: [], model: 'unified-test', tokenUsage: null }
  }, { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  await runtime.execute({
    ...base, userMessage: '随便给我放首歌', currentTrack: null,
    playbackState: { status: 'none', currentTrack: null, previousTrack: null, availability: 'ready' },
  })
  assert.equal(request.tools.some((tool) => tool.name === 'playback_control'), false)
  assert.equal(request.tools.some((tool) => tool.name === 'play_music'), true)
})

test('eval-only compact music schema is expanded by Runtime without changing the production contract', async () => {
  let request
  const musicQuery = {
    entity: { title: null, artist: '徐佳莹', album: null, version: null },
    scope: { type: 'ALL_ACCESSIBLE', playlistId: null, playlistName: null },
    filters: [], preferences: null,
    sort: [{ field: 'RELEASE_DATE', direction: 'DESC' }], exclusions: { uris: [] }, limit: 1,
  }
  const runtime = createMoriAgent(async (value) => {
    request = value
    return { content: '', model: 'unified-test', tokenUsage: null, toolCalls: [{
      id: 'compact-recommend', name: 'recommend_music',
      arguments: { musicQuery, continueSelection: false, authorizationSource: 'CURRENT_TURN' },
    }] }
  }, { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', musicToolSchemaMode: 'compact', logSource: 'test' })
  const result = await runtime.execute({
    ...base, userMessage: '我们听徐佳莹的新歌吧', currentTrack: null,
    playbackState: { status: 'none', currentTrack: null, previousTrack: null, availability: 'ready' },
  })

  const schema = request.tools.find((tool) => tool.name === 'recommend_music').parameters
  assert.deepEqual(schema.required, ['musicQuery', 'continueSelection', 'authorizationSource'])
  assert.equal(result.success, true, result.error)
  assert.equal(result.action.intent, 'RECOMMEND')
  assert.equal(result.action.query, '徐佳莹')
  assert.deepEqual(result.action.musicQuery, musicQuery)
})

test('unified correction retracts the previous claim and does not expand with new titles', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '你说得对，我再推荐《未核实歌曲》和《另一首未核实歌曲》。', toolCalls: [], model: 'unified-test', tokenUsage: null,
  }), { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({
    ...base, userMessage: '她没有这首歌',
    conversationHistory: [{ role: 'assistant', content: '她演唱了《不存在的歌》', playbackTrack: null, discussionTrack: null }],
  })
  assert.match(result.finalResponse, /弄错了/)
  assert.doesNotMatch(result.finalResponse, /未核实歌曲|不存在的歌/)
  assert.equal(result.conversationContext.conversationState.retractedFacts.at(-1).statement, '她演唱了《不存在的歌》')
})

test('unified correction retracts the bad claim without blocking an explicit music action', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '', model: 'unified-test', tokenUsage: null,
    toolCalls: [{ id: 'recommend-after-correction', name: 'recommend_music', arguments: { query: '换一首', excludeCurrentTrack: true, continueSelection: false, authorizationSource: 'CURRENT_TURN', conditions: null } }],
  }), { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({
    ...base, userMessage: '她没有这首歌，换一首吧',
    conversationHistory: [{ role: 'assistant', content: '她演唱了《不存在的歌》', playbackTrack: null, discussionTrack: null }],
  })
  assert.equal(result.action.intent, 'RECOMMEND')
  assert.match(result.finalResponse, /播放器|找到/)
  assert.equal(result.conversationContext.conversationState.retractedFacts.at(-1).reason, 'user_correction')
})

test('unified correction allows an explicit refresh lookup and answers from its constrained result', async () => {
  const requests = []
  let lookupCalls = 0
  const runtime = createMoriAgent(async (request) => {
    requests.push(request)
    if (requests.length === 1) return {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'verify-correction', name: 'get_track_insight', arguments: {
        entity: { type: 'track', name: '不存在的歌', artist: '徐佳莹' }, aspect: 'facts', refresh: true,
      } }],
    }
    return { content: '你说得对，徐佳莹确实没有这首歌。', toolCalls: [], model: 'unified-test', tokenUsage: null }
  }, {
    runtime: 'unified', persona: 'Mori Persona', logSource: 'test',
    musicKnowledgeLookup: async (query) => {
      lookupCalls += 1
      assert.equal(query.refresh, true)
      return {
        lookupId: 'correction-lookup', outcome: 'not_found', assessment: 'insufficient', facts: [],
        providersChecked: ['wikidata'], retrievedAt: new Date().toISOString(),
        responseConstraint: '我在Wikidata中没有查到与徐佳莹的《不存在的歌》精确匹配的记录。这里只能说明当前查询范围未找到，不能据此断言它绝对不存在。',
      }
    },
  })
  const result = await runtime.execute({
    ...base, userMessage: '她没有这首歌，你重新核实一下',
    conversationHistory: [{ role: 'assistant', content: '徐佳莹演唱了《不存在的歌》。', playbackTrack: null, discussionTrack: null }],
  })

  assert.equal(result.success, true, result.error)
  assert.equal(requests.length, 1)
  assert.equal(lookupCalls, 1)
  assert.match(result.finalResponse, /当前查询范围未找到/)
  assert.doesNotMatch(result.finalResponse, /确实没有/)
  assert.equal(result.conversationContext.conversationState.retractedFacts.at(-1).statement, '徐佳莹演唱了《不存在的歌》。')
  const toolResultLog = recentCapabilityLogs().filter((entry) => entry.runId === result.meta.runId)
    .find((entry) => entry.stage === 'agent_flow_tool_result')
  assert.equal(toolResultLog.musicKnowledgeLookupInvoked, true)
  assert.equal(toolResultLog.musicKnowledgeLookupCount, 1)
})

test('unified direct replies do not affirm unverified release timing or performer attribution', async () => {
  const unavailableLookup = Object.assign(async () => { throw new Error('lookup should not be invoked for a direct reply') }, {
    availability: { available: false, providers: [], reason: 'NO_ALLOWED_PROVIDER' },
  })
  const run = (responseText, input) => createMoriAgent(async () => ({
    content: responseText, toolCalls: [], model: 'unified-test', tokenUsage: null,
  }), { runtime: 'unified', persona: 'Mori Persona', logSource: 'test', musicKnowledgeLookup: unavailableLookup }).execute(input)

  const release = await run('对，她明天确实会发行新专辑。', { ...base, userMessage: '徐佳莹明天就要发新专了' })
  assert.doesNotMatch(release.finalResponse, /明天|发行新专辑/)
  assert.equal(release.finalResponse, '这个消息我还不清楚。')

  const attribution = await run('徐佳莹演唱了《人间》。', {
    ...base,
    userMessage: '这首歌是谁唱的？',
    currentTrack: { uri: 'spotify:track:known', title: '人间', artist: '王菲' },
    playbackState: { status: 'playing', currentTrack: { uri: 'spotify:track:known', title: '人间', artist: '王菲' } },
  })
  assert.doesNotMatch(attribution.finalResponse, /徐佳莹演唱/)
  assert.equal(attribution.finalResponse, '这首歌我还不太确定是谁唱的。')
})

test('a user-mentioned title is not system evidence unless the reply attributes it as a claim', async () => {
  const run = (responseText) => createMoriAgent(async () => ({
    content: responseText, toolCalls: [], model: 'unified-test', tokenUsage: null,
  }), { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' }).execute({
    ...base, userMessage: '我听说徐佳莹唱过《人间》',
  })
  const asserted = await run('《人间》是徐佳莹的代表作。')
  const attributed = await run('你提到《人间》，听起来你很喜欢这首歌。')
  assert.doesNotMatch(asserted.finalResponse, /《人间》是徐佳莹的代表作/)
  assert.match(attributed.finalResponse, /你提到《人间》/)
})

test('calendar-date release claims are blocked without evidence and accepted only with official announcement facts', async () => {
  const unsupported = await createMoriAgent(async () => ({
    content: '她将于12月3日发布新专。', toolCalls: [], model: 'unified-test', tokenUsage: null,
  }), { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' }).execute({
    ...base, userMessage: '她的新专什么时候发布？',
  })
  assert.doesNotMatch(unsupported.finalResponse, /12月3日|发布新专/)

  let calls = 0
  const officialLookup = Object.assign(async () => ({
    lookupId: 'official-release', outcome: 'found', assessment: 'supported', entityMatched: true,
    entity: { name: '测试歌手', type: 'artist' },
    requestedFact: { aspect: 'latest', supported: true, factIds: ['announcement-1'] },
    facts: [{ id: 'announcement-1', predicate: 'announcement_date', value: '2026-12-03', sourceTier: 'OFFICIAL', source: 'official-site', sourceUrl: 'https://example.test/announcement' }],
    providersChecked: ['official-site'], retrievedAt: new Date().toISOString(), responseConstraint: '',
  }), { availability: { available: true, providers: ['official-site'], supportedAspects: ['latest'] } })
  const supported = await createMoriAgent(async () => {
    calls += 1
    if (calls === 1) return {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'release-lookup', name: 'get_track_insight', arguments: { entity: { type: 'artist', name: '测试歌手' }, aspect: 'latest' } }],
    }
    return { content: '官方公告显示，新专将于12月3日发布。', toolCalls: [], model: 'unified-test', tokenUsage: null }
  }, {
    runtime: 'unified', persona: 'Mori Persona', logSource: 'test',
    musicKnowledgeLookup: officialLookup,
  }).execute({ ...base, userMessage: '测试歌手的新专什么时候发布？' })
  assert.match(supported.finalResponse, /12月3日/)
  assert.equal(supported.conversationContext.conversationState.musicKnowledge[0].aspect, 'latest')
  assert.equal(supported.conversationContext.conversationState.musicKnowledge[0].facts[0].source, 'official-site')
})

test('unified direct music facts are held until checked and unsupported titles never stream', async () => {
  const agentLlm = async () => { throw new Error('stream path expected') }
  agentLlm.stream = async (_request, onEvent) => {
    onEvent({ type: 'text_delta', delta: '这位歌手的作品包括' })
    onEvent({ type: 'text_delta', delta: '《未核实歌曲》。' })
    return { content: '这位歌手的作品包括《未核实歌曲》。', toolCalls: [], model: 'stream-model', tokenUsage: null }
  }
  const runtime = createMoriAgent(agentLlm, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const events = []
  const result = await runtime.execute({ ...base, userMessage: '今天心情不错' }, { onStreamEvent: (event) => events.push(event) })
  assert.doesNotMatch(events.map((event) => event.text ?? '').join(''), /未核实歌曲/)
  assert.doesNotMatch(result.finalResponse, /未核实歌曲/)
})

test('music evidence guard replaces a rejected reply instead of exposing internal diagnostics', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '原来是这样呀！老师能和老公团聚，听起来很开心。《未核实歌曲》是她最有名的作品。',
    toolCalls: [], model: 'unified-test', tokenUsage: null,
  }), { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '老师要去美国和老公团聚' })
  assert.doesNotMatch(result.finalResponse, /没有可靠依据|没有核实/)
  assert.doesNotMatch(result.finalResponse, /说错歌名/)
  assert.doesNotMatch(result.finalResponse, /最有名的作品/)
  assert.doesNotMatch(result.finalResponse, /未核实歌曲/)
})

test('unified read-only Tool final response cannot introduce an unsupported work title', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => {
    calls += 1
    if (calls === 1) return {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'track-insight', name: 'get_track_insight', arguments: { entity: { type: 'artist', name: '徐佳莹' }, aspect: 'facts' } }],
    }
    return { content: '她演唱了《未核实歌曲》。', toolCalls: [], model: 'unified-test', tokenUsage: null }
  }, {
    runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test',
    musicKnowledgeLookup: async () => ({ lookupId: 'lookup-empty', outcome: 'unavailable', assessment: 'insufficient', entityMatched: false, requestedFact: { aspect: 'facts', supported: false, factIds: [] }, facts: [], providersChecked: [], retrievedAt: new Date().toISOString(), unavailableReason: 'NO_ALLOWED_PROVIDER' }),
  })
  const result = await runtime.execute({ ...base, userMessage: '她有哪些代表作？' })
  assert.doesNotMatch(result.finalResponse, /未核实歌曲/)
  assert.match(result.finalResponse, /资料目前不可用|不凭印象/)
})

test('Context First preserves playback facts when the model erroneously selects a knowledge call', async () => {
  let modelCalls = 0
  let lookupCalls = 0
  const runtime = createMoriAgent(async () => {
    modelCalls += 1
    return {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'wrong-read', name: 'get_track_insight', arguments: {
        entity: { type: 'track', name: '錙銖人', artist: '徐佳瑩' }, aspect: 'facts',
      } }],
    }
  }, {
    runtime: 'unified', persona: 'Mori Persona', logSource: 'test',
    musicKnowledgeLookup: async () => {
      lookupCalls += 1
      return {
        lookupId: 'wrong-read-unavailable', outcome: 'unavailable', assessment: 'insufficient',
        requestedFact: { aspect: 'facts', supported: false, factIds: [] }, facts: [], providersChecked: [],
        retrievedAt: new Date().toISOString(), unavailableReason: 'NO_ALLOWED_PROVIDER',
        responseConstraint: '当前音乐资料源暂时不可用，暂时无法补充这首歌的“facts”信息；Context 中已有的播放信息仍然有效。',
      }
    },
  })
  const result = await runtime.execute({
    ...base, userMessage: '现在播放的是哪一首',
    currentTrack: { uri: 'spotify:track:known', title: '錙銖人', artist: '徐佳瑩' },
    playbackState: { status: 'playing', currentTrack: { uri: 'spotify:track:known', title: '錙銖人', artist: '徐佳瑩' }, previousTrack: null, availability: 'ready' },
  })

  assert.match(result.finalResponse, /当前播放器显示的是徐佳瑩的《錙銖人》/)
  assert.equal(modelCalls, 1)
  assert.equal(lookupCalls, 1)
  assert.equal(result.action, undefined)
})

test('deterministic unavailable knowledge result does not trigger a second model call or invalidate playback facts', async () => {
  let modelCalls = 0
  const runtime = createMoriAgent(async () => {
    modelCalls += 1
    return {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'background-read', name: 'get_track_insight', arguments: {
        entity: { type: 'track', name: '錙銖人', artist: '徐佳瑩' }, aspect: 'background',
      } }],
    }
  }, {
    runtime: 'unified', persona: 'Mori Persona', logSource: 'test',
    musicKnowledgeLookup: async () => ({
      lookupId: 'unavailable-background', outcome: 'unavailable', assessment: 'insufficient',
      entityMatched: false, unavailableReason: 'NO_ALLOWED_PROVIDER',
      requestedFact: { aspect: 'background', supported: false, factIds: [] }, facts: [], providersChecked: [],
      retrievedAt: new Date().toISOString(),
      responseConstraint: '当前音乐资料源暂时不可用，暂时无法补充徐佳瑩的《錙銖人》的“background”信息；Context 中已有的播放信息仍然有效。',
    }),
  })
  const result = await runtime.execute({
    ...base, userMessage: '这首歌的创作背景是什么？',
    currentTrack: { uri: 'spotify:track:known', title: '錙銖人', artist: '徐佳瑩' },
    playbackState: { status: 'playing', currentTrack: { uri: 'spotify:track:known', title: '錙銖人', artist: '徐佳瑩' }, previousTrack: null, availability: 'ready' },
  })

  assert.equal(modelCalls, 1)
  assert.match(result.finalResponse, /无法补充.*background/)
  assert.doesNotMatch(result.finalResponse, /无法可靠确认《錙銖人》/)
})

test('unified proposal text cannot smuggle an unsupported work title to the user', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '', model: 'unified-test', tokenUsage: null,
    toolCalls: [{ id: 'proposal', name: 'propose_music', arguments: {
      query: '徐佳莹', response: '要不要听听她的《未核实歌曲》？', conditions: null,
    } }],
  }), { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '先给我一个听歌建议，等我确认后你再放' })
  assert.equal(result.action, undefined)
  assert.doesNotMatch(result.finalResponse, /未核实歌曲/)
  assert.equal(result.finalResponse, '要不要让我选一首歌陪你？')
  assert.equal(result.conversationContext.conversationState.pendingProposal.status, 'AWAITING_CONFIRMATION')
})

test('proposal grounding keeps the valid artist scope while replacing unsupported copy', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '', model: 'unified-test', tokenUsage: null,
    toolCalls: [{ id: 'artist-proposal', name: 'propose_music', arguments: {
      query: '徐佳莹', response: '要不要听徐佳莹的《未核实歌曲》？',
      conditions: { target: { title: null, artist: '徐佳莹', album: null, version: null }, features: null },
    } }],
  }), { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '要不要听徐佳莹的歌，你先建议一下' })

  assert.equal(result.finalResponse, '要不要再听一首徐佳莹的歌？')
  assert.equal(result.conversationContext.conversationState.pendingProposal.conditions.target.artist, '徐佳莹')
  assert.doesNotMatch(result.finalResponse, /未核实歌曲/)
})

test('unavailable knowledge providers never block an authorized recommendation action', async () => {
  const unavailableLookup = Object.assign(async () => { throw new Error('knowledge lookup must not run') }, {
    availability: { available: false, providers: [], reason: 'NO_ALLOWED_PROVIDER' },
  })
  const runtime = createMoriAgent(async () => ({
    content: '可以试试《未核实歌曲》。', model: 'unified-test', tokenUsage: null,
    toolCalls: [{ id: 'recommend-despite-knowledge', name: 'recommend_music', arguments: {
      query: '徐佳莹的其他歌曲', excludeCurrentTrack: true, continueSelection: false,
      authorizationSource: 'CURRENT_TURN',
      conditions: { target: { title: null, artist: '徐佳莹', album: null, version: null }, features: null },
    } }],
  }), { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test', musicKnowledgeLookup: unavailableLookup })
  const result = await runtime.execute({ ...base, userMessage: '我还想听徐佳莹的其他歌' })

  assert.equal(result.success, true, result.error)
  assert.equal(result.action.intent, 'RECOMMEND')
  assert.equal(result.action.conditions.target.artist, '徐佳莹')
  assert.ok(result.action.excludeUris.includes('spotify:track:current'))
  assert.doesNotMatch(result.finalResponse, /资料源|未核实歌曲/)
  assert.equal(result.meta.modelCalls, 1)
})

test('an unsupported title in a direct listening reply preserves the task failure instead of reporting knowledge availability', async () => {
  const unavailableLookup = Object.assign(async () => { throw new Error('lookup should not run') }, {
    availability: { available: false, providers: [], reason: 'NO_ALLOWED_PROVIDER' },
  })
  const runtime = createMoriAgent(async () => ({
    content: '那就继续听徐佳莹的《未核实歌曲》。', toolCalls: [], model: 'unified-test', tokenUsage: null,
  }), { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test', musicKnowledgeLookup: unavailableLookup })
  const result = await runtime.execute({ ...base, userMessage: '我还想听徐佳莹的其他歌' })

  assert.equal(result.action, undefined)
  assert.match(result.finalResponse, /还没确认到确切信息/)
  assert.doesNotMatch(result.finalResponse, /资料源|未核实歌曲/)
})

test('unified runtime forwards direct response deltas to the stream callback', async () => {
  const agentLlm = async () => { throw new Error('stream path expected') }
  agentLlm.stream = async (_request, onEvent) => {
    onEvent({ type: 'text_delta', delta: '你好，' })
    onEvent({ type: 'text_delta', delta: '我在。' })
    return { content: '你好，我在。', toolCalls: [], model: 'stream-model', tokenUsage: null }
  }
  const runtime = createMoriAgent(agentLlm, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const events = []
  const result = await runtime.execute(base, { onStreamEvent: (event) => events.push(event) })

  assert.equal(result.finalResponse, '你好，我在。')
  assert.deepEqual(events, [{ type: 'delta', text: '你好，我在。' }])
})

test('unified runtime keeps Trace steps without duplicating them as capability log stages', async () => {
  const runtime = createMoriAgent(async () => ({ content: '好。', toolCalls: [], model: 'unified-test', tokenUsage: null }), {
    runtime: 'unified', persona: 'Mori Persona', logSource: 'test',
  })
  const result = await runtime.execute({ ...base, userMessage: '你好' })
  const stages = recentCapabilityLogs().filter((entry) => entry.runId === result.meta.runId).map((entry) => entry.stage)
  assert.ok(stages.includes('agent_unified_context_ready'))
  assert.ok(stages.includes('agent_unified_model_response'))
  assert.equal(stages.includes('agent_unified_tool_observed'), false)
  assert.equal(stages.includes('agent_unified_context'), false)
  assert.equal(stages.includes('agent_unified_agent_response'), false)
})

test('Context Builder keeps persona, memory, runtime facts, and historical music snapshots distinct', () => {
  const context = buildMoriContext({
    persona: 'Mori Persona',
    state: {
      ...base,
      conversationHistory: [{
        role: 'user', content: '这首歌我喜欢',
        playbackTrack: { title: '当时播放', artist: '播放歌手' },
        discussionTrack: { title: '当时讨论', artist: '讨论歌手' },
      }],
    },
    relevantMemory: {
      matches: [{
        id: 'memory-1', kind: 'moment', status: 'confirmed', source: 'user_moment', matchReason: 'TRACK_URI', confidence: 0.94,
        content: '用户喜欢下课后和老师聊天', context: '日语课', track: { title: '当前歌曲', artist: '歌手' }, evidence: [{ content: '用户说下课后聊得很开心' }],
      }],
      tasteProfile: [], associations: [],
    },
  })

  assert.match(context.messages[0].content, /Mori Persona/)
  assert.match(context.messages[0].content, /相关记忆/)
  assert.match(context.messages[0].content, /来源=user_moment/)
  assert.match(context.messages[0].content, /匹配=TRACK_URI/)
  assert.match(context.messages[0].content, /证据=用户说下课后聊得很开心/)
  assert.match(context.messages[0].content, /当前歌曲：当前歌曲 — 歌手/)
  assert.equal(context.messages[1].role, 'user')
  assert.equal(context.messages[1].content, '这首歌我喜欢')
  assert.match(context.messages[0].content, /发言时播放：当时播放 — 播放歌手/)
  assert.match(context.messages[0].content, /当时讨论：当时讨论 — 讨论歌手/)
  assert.equal(context.messages.at(-1).role, 'user')
  assert.equal(context.messages.at(-1).content, base.userMessage)
})

test('Context Builder prioritizes recent history and enforces the latest-message budget', () => {
  const history = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user', content: `history-${index}-${'x'.repeat(100)}`,
    playbackTrack: null, discussionTrack: null,
  }))
  const budget = { ...DEFAULT_CONTEXT_BUDGET, historyChars: 120, perMessageChars: 50, latestMessageChars: 24 }
  const context = buildMoriContext({
    persona: 'Persona',
    state: { ...base, userMessage: 'latest-' + 'y'.repeat(40), conversationHistory: history },
    relevantMemory: { matches: [], tasteProfile: [], associations: [] },
    budget,
  })
  const pastMessages = context.messages.slice(1, -1)

  assert.ok(pastMessages.length < history.length)
  assert.match(pastMessages.at(-1).content, /history-7/)
  assert.ok(pastMessages.reduce((length, message) => length + message.content.length, 0) <= budget.historyChars)
  assert.ok(context.messages.at(-1).content.length <= budget.latestMessageChars)
  assert.ok(context.budget.systemChars > 0)
})

test('Context Builder keeps retracted assistant music claims out of later model history', () => {
  const falseClaim = '《人间》是徐佳莹2015年的专辑。'
  const context = buildMoriContext({
    persona: 'Persona',
    state: {
      ...base,
      conversationHistory: [{ role: 'assistant', content: falseClaim, playbackTrack: null, discussionTrack: null }],
      conversationState: {
        ...base.conversationState,
        retractedFacts: [{ statement: falseClaim, reason: 'insufficient_evidence', lookupId: 'lookup-1', retractedAt: new Date().toISOString() }],
      },
    },
    relevantMemory: { matches: [], tasteProfile: [], associations: [] },
  })
  assert.equal(context.messages[1].content, '[上一条回复中的音乐事实已撤回，不得引用]')
  assert.match(context.messages[0].content, /已撤回音乐陈述/)
})

test('Context Builder carries the terminal action result and exact user-visible reply into the next turn', () => {
  const context = buildMoriContext({
    persona: 'Persona',
    state: {
      ...base,
      conversationState: {
        ...base.conversationState,
        lastActionResult: {
          actionId: null, tool: 'playback_control', status: 'REJECTED', errorCode: 'NO_CURRENT_TRACK',
          userVisibleReason: '这次没有发出音乐操作。', observedAt: Date.now(),
        },
      },
      conversationHistory: [{
        role: 'assistant', content: '这次没有找到你想听的歌曲。', playbackTrack: null, discussionTrack: null,
        musicAction: {
          actionId: 'action-1', type: 'music_request', policyStatus: 'AUTHORIZED', lifecycle: 'SETTLED',
          intent: 'SEARCH', query: '不存在的歌', outcome: 'NO_MATCH', errorCode: undefined,
          userVisibleReason: '这次没有找到你想听的歌曲。', selectedTrack: null, observedPlayback: null,
        },
      }],
    },
    relevantMemory: { matches: [], tasteProfile: [], associations: [] },
  })
  assert.match(context.messages[0].content, /Action action-1/)
  assert.match(context.messages[0].content, /生命周期=SETTLED/)
  assert.match(context.messages[0].content, /业务结果=NO_MATCH/)
  assert.match(context.messages[0].content, /该动作用户看到的结果：这次没有找到你想听的歌曲。/)
  assert.match(context.messages[0].content, /最近动作结果：Action 未创建；Tool=playback_control；状态=REJECTED；业务结果=—；错误码=NO_CURRENT_TRACK/)
})

test('Context Builder carries verified music knowledge into the next conversation turn', () => {
  const normalizedState = createAgentState({
    ...base,
    conversationState: { musicKnowledge: [{
      lookupId: 'lookup-context', entity: { type: 'track', name: '人间', artist: '徐佳莹' }, aspect: 'facts',
      facts: [{ id: 'fact-context', predicate: 'release_date', value: '2015-02-02', source: 'wikidata' }],
      content: [], providersChecked: ['wikidata'], retrievedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }] },
  })
  const context = buildMoriContext({
    persona: 'Mori Persona', relevantMemory: { matches: [], tasteProfile: [], associations: [] },
    state: normalizedState,
  })
  assert.match(context.system, /已验证音乐知识/)
  assert.match(context.system, /release_date=2015-02-02（wikidata）/)
})

test('unified rejected controls persist the actual rejection for the next turn', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '', model: 'unified-test', tokenUsage: null,
    toolCalls: [{ id: 'resume-without-track', name: 'playback_control', arguments: { command: 'RESUME', authorizationQuote: '继续播放' } }],
  }), { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({
    ...base, userMessage: '继续播放', currentTrack: null,
    playbackState: { status: 'none', currentTrack: null, previousTrack: null, availability: 'ready' },
  })
  assert.equal(result.action, undefined)
  assert.equal(result.conversationContext.conversationState.lastActionResult.status, 'REJECTED')
  assert.equal(result.conversationContext.conversationState.lastActionResult.errorCode, 'NO_CURRENT_TRACK')
  assert.ok(result.conversationContext.conversationState.lastActionResult.actionId)
  assert.match(result.finalResponse, /没有正在使用的歌曲/)
})

test('hidden playback controls still reach Policy and report NO_CURRENT_TRACK', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '', model: 'unified-test', tokenUsage: null,
    toolCalls: [{ id: 'hidden-resume', name: 'playback_control', arguments: { command: 'RESUME', authorizationQuote: '继续播放' } }],
  }), { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({
    ...base, userMessage: '继续播放', currentTrack: null,
    playbackState: { status: 'none', currentTrack: null, previousTrack: null, availability: 'ready' },
  })
  assert.equal(result.action, undefined)
  assert.equal(result.conversationContext.conversationState.lastActionResult.errorCode, 'NO_CURRENT_TRACK')
  assert.match(result.finalResponse, /没有正在使用的歌曲/)
})

test('unified runtime allows one read-only tool and feeds its observation back as a tool message', async () => {
  const requests = []
  const runtime = createMoriAgent(async (value) => {
    requests.push(value)
    if (requests.length === 1) return {
      content: '', model: 'unified-test', tokenUsage: { total_tokens: 9 },
      toolCalls: [{ id: 'memory-call-1', name: 'search_memory', arguments: { query: '日语课' } }],
    }
    return { content: '我记得你提过喜欢和日语老师聊天。', toolCalls: [], model: 'unified-test', tokenUsage: { total_tokens: 8 } }
  }, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '你还记得日语课吗？' })

  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].messages.map((message) => message.role), ['system', 'user', 'assistant', 'user', 'assistant', 'tool'])
  assert.equal(requests[1].messages[4].toolCalls[0].name, 'search_memory')
  assert.match(requests[1].messages[5].content, /用户喜欢下课后和老师聊天/)
  assert.deepEqual(requests[1].tools, [])
  assert.equal(result.finalResponse, '我记得你提过喜欢和日语老师聊天。')
  assert.equal(result.action, undefined)
})

test('music knowledge lookup reuses get_track_insight without an internal verifier model', async () => {
  const requests = []
  let lookupCalls = 0
  const runtime = createMoriAgent(async (value) => {
    requests.push(value)
    if (requests.length === 1) return {
      content: '', model: 'unified-test', tokenUsage: { total_tokens: 9 },
      toolCalls: [{ id: 'knowledge-call', name: 'get_track_insight', arguments: {
        entity: { type: 'track', name: '人间', artist: '徐佳莹' }, aspect: 'facts', refresh: true,
      } }],
    }
    return { content: '我确认她没有这首歌。', toolCalls: [], model: 'unified-test', tokenUsage: { total_tokens: 8 } }
  }, {
    runtime: 'unified', persona: 'Mori Persona', logSource: 'test',
    musicKnowledgeLookup: async (query) => {
      lookupCalls += 1
      assert.equal(query.refresh, true)
      return {
        lookupId: 'lookup-1', outcome: 'not_found', assessment: 'insufficient', facts: [],
        providersChecked: ['wikidata'], retrievedAt: new Date().toISOString(),
        responseConstraint: '我在Wikidata中没有查到与徐佳莹的《人间》精确匹配的记录。这里只能说明当前查询范围未找到，不能据此断言它绝对不存在。',
      }
    },
  })
  const result = await runtime.execute({ ...base, userMessage: '徐佳莹有《人间》这首歌吗？', currentTrack: null, playbackState: { status: 'none', currentTrack: null, previousTrack: null, availability: 'ready' } })

  assert.equal(result.success, true, result.error)
  assert.equal(requests.length, 1)
  assert.equal(lookupCalls, 1)
  assert.equal(result.meta.modelCalls, 1)
  assert.match(result.finalResponse, /当前查询范围未找到/)
  assert.doesNotMatch(result.finalResponse, /确认她没有/)
  assert.equal(result.conversationContext.conversationState.retractedFacts.length, 1)
  assert.equal(result.conversationContext.conversationState.retractedFacts[0].reason, 'insufficient_evidence')
})

test('unavailable external knowledge lookup is not exposed as an executable Tool', async () => {
  let request
  const unavailableLookup = Object.assign(async () => { throw new Error('must not call') }, {
    availability: { available: false, providers: [], supportedAspects: [], reason: 'NO_ALLOWED_PROVIDER' },
  })
  const runtime = createMoriAgent(async (value) => {
    request = value
    return { content: '这部分资料目前查不到。', toolCalls: [], model: 'unified-test', tokenUsage: null }
  }, { runtime: 'unified', persona: 'Mori Persona', musicKnowledgeLookup: unavailableLookup, logSource: 'test' })
  await runtime.execute({ ...base, currentTrack: null, playbackState: { status: 'none', currentTrack: null, previousTrack: null, availability: 'ready' }, userMessage: '这首歌的背景是什么？' })
  assert.equal(request.tools.some((tool) => tool.name === 'get_track_insight'), false)
})

test('unified runtime streams provisional text, tool status without reset, then final reply', async () => {
  let calls = 0
  const agentLlm = async () => { throw new Error('stream path expected') }
  agentLlm.stream = async (_request, onEvent) => {
    calls += 1
    if (calls === 1) {
      onEvent({ type: 'text_delta', delta: '我查查。' })
      return { content: '我查查。', model: 'stream-model', tokenUsage: null, toolCalls: [{ id: 'memory-call', name: 'search_memory', arguments: { query: '日语课' } }] }
    }
    onEvent({ type: 'text_delta', delta: '记得你刚上完日语课。' })
    return { content: '记得你刚上完日语课。', model: 'stream-model', tokenUsage: null, toolCalls: [] }
  }
  const runtime = createMoriAgent(agentLlm, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const events = []
  await runtime.execute({ ...base, userMessage: '你记得日语课吗？' }, { onStreamEvent: (event) => events.push(event) })

  assert.deepEqual(events.map((event) => event.type), ['delta', 'tool_start', 'delta'])
  assert.equal(events[0].text, '我查查。')
  assert.equal(events.at(-1).text, '记得你刚上完日语课。')
})

// 语义错误不再由第二个 LLM 裁决。这里验证可确定校验的证据边界；
// 否定、歧义、能力询问的真实模型行为由 conversation-cases 评估。
test('unified rejects a side effect with evidence not in the current turn without a second model', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => {
    calls += 1
    return { content: '我这就帮你暂停', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'unsafe-call', name: 'playback_control', arguments: { command: 'PAUSE', authorizationQuote: '历史中的暂停' } }] }
  }, { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '安静一点', conversationHistory: [] })
  assert.equal(result.success, true, result.error)
  assert.equal(calls, 1)
  assert.equal(result.meta.modelCalls, 1)
  assert.equal(result.action, undefined)
  assert.match(result.finalResponse, /没有发出音乐操作/)
  assert.doesNotMatch(result.finalResponse, /我这就帮你暂停/)
  assert.equal(result.conversationContext.conversationState.pendingProposal, null)
})

test('unified retries an empty no-action decision once with compact context', async () => {
  const requests = []
  const runtime = createMoriAgent(async (request) => {
    requests.push(request)
    if (requests.length === 1) return {
      content: '', toolCalls: [], model: 'budget-exhausted',
      tokenUsage: { completion_tokens: 500, total_tokens: 2000 },
      completion: { status: 'incomplete', finishReason: 'max_output_tokens', incompleteDetails: { reason: 'max_output_tokens' } },
    }
    return { content: '那今天听点轻松的？', toolCalls: [], model: 'retry-model', tokenUsage: { total_tokens: 20 }, completion: { status: 'completed', finishReason: 'stop', incompleteDetails: null } }
  }, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '好呀，你放吧', conversationHistory: [] })

  assert.equal(result.success, true, result.error)
  assert.equal(result.finalResponse, '那今天听点轻松的？')
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].messages.map((message) => message.role), ['system', 'user'])
  assert.equal(result.meta.modelCalls, 2)
})

test('unified falls back without an action after two empty decisions', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => {
    calls += 1
    return { content: '  ', toolCalls: [], model: 'empty-model', tokenUsage: null, completion: { status: 'incomplete', finishReason: 'length', incompleteDetails: { reason: 'length' } } }
  }, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '今天听什么好呢', conversationHistory: [] })

  assert.equal(result.success, true, result.error)
  assert.equal(calls, 2)
  assert.equal(result.action, undefined)
  assert.match(result.finalResponse, /没有整理好/)
  assert.equal(result.meta.modelCalls, 2)
})

test('unified never retries an incomplete response that already contains a tool call', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => {
    calls += 1
    return {
      content: '', model: 'incomplete-tool-model', tokenUsage: null,
      toolCalls: [{ id: 'partial-action', name: 'playback_control', arguments: { command: 'PAUSE', authorizationQuote: '暂停一下' } }],
      completion: { status: 'incomplete', finishReason: 'length', incompleteDetails: { reason: 'length' } },
    }
  }, { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '暂停一下', conversationHistory: [] })

  assert.equal(result.success, true, result.error)
  assert.equal(calls, 1)
  assert.equal(result.action, undefined)
  assert.match(result.finalResponse, /没有整理好/)
})

test('unified logs transport failure details before the run fails', async () => {
  const runtime = createMoriAgent(async () => { throw new Error('provider disconnected') }, {
    runtime: 'unified', persona: 'Mori Persona', logSource: 'test',
  })
  const result = await runtime.execute({ ...base, userMessage: '今天听什么好呢', conversationHistory: [] })
  const entry = recentCapabilityLogs().findLast((item) => item.runId === result.meta.runId && item.stage === 'agent_unified_transport_failed')

  assert.equal(result.success, false)
  assert.equal(entry.phase, 'initial')
  assert.equal(entry.error, 'provider disconnected')
  assert.equal(entry.receivedTextLength, 0)
  assert.ok(entry.promptChars > 0)
})

test('unified logs the readable input-intent-analysis-decision-tool-result flow', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '', model: 'flow-log-test', tokenUsage: null,
    toolCalls: [{ id: 'pause-flow', name: 'playback_control', arguments: { command: 'PAUSE', authorizationQuote: '暂停一下' } }],
  }), { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '暂停一下', conversationHistory: [] })
  const entries = recentCapabilityLogs().filter((entry) => entry.runId === result.meta.runId)
  const stages = entries.map((entry) => entry.stage)

  for (const stage of ['agent_flow_input', 'agent_flow_intent', 'agent_flow_analysis', 'agent_flow_decision', 'agent_flow_tool_call', 'agent_flow_tool_result', 'agent_flow_result']) {
    assert.ok(stages.includes(stage), `missing ${stage}`)
  }
  assert.equal(entries.find((entry) => entry.stage === 'agent_flow_intent').type, 'PLAYBACK_CONTROL')
  assert.equal(entries.find((entry) => entry.stage === 'agent_flow_analysis').authorizationQuoteInLatestMessage, true)
  const modelResult = entries.find((entry) => entry.stage === 'agent_unified_model_response')
  assert.equal(modelResult.runtimeStatus, 'SUCCESS')
  assert.equal(modelResult.selectedTool, 'playback_control')
  assert.equal(modelResult.actionStatus, 'DECIDED')
  // Policy/execution have not finished yet, but a valid side-effect candidate makes the task
  // observably pending rather than unknown.
  assert.equal(modelResult.userTaskStatus, 'PENDING')
})

test('unified runtime gates playback action and routes the approved action to Extension', async () => {
  let agentCalls = 0
  let authorizationCalls = 0
  const runtime = createMoriAgent(async () => ++agentCalls === 1
    ? {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'pause-call', name: 'playback_control', arguments: { command: 'PAUSE', authorizationQuote: '暂停一下' } }],
    }
    : { content: '我已把暂停请求交给播放器。', toolCalls: [], model: 'unified-test', tokenUsage: null },
  {
    runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test',
    actionAuthorizationLlm: async () => {
      authorizationCalls += 1
      return { data: {
        scene: 'LISTEN_REQUEST', meaning: '用户请求暂停播放', turnRelation: 'INDEPENDENT', reference: null,
        listeningRequest: { type: 'CONTROL', control: 'PAUSE', song: null, artist: null, preferences: [], excludeCurrentTrack: false },
        emotion: null, topic: null, communicativeAct: 'REQUEST', eventFrame: null,
        conversationState: { activeTopic: null, entities: [], facts: [], unresolvedContext: null },
        confidence: 0.99, ambiguity: null,
      }, model: 'auth-test', tokenUsage: null }
    },
  })
  const result = await runtime.execute({
    ...base,
    userMessage: '暂停一下',
    playbackState: { status: 'playing', currentTrack: base.currentTrack, previousTrack: null },
  })

  assert.equal(authorizationCalls, 0)
  assertAction(result.action, { type: 'playback_control', command: 'PAUSE' })
  assert.equal(result.success, true)
  assert.equal(result.finalResponse, '好，我先试着暂停，等播放器确认一下。')
})

test('unified runtime authorizes search and returns the existing Extension music action contract', async () => {
  let agentCalls = 0
  const runtime = createMoriAgent(async () => ++agentCalls === 1
    ? {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'search-call', name: 'search_music', arguments: { query: '言不由衷', authorizationQuote: '想听言不由衷', excludeCurrentTrack: false } }],
    }
    : { content: '我去找这首歌。', toolCalls: [], model: 'unified-test', tokenUsage: null },
  {
    runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test',
    actionAuthorizationLlm: async () => ({ data: {
      scene: 'LISTEN_REQUEST', meaning: '用户请求搜索歌曲', turnRelation: 'INDEPENDENT', reference: null,
      listeningRequest: { type: 'SEARCH', control: null, song: '言不由衷', artist: null, preferences: [], excludeCurrentTrack: false },
      emotion: null, topic: null, communicativeAct: 'REQUEST', eventFrame: null,
      conversationState: { activeTopic: null, entities: [], facts: [], unresolvedContext: null },
      confidence: 0.99, ambiguity: null,
    }, model: 'auth-test', tokenUsage: null }),
  })
  const result = await runtime.execute({ ...base, userMessage: '我想听言不由衷' })

  assertAction(result.action, { type: 'music_request', intent: 'SEARCH', query: '言不由衷', excludeUris: [], musicQuery: {
    entity: null, scope: { type: 'ALL_ACCESSIBLE', playlistId: null, playlistName: null }, filters: [], preferences: null,
    sort: [{ field: 'RELEVANCE', direction: 'DESC' }], exclusions: { uris: [] }, limit: 1,
  } })
  assert.equal(result.finalResponse, '我先把这个选歌请求交给播放器，等实际找到后再告诉你具体是哪一首。')
})

test('P0 pending client action ends after one conversation-model call without a final-response model call', async () => {
  let agentCalls = 0
  const runtime = createMoriAgent(async () => {
    agentCalls += 1
    return {
      content: '', model: 'unified-test', tokenUsage: { total_tokens: 10 },
      toolCalls: [{ id: 'pause-call', name: 'playback_control', arguments: { command: 'PAUSE', authorizationQuote: '暂停一下' } }],
    }
  }, {
    runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test',
    actionAuthorizationLlm: async () => ({ data: {
      scene: 'LISTEN_REQUEST', meaning: '用户请求暂停', turnRelation: 'INDEPENDENT', reference: null,
      listeningRequest: { type: 'CONTROL', control: 'PAUSE', song: null, artist: null, preferences: [], excludeCurrentTrack: false },
      emotion: null, topic: null, communicativeAct: 'REQUEST', eventFrame: null,
      conversationState: { activeTopic: null, entities: [], facts: [], unresolvedContext: null }, confidence: 1, ambiguity: null,
    }, model: 'auth-test', tokenUsage: { total_tokens: 5 } }),
  })
  const result = await runtime.execute({ ...base, userMessage: '暂停一下', conversationHistory: [] })

  assert.equal(agentCalls, 1)
  assertAction(result.action, { type: 'playback_control', command: 'PAUSE' })
  assert.equal(result.finalResponse, '好，我先试着暂停，等播放器确认一下。')
})

test('P1 pending client action exposes Tool status but does not stream the internal planned response', async () => {
  const agentLlm = async () => { throw new Error('stream path expected') }
  agentLlm.stream = async (_request, onEvent) => ({
    content: '', model: 'stream-model', tokenUsage: null,
    toolCalls: [{ id: 'next-call', name: 'playback_control', arguments: { command: 'NEXT', authorizationQuote: '切下一首' } }],
  })
  const runtime = createMoriAgent(agentLlm, {
    runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test',
    actionAuthorizationLlm: async () => ({ data: {
      scene: 'LISTEN_REQUEST', meaning: '用户请求下一首', turnRelation: 'INDEPENDENT', reference: null,
      listeningRequest: { type: 'CONTROL', control: 'NEXT', song: null, artist: null, preferences: [], excludeCurrentTrack: false },
      emotion: null, topic: null, communicativeAct: 'REQUEST', eventFrame: null,
      conversationState: { activeTopic: null, entities: [], facts: [], unresolvedContext: null }, confidence: 1, ambiguity: null,
    }, model: 'auth-test', tokenUsage: null }),
  })
  const events = []
  await runtime.execute({ ...base, userMessage: '切下一首', conversationHistory: [] }, { onStreamEvent: (event) => events.push(event) })

  assert.deepEqual(events.map((event) => event.type), ['tool_start'])
})

test('P1 music proposal is persisted as explicit non-executed state', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => {
    calls += 1
    return {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'proposal-call', name: 'propose_music', arguments: { query: '轻快', response: '要不要听点轻快的？' } }],
    }
  }, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '明天要上班，心情一般', conversationHistory: [] })

  assert.equal(calls, 1)
  assert.equal(result.action, undefined)
  assert.equal(result.finalResponse, '要不要听点轻快的？')
  assert.deepEqual(result.conversationContext.conversationState.pendingProposal, {
    type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION',
  })
})

test('P1 a completed music action clears the pending proposal', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '', model: 'unified-test', tokenUsage: null,
    toolCalls: [{ id: 'recommend-call', name: 'recommend_music', arguments: { query: '轻快', authorizationQuote: '想听轻快的', excludeCurrentTrack: false } }],
  }), { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({
    ...base, userMessage: '想听轻快的', conversationHistory: [],
    conversationState: { activeTopic: '放松', entities: [], facts: [], lastUserMessage: null, lastAssistantMessage: null, unresolvedContext: null, pendingProposal: { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION' } },
  })

  assert.equal(result.action.intent, 'RECOMMEND')
  assert.equal(result.conversationContext.conversationState.pendingProposal, null)
})

test('a rejected or ignored proposal expires after the immediately following turn', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '好，那我们先不听。', toolCalls: [], model: 'unified-test', tokenUsage: null,
  }), { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({
    ...base, userMessage: '不用了', conversationHistory: [],
    conversationState: { activeTopic: '放松', entities: [], facts: [], lastUserMessage: null, lastAssistantMessage: '要不要听点轻快的？', unresolvedContext: null, pendingProposal: { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION' } },
  })

  assert.equal(result.action, undefined)
  assert.equal(result.conversationContext.conversationState.pendingProposal, null)
})

test('propose_music cannot claim playback completion or omit the confirmation question', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => {
    calls += 1
    if (calls === 1) return {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'bad-proposal', name: 'propose_music', arguments: { query: '轻快', response: '已经给你播放轻快的歌了，要继续听吗？' } }],
    }
    return { content: '今晚先慢一点也好。', toolCalls: [], model: 'unified-test', tokenUsage: null }
  }, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '今天有点累', conversationHistory: [] })

  assert.equal(calls, 2)
  assert.equal(result.action, undefined)
  assert.equal(result.conversationContext.conversationState.pendingProposal, null)
  assert.equal(result.finalResponse, '今晚先慢一点也好。')
})

test('unified direct reply cannot claim that new music has already started', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '已经给你播放轻快的歌了。', toolCalls: [], model: 'unified-test', tokenUsage: null,
  }), { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '今天有点累', conversationHistory: [] })

  assert.equal(result.action, undefined)
  assert.equal(result.finalResponse, '我还没有开始新的播放。你想听什么，可以直接告诉我。')
})

test('unified runtime rejects all calls when the model returns multiple tools', async () => {
  const requests = []
  const runtime = createMoriAgent(async (value) => {
    requests.push(value)
    if (requests.length === 1) return {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [
        { id: 'memory-call', name: 'search_memory', arguments: { query: '日语课' } },
        { id: 'context-call', name: 'get_music_context', arguments: {} },
      ],
    }
    return { content: '我先一次处理一件事。', toolCalls: [], model: 'unified-test', tokenUsage: null }
  }, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '你记得我那首歌吗？' })

  assert.equal(requests.length, 1)
  assert.equal(result.action, undefined)
  assert.match(result.finalResponse, /没有整理好/)
})

test('decision contract rejects an unknown tool before execution without retrying a side effect candidate', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => {
    calls += 1
    return {
      content: '', model: 'unified-test', tokenUsage: null,
      toolCalls: [{ id: 'unknown-action', name: 'play_anything', arguments: {} }],
    }
  }, { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute({ ...base, userMessage: '随便放一首' })

  assert.equal(calls, 1)
  assert.equal(result.action, undefined)
  assert.match(result.finalResponse, /没有整理好/)
})

test('unified direct replies cannot claim an unexecuted playback change', async () => {
  const runtime = createMoriAgent(async () => ({
    content: '好的，我已经帮你暂停了。', toolCalls: [], model: 'unified-test', tokenUsage: null,
  }), { runtime: 'unified', persona: 'Mori Persona', logSource: 'test' })
  const result = await runtime.execute(base)

  assert.equal(result.finalResponse, '音乐还在继续。你想安静一下的话，告诉我一声，我可以替你暂停。')
})

for (const [userMessage, command] of [['先别让音乐响了', 'PAUSE'], ['接着刚才的听', 'RESUME'], ['跳到后面那一首', 'NEXT'], ['回去听刚才那一曲', 'PREVIOUS']]) {
  test(`Unified dispatches model-selected ${command} without keyword matching: ${userMessage}`, async () => {
    let calls = 0
    const runtime = createMoriAgent(async () => {
      calls++
      return { content: '', model: 'stub', toolCalls: [{ name: 'playback_control', arguments: { command, authorizationQuote: userMessage } }] }
    }, { runtime: 'unified', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test', actionAuthorizationLlm: async () => { throw new Error('重复语义调用') } })
    const result = await runtime.execute({ ...base, userMessage })
    assert.equal(result.success, true, result.error)
    assertAction(result.action, { type: 'playback_control', command })
    assert.equal(calls, 1)
    assert.equal(result.meta.modelCalls, 1)
  })
}


test('protocol JSON is never streamed; retry retains the song context and dispatches only a native call', async () => {
  const requests = [], events = []
  const musicQuery = {
    entity: { title: '纯友谊', artist: '徐佳莹', album: '声音的隐喻', version: null },
    scope: { type: 'ALL_ACCESSIBLE', playlistId: null, playlistName: null },
    filters: [], preferences: null, sort: [{ field: 'RELEVANCE', direction: 'DESC' }], exclusions: { uris: [] }, limit: 1,
  }
  const llm = async () => { throw new Error('stream expected') }
  llm.stream = async (request, emit) => {
    requests.push(request)
    if (requests.length === 1) {
      const parts = ['现在让我试试启动播放。', '\n```json\n', '{"recommend_music": {"query":"纯友谊"}}', '\n```']
      for (const delta of parts) emit({ type: 'text_delta', delta })
      return { content: parts.join(''), toolCalls: [], model: 'test' }
    }
    return { content: '', toolCalls: [{ id: 'native-search', name: 'search_music', arguments: { musicQuery } }], model: 'test' }
  }
  const runtime = createMoriAgent(llm, { runtime: 'unified', musicToolSchemaMode: 'compact', musicSearchMode: 'library', persona: 'Mori', logSource: 'test' })
  const result = await runtime.execute({ ...base, currentTrack: null, playbackState: { status: 'none', currentTrack: null, previousTrack: null, availability: 'ready' },
    userMessage: '你怎么不播放呀', conversationHistory: [{ role: 'user', content: '我们一起听纯友谊吧' }, { role: 'assistant', content: '好。' }],
  }, { onStreamEvent: event => events.push(event) })
  assert.equal(result.success, true, result.error)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].messages.slice(1), requests[0].messages.slice(1))
  assert.equal(result.action.intent, 'SEARCH')
  assert.equal(result.action.musicQuery.entity.title, '纯友谊')
  // 句级事实门：协议 JSON 所在句被扣留，只有它之前的正常句子流出。
  assert.doesNotMatch(events.map(event => event.text ?? '').join(''), /recommend_music|```|\{/)
})

test('repeated truncated protocol output fails closed without dispatch or visible JSON', async () => {
  let calls = 0
  const events = []
  const llm = async () => { calls++; return { content: '正在播放。 {"search_music":', toolCalls: [], model: 'test', completion: { status: 'incomplete', finishReason: 'length' } } }
  const runtime = createMoriAgent(llm, { runtime: 'unified', persona: 'Mori', logSource: 'test' })
  const result = await runtime.execute(base, { onStreamEvent: event => events.push(event) })
  assert.equal(calls, 2)
  assert.equal(result.action, undefined)
  assert.equal(result.finalResponse, '刚才没能完成你的请求。')
  assert.deepEqual(events, [{ type: 'delta', text: result.finalResponse }])
})

test('compact native call with an invalid enum never creates an action', async () => {
  const runtime = createMoriAgent(async () => ({ content: '', model: 'test', toolCalls: [{ id: 'bad', name: 'search_music', arguments: { musicQuery: { entity: null, scope: { type: 'INVALID', playlistId: null, playlistName: null }, filters: [], preferences: null, sort: [], exclusions: { uris: [] }, limit: 1 } } }] }), { runtime: 'unified', musicToolSchemaMode: 'compact', persona: 'Mori', logSource: 'test' })
  const result = await runtime.execute(base)
  assert.equal(result.action, undefined)
  assert.equal(result.meta.modelCalls, 1)
})

test('unverified music claims and false playback reports cannot authorize a play_music retry', async () => {
  for (const content of ['她演唱了《未经核实的作品》。', '已经帮你暂停了。']) {
    const requests = []
    const runtime = createMoriAgent(async request => {
      requests.push(request)
      return { content, toolCalls: [], model: 'test', tokenUsage: null }
    }, { runtime: 'langgraph', musicToolSchemaMode: 'flat', musicSearchMode: 'library', persona: 'Mori', logSource: 'test' })
    const result = await runtime.execute({ ...base, userMessage: '今天心情不错' })
    assert.ok(result.success, result.error)
    assert.ok(requests[0].tools.some(t => t.name === 'play_music'))
    assert.ok(requests.slice(1).every(request => !request.tools?.length))
    assert.ok(!result.action)
    assert.notEqual(result.finalResponse, content)
  }
})

const proposalTurn = {
  userMessage: '行啊 你试试', currentTrack: null,
  playbackState: { status: 'none', currentTrack: null, availability: 'ready' },
  conversationHistory: [
    { role: 'user', content: '今天先聊聊，不要老给我推歌' },
    { role: 'assistant', content: '好，听你说。' },
    { role: 'user', content: '金融项目 现在正在做的' },
    { role: 'assistant', content: '要不要听点轻快的？' },
  ],
  conversationState: { pendingProposal: { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION' } },
}

function localAgent(fetchImpl) {
  const agent = createAgentLlm({ fetchImpl, env: { MORI_LLM_ENDPOINT: 'http://localhost:11434/api/chat', MORI_LLM_API_STYLE: 'ollama_native', MORI_LLM_MODEL: 'qwen3.5:4b' } })
  return createMoriAgent(agent, { runtime: 'langgraph', musicToolSchemaMode: 'flat', persona: 'Mori', musicSearchMode: 'library', logSource: 'test' })
}

test('Ollama 500 before output reuses one retry, the unchanged proposal context and one action', async () => {
  const requests = []
  const runtime = localAgent(async (_, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) return Response.json({ error: 'XML syntax error on line 15: unexpected EOF' }, { status: 500 })
    return Response.json({ done: true, message: { tool_calls: [{ function: { name: 'play_music', arguments: { acceptProposal: true } } }] } })
  })
  const result = await runtime.execute(proposalTurn, { onStreamEvent() {} })
  assert.ok(result.success, result.error)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0], requests[1])
  assert.ok(requests[1].messages.some(m => m.content === proposalTurn.conversationHistory[0].content))
  assert.equal(result.action?.query, '轻快')
  const run = recentCapabilityLogs().filter(entry => entry.runId === result.meta.runId)
  assert.equal(run.find(entry => entry.stage === 'agent_unified_transport_failed').upstreamStatus, 500)
  assert.equal(run.find(entry => entry.stage === 'agent_unified_model_response').streamed, true)
  assert.equal(result.conversationContext.conversationState.pendingProposal, null)
  assert.equal(result.meta.modelCalls, 2)
})

test('Ollama retries stop on provider rejection, timeout, partial text, tool fragments or exhausted budget', async () => {
  for (const [create, expectedCalls, statusCode] of [
    [() => Response.json({ error: 'bad credentials' }, {status: 401}), 1, 502],
    [() => { throw new DOMException('timeout', 'TimeoutError') }, 1, 504],
    [() => new Response('{"message":{"content":"先说一句。"}}\n{"error":"broken"}'), 1, 502],
    [() => new Response('{"message":{"tool_calls":[{"function":{"name":"play_music"}}]}}\n{"error":"broken"}'), 1, 502],
    [() => new Response('{"message":'), 1, 502],
    [() => Response.json({ error: 'XML syntax error on line 15: unexpected EOF' }, { status: 500 }), 2, 502],
    [() => { throw new TypeError('fetch failed') }, 2, 502],
  ]) {
    let calls = 0
    const result = await localAgent(async () => { calls++; return create() }).execute(proposalTurn, { onStreamEvent() {} })
    assert.equal(calls, expectedCalls)
    assert.equal(result.statusCode, statusCode, result.error)
    assert.equal(result.success, false)
    assert.ok(!result.action)
  }
})

test('plain assistant suggestion is not a recorded proposal', async () => {
  const result = await localAgent(async () => Response.json({ done: true, message: { tool_calls: [{ function: { name: 'play_music', arguments: { acceptProposal: true } } }] } }))
    .execute({ ...proposalTurn, conversationState: {} })
  assert.ok(result.success, result.error)
  assert.ok(!result.action)
})

test('cancellation and read-only continuation failures do not replay decisions', async () => {
  const controller = new AbortController()
  let calls = 0
  const cancelled = await localAgent(async () => {
    calls++
    controller.abort()
    throw new TypeError('fetch failed')
  }).execute(proposalTurn, { signal: controller.signal })
  assert.equal(calls, 1)
  assert.equal(cancelled.success, false)
  calls = 0
  const result = await localAgent(async () => {
    if (++calls === 1) return Response.json({ done: true, message: { tool_calls: [
      { function: { name: 'propose_music', arguments: { query: '轻快', response: '已经播放了。' } } },
    ] } })
    return Response.json({ error: 'provider unavailable' }, { status: 500 })
  }).execute(proposalTurn)
  assert.equal(calls, 2)
  assert.equal(result.statusCode, 502)
  assert.ok(!result.action)
})

test('a replacement decision clears provisional text and only appends its verified suffix', async () => {
  const agent = async () => { throw new Error('expected streaming') }
  let calls = 0
  agent.stream = async (_, emit) => {
    const first = ++calls === 1
    const content = first ? '旧内容。' : '你好。很高兴见到你'
    emit({ type: 'text_delta', delta: content })
    return { content, model: 'test', toolCalls: [], completion: { status: first ? 'incomplete' : 'completed' } }
  }
  const events = []
  const result = await createMoriAgent(agent, { persona: 'Mori', logSource: 'test' })
    .execute(base, { onStreamEvent: e => events.push(e) })
  assert.equal(result.finalResponse, '你好。很高兴见到你')
  assert.deepEqual(events, [
    { type: 'delta', text: '旧内容。' }, { type: 'reset' },
    { type: 'delta', text: '你好。' }, { type: 'delta', text: '很高兴见到你' },
  ])
})

test('Ollama tool calls split across frames cannot bypass the one-tool contract', async () => {
  let calls = 0
  const runtime = localAgent(async () => {
    calls++
    return new Response(['甲', '乙'].map((title, index) => JSON.stringify({
      done: index === 1, message: { tool_calls: [{ function: { name: 'play_music', arguments: { title } } }] },
    })).join('\n'))
  })
  const result = await runtime.execute(proposalTurn, { onStreamEvent() {} })
  assert.equal(calls, 1)
  assert.ok(result.success, result.error)
  assert.equal(result.action, undefined)
  const invalid = recentCapabilityLogs().find(entry => entry.runId === result.meta.runId && entry.stage === 'agent_unified_model_invalid')
  assert.equal(invalid.reason, 'TOOL_CALL_COUNT')
})

test('a fact repair draft is published once after validation', async () => {
  const agent = async () => { throw new Error('expected streaming') }
  let calls = 0
  agent.stream = async (_, emit) => {
    const content = ++calls === 1 ? '她演唱了《未经核实的作品》。' : '你听到的哪一段最打动你？'
    emit({ type: 'text_delta', delta: content })
    return { content, model: 'test', toolCalls: [] }
  }
  const events = []
  const result = await createMoriAgent(agent, { persona: 'Mori', logSource: 'test' })
    .execute(base, { onStreamEvent: event => events.push(event) })
  assert.equal(calls, 2)
  assert.equal(result.finalResponse, '你听到的哪一段最打动你？')
  assert.deepEqual(events, [{ type: 'delta', text: result.finalResponse }])
})
