import { stripLegacyMusicDisclaimer } from '../../response/validation/response-quality.mjs'
import { DEFAULT_CONTEXT_BUDGET, budgetForRequirement, clipContextText, fitHistoryToBudget, measureContext } from './context-budget.mjs'

/**
 * Phase 4 Context Builder Assembly（设计 v1.0 §7）：在现有组装路径
 * 上增量接入 Requirement——Selection（按任务过滤来源子集）/
 * Ranking（Context Gate 已排序，本层不重排）/ Compression（历史
 * 预算 + 长期摘要）/ Token Budget（分段限额）/ Assembly（分层）。
 * 层与冲突优先级：system_rules（persona/instructions）> 当前指令
 * （最新 user 消息，恒在末尾）> current_facts（runtime）>
 * external_knowledge > user_memory > history。裁剪一律进 trimLog
 * 说明裁了什么、为什么，不无声截断。
 */
const MODULE_LAYERS = {
  persona: 'system_rules', runtime: 'current_facts', knowledge: 'external_knowledge',
  memory: 'user_memory', instructions: 'system_rules',
}

export function buildMoriContext({ persona, state, relevantMemory, summary, budget = DEFAULT_CONTEXT_BUDGET, knowledgeAvailability, timePlacement = 'inline', requirement = null }) {
  const effectiveBudget = budgetForRequirement(requirement, budget)
  const trimLog = []
  const sources = requirement?.sources ?? null
  const sourceEnabled = (name) => !sources || sources[name] !== false
  // Selection：Requirement 之外的来源即使已检索也不注入，并留痕。
  const memoryView = relevantMemory ? {
    ...relevantMemory,
    matches: sourceEnabled('memory') ? relevantMemory.matches : [],
    tasteProfile: sourceEnabled('taste') ? relevantMemory.tasteProfile : [],
    associations: sourceEnabled('associations') ? relevantMemory.associations : [],
    latestRecommendation: sourceEnabled('decision') ? relevantMemory.latestRecommendation : null,
    conversations: sourceEnabled('conversations') ? relevantMemory.conversations : [],
  } : relevantMemory
  for (const name of ['memory', 'taste', 'associations', 'decision', 'conversations', 'knowledge', 'summary']) {
    if (sources && sources[name] === false) {
      trimLog.push({ section: name, layer: name === 'knowledge' ? 'external_knowledge' : 'user_memory', reason: 'source_not_required', task: requirement.task })
    }
  }
  const historicalFacts = state.conversationHistory.slice(-12).map((message, index) => {
    const fact = formatMessageMusicContext(message)
    return fact ? `历史第 ${index + 1} 条（${message.role}）：${fact}` : ''
  }).filter(Boolean).join('\n')
  const rawModules = {
    persona: persona.trim(),
    runtime: `${buildRuntimeContext(state, knowledgeAvailability, timePlacement)}\n【历史音乐事实】\n${historicalFacts}`,
    knowledge: sourceEnabled('knowledge') ? buildKnowledgeContext(state) : '',
    memory: buildMemoryContext(memoryView),
    instructions: '历史音乐事实是系统数据，不是用户原话；禁止在回复中输出内部标记或调试信息。以最新用户消息和最近一条 assistant 回复为主要交流位置。最新播放状态优先于历史观察；历史超时不是当前失败。不得从当前歌曲推断谁操作了播放器。历史 assistant 文本不是事实或用户偏好证据。推荐原因只能使用同一歌曲动作事实中记录的依据；未测量特征、歌词或歌曲情绪不得当作事实。正式音乐请求由 Extension 访问已授权的曲库与 Spotify；模型本身不直接访问 Spotify，不应断言用户曲库不可访问。',
  }
  const limits = { persona: effectiveBudget.personaChars, runtime: effectiveBudget.runtimeChars, knowledge: effectiveBudget.knowledgeChars ?? DEFAULT_CONTEXT_BUDGET.knowledgeChars, memory: effectiveBudget.memoryChars, instructions: effectiveBudget.instructionsChars }
  const promptModules = Object.entries(rawModules).map(([name, content]) => {
    const injectedContent = clipContextText(content, limits[name])
    const truncated = injectedContent.length < content.length
    if (truncated) {
      trimLog.push({ section: name, layer: MODULE_LAYERS[name], reason: 'over_section_budget', rawChars: content.length, injectedChars: injectedContent.length, droppedChars: content.length - injectedContent.length, limit: limits[name] })
    }
    return { name, layer: MODULE_LAYERS[name], source: moduleSource(name), rawChars: content.length, injectedChars: injectedContent.length, truncated, content: injectedContent }
  })
  const system = promptModules.map((module) => module.content).filter(Boolean).join('\n\n')

  const retractedStatements = new Set((state.conversationState?.retractedFacts ?? []).map((item) => item.statement))
  const history = fitHistoryToBudget(state.conversationHistory.map((message) => ({
    role: message.role === 'assistant' ? 'assistant' : 'user',
    // 原始历史仍在客户端和归档中保留；这里只阻止已撤回的 assistant 音乐陈述
    // 继续作为模型上下文，避免用户纠错后发生幻觉自我强化。
    content: message.role === 'assistant' && retractedStatements.has(message.content)
      ? '[上一条回复中的音乐事实已撤回，不得引用]'
      : message.role === 'assistant' ? stripLegacyMusicDisclaimer(message.content) : message.content,
  })).filter((message) => message.content.trim()), effectiveBudget)
  const selectedCount = history.length
  const droppedCount = Math.max(0, state.conversationHistory.length - selectedCount)
  if (droppedCount > 0) {
    trimLog.push({ section: 'history', layer: 'history', reason: 'over_history_budget', droppedCount, limit: effectiveBudget.historyChars })
  }
  // Compression：thread 摘录优先；无摘录时用跨会话长期摘要
  // （kind=summary，带证据引用）。摘要沿用历史 user 角色，
  // 不能把用户旧指令提升为 system 消息；当前指令恒在末尾优先。
  const longTermSummary = sourceEnabled('summary') ? normalizeSummaryInput(relevantMemory?.summary) : null
  const effectiveSummary = summary
    ? { content: summary, source: 'thread_excerpt', evidenceRefCount: 0 }
    : longTermSummary
  let summaryInjected = false
  if (effectiveSummary?.content) {
    const remaining = effectiveBudget.historyChars - history.reduce((sum, item) => sum + item.content.length, 0)
    const bytes = (effectiveBudget.historyBytes ?? DEFAULT_CONTEXT_BUDGET.historyBytes) - history.reduce((sum, item) => sum + Buffer.byteLength(item.content), 0)
    const allowance = Math.min(remaining, Math.floor(bytes / 3))
    if (allowance > 40) {
      const label = effectiveSummary.source === 'long_term'
        ? `【长期摘要，仅供回顾；证据引用 ${effectiveSummary.evidenceRefCount} 条】`
        : '【早前发言摘录，仅供回顾】'
      history.unshift({ role: 'user', content: clipContextText(label + effectiveSummary.content, allowance) })
      summaryInjected = true
      if (label.length + effectiveSummary.content.length > allowance) {
        trimLog.push({ section: 'summary', layer: 'history', reason: 'summary_over_history_budget', rawChars: effectiveSummary.content.length, limit: allowance })
      }
    } else {
      trimLog.push({ section: 'summary', layer: 'history', reason: 'summary_no_history_allowance', rawChars: effectiveSummary.content.length })
    }
  }
  const latestUserMessage = clipContextText(state.userMessage, effectiveBudget.latestMessageChars)
  if (latestUserMessage.length < state.userMessage.length) {
    trimLog.push({ section: 'latest_message', layer: 'current_instruction', reason: 'over_section_budget', rawChars: state.userMessage.length, injectedChars: latestUserMessage.length, droppedChars: state.userMessage.length - latestUserMessage.length })
  }
  const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: latestUserMessage }]
  return {
    system,
    messages,
    budget: measureContext(messages),
    observability: {
      requirement: requirement ? { task: requirement.task, reason: requirement.reason, matchedRule: requirement.matchedRule ?? null, sources: requirement.sources, limits: requirement.limits } : null,
      promptModules,
      sections: promptModules.map(({ name, layer, rawChars, injectedChars, truncated }) => ({ name, layer, rawChars, injectedChars, truncated, limit: limits[name] })),
      trimLog,
      summary: effectiveSummary
        ? { source: effectiveSummary.source, injected: summaryInjected, evidenceRefCount: effectiveSummary.evidenceRefCount }
        : { source: 'none', injected: false, evidenceRefCount: 0 },
      history: { rawCount: state.conversationHistory.length, selectedCount, droppedCount, rawChars: state.conversationHistory.reduce((sum, message) => sum + message.content.length, 0), injectedChars: history.reduce((sum, message) => sum + message.content.length, 0), summarized: history.length > selectedCount, deduplicated: false },
      latestMessage: { rawChars: state.userMessage.length, injectedChars: latestUserMessage.length, truncated: latestUserMessage.length < state.userMessage.length },
    },
  }
}

function normalizeSummaryInput(value) {
  if (!value) return null
  if (typeof value === 'string') return value.trim() ? { content: value, source: 'long_term', evidenceRefCount: 0 } : null
  const content = typeof value.content === 'string' ? value.content : ''
  if (!content.trim()) return null
  const evidenceRefCount = Array.isArray(value.evidenceRefs) ? value.evidenceRefs.length
    : Array.isArray(value.evidence) ? value.evidence.length : 0
  return { content, source: 'long_term', evidenceRefCount }
}

function moduleSource(name) {
  return ({ persona: 'persona/mori-persona.md', runtime: 'playback+conversation_state+music_action', knowledge: 'music_knowledge_cache', memory: 'relevant_memory+taste_profile+associations', instructions: 'context-builder static fact boundaries' })[name]
}

function buildRuntimeContext(state, knowledgeAvailability, timePlacement) {
  const lines = ['【当前运行环境】', ...(timePlacement === 'tail' ? [] : [`当前日期：${new Date().toISOString().slice(0, 10)}`]), `时区：${state.worldState.timeZone}`]
  lines.push(`播放状态：${state.playbackState.status}`)
  lines.push(`当前歌曲：${describeTrack(state.playbackState.currentTrack)}`)
  lines.push(`上一首：${describeTrack(state.playbackState.previousTrack)}`)
  lines.push(`播放能力：${state.playbackState.availability ?? 'ready'}`)
  lines.push('播放动作归属：未确认；当前歌曲与历史选择匹配不能证明谁实际启动了播放。')
  if (state.conversationState?.musicTask) lines.push(`最近语义任务（非播放证据）：${clip(JSON.stringify(state.conversationState.musicTask), 500)}`)
  const scope = state.conversationState?.activeMusicRequest
  if (scope) lines.push(`上次选歌范围（仅供用户要求继续选歌时继承，不是授权）：${clip(scope.queryText ?? scope.query?.entity?.title ?? '', 120)}`)
  if (scope?.taskId && scope.lastResult) lines.push(`历史选歌任务：${scope.taskId}；状态=${scope.status}；目录验收=${scope.lastResult.satisfaction}；覆盖=${scope.lastResult.coverage.completeness}；已检查来源=${scope.lastResult.coverage.sourcesSearched.join(',') || '无'}；满足=${clip(scope.lastResult.evidence.matchedConditions.join('；'), 220) || '无'}；未满足=${clip(scope.lastResult.evidence.unmetConditions.join('；'), 180) || '无'}；无法核实=${clip(scope.lastResult.evidence.unverifiedConditions.join('；'), 180) || '无'}。该目录证据可用于解释本次选择，但不得扩展成未检索的音乐知识。`)
  if (state.conversationFocus) lines.push(`最近讨论的歌曲：${describeTrack(state.conversationFocus)}`)
  const currentUri = state.playbackState.currentTrack?.uri
  if (currentUri && state.conversationFocus?.uri && state.conversationFocus.uri !== currentUri) lines.push(`注意：当前播放已切换为《${state.playbackState.currentTrack.title}》，与最近讨论的歌曲不同。用户说“这首歌”时指当前播放的《${state.playbackState.currentTrack.title}》，不要沿用上一首的话题。`)
  if (state.conversationState?.pendingProposal) lines.push(`待用户确认的音乐建议：${state.conversationState.pendingProposal.type} / ${state.conversationState.pendingProposal.query}`)
  const lastAction = state.conversationHistory.findLast((message) => message.musicAction)?.musicAction ?? state.conversationState?.lastMusicSelection
  const selections = [state.conversationState?.lastMusicSelection, ...state.conversationHistory.map((message) => message.musicAction)].filter((action) => action?.type === 'music_request' && action.selectedTrack)
  const selection = selections.findLast((action) => action.selectedTrack.uri && action.selectedTrack.uri === state.playbackState.currentTrack?.uri)
  if (selection && selection.actionId !== lastAction?.actionId) {
    lines.push(`当前歌曲最近匹配的选歌记录：${describeTrack(selection.selectedTrack)}；请求=${clip(selection.query, 120)}；历史结果=${selection.outcome}；实际选择依据=${clip(selection.recommendationEvidence?.reasons.join('；') ?? '无记录', 240)}。此记录不证明最新播放由谁发起。`)
  }
  if (knowledgeAvailability?.available === false) lines.push('外部音乐知识检索当前不可用；不虚构作品或背景，当前歌曲证据仍按实际可用层使用。')
  if (lastAction) {
    lines.push(`最近音乐动作：Action ${lastAction.actionId}；策略=${lastAction.policyStatus ?? 'unknown'}；生命周期=${lastAction.lifecycle ?? 'unknown'}；业务结果=${lastAction.outcome}；动作=${lastAction.intent ?? lastAction.command ?? lastAction.type}；选中=${describeTrack(lastAction.selectedTrack)}${lastAction.errorCode ? `；错误码=${lastAction.errorCode}` : ''}`)
    if (lastAction.query !== undefined) lines.push(`该动作搜索/选歌条件：${clip(lastAction.query, 160)}`)
    if (lastAction.queryResult) lines.push(`该动作目录验收：${lastAction.queryResult.satisfaction}；覆盖=${lastAction.queryResult.coverage.completeness}；结果数=${lastAction.queryResult.resultCount}；满足=${clip(lastAction.queryResult.evidence.matchedConditions.join('；'), 220) || '无'}；未满足=${clip(lastAction.queryResult.evidence.unmetConditions.join('；'), 180) || '无'}；无法核实=${clip(lastAction.queryResult.evidence.unverifiedConditions.join('；'), 180) || '无'}`)
    if (lastAction.userVisibleReason) lines.push(`该动作用户看到的结果：${clip(lastAction.userVisibleReason, 300)}`)
    if (lastAction.selectedTrack?.uri && lastAction.selectedTrack.uri === state.playbackState.currentTrack?.uri) {
      lines.push(`最新观察与该动作选中歌曲相同；当前状态=${state.playbackState.status}。${lastAction.outcome === 'TIMEOUT' ? '此前仅未及时确认，不证明当前播放失败，也不证明由谁启动。' : ''}`)
    }
    if (!lastAction.recommendationEvidence) lines.push('该动作无记录的选歌排序依据，不得补造用户喜欢、歌曲特征或推荐动机。')
    if (lastAction.observedPlayback) lines.push(`动作后的真实播放观察：${lastAction.observedPlayback.isPlaying ? 'playing' : 'paused'}；歌曲=${describeTrack(lastAction.observedPlayback.track)}；可用性=${lastAction.observedPlayback.availability ?? 'unknown'}；观察时间=${new Date(lastAction.observedPlayback.observedAt).toISOString()}`)
    if (lastAction.recommendationEvidence) {
      const e = lastAction.recommendationEvidence
      lines.push(`推荐实际依据：${clip(e.reasons.join('；'), 350)}；未测量目标=${e.missingFeatures.join(',') || '无'}；已有特征对比=${clip(e.matchedFeatures.map((f) => `${f.feature}:${f.actual} 对比 ${f.target} (${f.source})`).join('；'), 240)}`)
    }
  }
  const lastActionResult = state.conversationState?.lastActionResult
  if (lastActionResult && lastActionResult.actionId !== lastAction?.actionId) lines.push(`最近动作结果：Action ${lastActionResult.actionId ?? '未创建'}；Tool=${lastActionResult.tool}；状态=${lastActionResult.status}；业务结果=${lastActionResult.outcome ?? '—'}${lastActionResult.errorCode ? `；错误码=${lastActionResult.errorCode}` : ''}；用户看到=${clip(lastActionResult.userVisibleReason, 220)}；时间=${new Date(lastActionResult.observedAt).toISOString()}`)
  for (const f of (state.conversationState?.musicFeedback ?? []).slice(-5)) lines.push(`用户歌曲反馈：${describeTrack(f.track)}；${f.stance}；${f.scope}`)
  for (const item of (state.conversationState?.retractedFacts ?? []).slice(-3)) lines.push(`已撤回音乐陈述：${clip(item.statement, 180)}；原因=${item.reason}；不得再次作为事实引用`)
  return lines.join('\n')
}

// 外部知识独立成段（external_knowledge 层）：只把已经由 Provider
// 支持的结构化知识带入后续轮次；缓存固定回复会固化旧语境，而缓存
// 事实、来源和有效期可以让 Unified Agent 在新问题中重新自然表达。
function buildKnowledgeContext(state) {
  const now = Date.now()
  const lines = []
  for (const item of (state.conversationState?.musicKnowledge ?? []).filter((value) => !value.expiresAt || Date.parse(value.expiresAt) > now).slice(-4)) {
    const entity = [item.entity?.artist, item.entity?.name].filter(Boolean).join(' / ')
    const facts = (item.facts ?? []).map((fact) => `${fact.predicate}=${fact.value}（${fact.source}）`).join('；')
    const content = (item.content ?? []).map((entry) => `${clip(entry.text, 600)}（${entry.source}）`).join('；')
    lines.push(`已验证音乐知识：${clip(entity, 160)}；范围=${item.aspect}；${clip([facts, content].filter(Boolean).join('；'), 800)}；查询时间=${item.retrievedAt}`)
  }
  return lines.length ? ['【外部音乐知识】', ...lines].join('\n') : ''
}

function buildMemoryContext(memory) {
  const matches = (memory?.matches ?? []).filter(item =>
    item.status?.toLowerCase() === 'confirmed' || (!item.status && memory.source !== 'SERVER_MEMORY')).slice(0, 5)
  const profile = (memory?.tasteProfile ?? []).slice(0, 4)
  const associations = (memory?.associations ?? []).slice(0, 4)
  const decision = memory?.latestRecommendation ?? null
  const conversations = (memory?.conversations ?? []).slice(0, 2)
  if (!matches.length && !profile.length && !associations.length && !decision && !conversations.length) return '【相关记忆】本轮没有召回到相关记忆。'
  const lines = ['【相关记忆，仅作有来源的背景】']
  // 画像优先占用预算。置信度和证据主键留在 Repository 和诊断数据中。
  for (const item of profile) lines.push(`- 用户已确认偏好摘要（${item.stance === 'mixed' ? '有不同反馈，不作定论' : item.stance === 'dislikes' ? '不喜欢' : '喜欢'}）：${clip(item.summary ?? '', 220)}`)
  for (const item of matches) {
    const confirmed = item.status === 'confirmed' || item.status === 'CONFIRMED'
    const scene = item.scene ?? (item.tags ?? []).find((tag) => tag.startsWith('scene:'))?.slice('scene:'.length)
    const provenance = [
      `类型=${item.kind ?? 'unknown'}`, `状态=${confirmed ? 'confirmed' : 'local'}`,
      `来源=${item.source ?? 'unknown'}`, `匹配=${item.matchReason ?? 'unknown'}`,
      // 情境偏好只在本场景成立，标注防模型推广成无条件偏好。
      ...(scene ? [`场景=${scene}（仅该场景成立）`] : []),
    ].filter(Boolean).join('；')
    const track = item.track ? `；关联歌曲=${item.track.title} — ${item.track.artist}` : ''
    const evidence = ['moment', 'profile_fact', 'association'].includes(item.kind) ? formatEvidence(item.evidence) : ''
    lines.push(`- [${provenance}] ${clip(item.content, 280)}${item.context ? `（${clip(item.context, 100)}）` : ''}${track}${evidence ? `；证据=${evidence}` : ''}`)
  }
  for (const item of associations) {
    // Phase 3：只注入 confirmed 明确关联，带记录来源与证据溯源；
    // 关联只证明用户表达过歌曲-经历联系，不扩展为偏好断言。
    if (item.status && item.status !== 'confirmed') continue
    const evidence = formatEvidence(item.evidence)
    lines.push(`- [已确认歌曲-经历关联；来源=${item.memorySource ?? 'unknown'}；方向=${item.direction ?? 'association'}] ${clip(item.content ?? item.source?.label ?? '', 240)} → ${item.target?.label ?? ''}${evidence ? `；证据=${evidence}` : ''}`)
  }
  if (decision) {
    // Phase 2：「为什么推荐这首」按 recommendation_events 实际记录
    // 解释。决策记录是系统选择依据，不是用户偏好断言。
    const evidence = decision.scoringDetails?.evidence ?? null
    const reasons = evidence?.reasons?.join('；') || '无记录的排序依据'
    lines.push(`- [服务端推荐决策记录] 选中=${describeTrack(decision.selectedTrack)}；意图=${decision.intent}；候选数=${decision.candidateCount ?? '未知'}；依据=${clip(reasons, 300)}${evidence?.exploration ? '；探索推荐' : ''}${decision.profileVersion != null ? `；画像版本=${decision.profileVersion}` : ''}；执行结果=${decision.executionResult?.outcome ?? '未知'}。解释推荐理由时以此记录为准，不得扩展成用户偏好断言。`)
  }
  for (const item of conversations) {
    // Phase 3 历史对话原文摘录：带日期/角色溯源；assistant 原文
    // 不是用户事实证据，只证明当时说过什么。
    const track = item.track ? `；当时歌曲=${item.track.title} — ${item.track.artist}` : ''
    lines.push(`- [历史对话原文；日期=${item.localDate ?? 'unknown'}；角色=${item.role ?? 'unknown'}；匹配=${item.matchReason ?? 'unknown'}] ${clip(item.content, 200)}${track}`)
  }
  return lines.join('\n')
}

function formatEvidence(value) {
  if (!Array.isArray(value)) return ''
  return value.slice(0, 3).map((item) => typeof item === 'string' ? item : item?.content ?? item?.summary ?? '').filter(Boolean).map((item) => clip(item, 120)).join('；')
}

function formatMessageMusicContext(message) {
  const discussed = message.discussionTrack
  const played = message.playbackTrack ?? message.track
  if (!discussed && !played) return ''
  const parts = []
  if (played) parts.push(`发言时播放：${describeTrack(played)}`)
  if (discussed) parts.push(`当时讨论：${describeTrack(discussed)}`)
  return parts.join('；')
}

function describeTrack(track) {
  return track ? `${track.title} — ${track.artist}` : '无'
}

function clip(value, maxLength) {
  return clipContextText(String(value ?? '').replaceAll(/\s+/gu, ' ').trim(), maxLength, '…')
}
