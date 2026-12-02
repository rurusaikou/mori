import { DEFAULT_CONTEXT_BUDGET, clipContextText, fitHistoryToBudget, measureContext } from './context-budget.mjs'

/** Build layered system context while keeping the actual conversation as role messages. */
export function buildMoriContext({ persona, state, relevantMemory, budget = DEFAULT_CONTEXT_BUDGET }) {
  const historicalFacts = state.conversationHistory.slice(-12).map((message, index) => {
    const fact = formatMessageMusicContext(message)
    return fact ? `历史第 ${index + 1} 条（${message.role}）：${fact}` : ''
  }).filter(Boolean).join('\n')
  const system = [
    clipContextText(persona.trim(), budget.personaChars),
    clipContextText(`${buildRuntimeContext(state)}\n【历史音乐事实】\n${historicalFacts}`, budget.runtimeChars),
    clipContextText(buildMemoryContext(relevantMemory), budget.memoryChars),
    clipContextText('历史音乐事实是系统数据，不是用户原话；禁止在回复中输出内部标记或调试信息。以最新用户消息和最近一条 assistant 回复为主要交流位置。推荐原因只能使用动作事实中记录的依据；未测量特征、歌词或歌曲情绪不得当作事实。正式音乐请求由 Extension 访问已授权的曲库与 Spotify；模型本身不直接访问 Spotify，不应断言用户曲库不可访问。', budget.instructionsChars),
  ].filter(Boolean).join('\n\n')

  const retractedStatements = new Set((state.conversationState?.retractedFacts ?? []).map((item) => item.statement))
  const history = fitHistoryToBudget(state.conversationHistory.map((message) => ({
    role: message.role === 'assistant' ? 'assistant' : 'user',
    // 原始历史仍在客户端和归档中保留；这里只阻止已撤回的 assistant 音乐陈述
    // 继续作为模型上下文，避免用户纠错后发生幻觉自我强化。
    content: message.role === 'assistant' && retractedStatements.has(message.content)
      ? '[上一条回复中的音乐事实已撤回，不得引用]'
      : message.content,
  })), budget)
  const latestUserMessage = clipContextText(state.userMessage, budget.latestMessageChars)
  const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: latestUserMessage }]
  return {
    system,
    messages,
    budget: measureContext(messages),
  }
}

function buildRuntimeContext(state) {
  const lines = ['【当前运行环境】', `当前时间：${new Date().toISOString()}`, `时区：${state.worldState.timeZone}`]
  lines.push(`播放状态：${state.playbackState.status}`)
  lines.push(`当前歌曲：${describeTrack(state.playbackState.currentTrack)}`)
  lines.push(`上一首：${describeTrack(state.playbackState.previousTrack)}`)
  lines.push(`播放能力：${state.playbackState.availability ?? 'ready'}`)
  if (state.conversationFocus) lines.push(`最近讨论的歌曲：${describeTrack(state.conversationFocus)}`)
  if (state.conversationState?.pendingProposal) lines.push(`待用户确认的音乐建议：${state.conversationState.pendingProposal.type} / ${state.conversationState.pendingProposal.query}`)
  const lastAction = state.conversationHistory.findLast((message) => message.musicAction)?.musicAction
  if (lastAction) {
    lines.push(`最近音乐动作：Action ${lastAction.actionId}；策略=${lastAction.policyStatus ?? 'unknown'}；生命周期=${lastAction.lifecycle ?? 'unknown'}；业务结果=${lastAction.outcome}；动作=${lastAction.intent ?? lastAction.command ?? lastAction.type}；选中=${describeTrack(lastAction.selectedTrack)}${lastAction.errorCode ? `；错误码=${lastAction.errorCode}` : ''}`)
    if (lastAction.userVisibleReason) lines.push(`该动作用户看到的结果：${clip(lastAction.userVisibleReason, 240)}`)
    if (lastAction.observedPlayback) lines.push(`动作后的真实播放观察：${lastAction.observedPlayback.isPlaying ? 'playing' : 'paused'}；歌曲=${describeTrack(lastAction.observedPlayback.track)}；可用性=${lastAction.observedPlayback.availability ?? 'unknown'}；观察时间=${new Date(lastAction.observedPlayback.observedAt).toISOString()}`)
    if (lastAction.recommendationEvidence) {
      const e = lastAction.recommendationEvidence
      lines.push(`推荐实际依据：${e.reasons.join('；')}；未测量目标=${e.missingFeatures.join(',') || '无'}；已有特征对比=${e.matchedFeatures.map((f) => `${f.feature}:${f.actual} 对比 ${f.target} (${f.source})`).join('；')}`)
    }
  }
  const lastActionResult = state.conversationState?.lastActionResult
  if (lastActionResult) lines.push(`最近动作结果：Action ${lastActionResult.actionId ?? '未创建'}；Tool=${lastActionResult.tool}；状态=${lastActionResult.status}；业务结果=${lastActionResult.outcome ?? '—'}${lastActionResult.errorCode ? `；错误码=${lastActionResult.errorCode}` : ''}；用户看到=${clip(lastActionResult.userVisibleReason, 220)}；时间=${new Date(lastActionResult.observedAt).toISOString()}`)
  for (const f of (state.conversationState?.musicFeedback ?? []).slice(-5)) lines.push(`用户歌曲反馈：${describeTrack(f.track)}；${f.stance}；${f.scope}`)
  for (const item of (state.conversationState?.retractedFacts ?? []).slice(-3)) lines.push(`已撤回音乐陈述：${clip(item.statement, 180)}；原因=${item.reason}；不得再次作为事实引用`)
  return lines.join('\n')
}

function buildMemoryContext(memory) {
  const matches = (memory?.matches ?? []).slice(0, 5)
  const profile = (memory?.tasteProfile ?? []).slice(0, 4)
  const associations = (memory?.associations ?? []).slice(0, 4)
  if (!matches.length && !profile.length && !associations.length) return '【相关记忆】本轮没有召回到相关记忆。'
  const lines = ['【相关记忆，仅作有来源的背景】']
  for (const item of matches) {
    const confirmed = item.status === 'confirmed' || item.status === 'CONFIRMED'
    const provenance = [
      `类型=${item.kind ?? 'unknown'}`, `状态=${confirmed ? 'confirmed' : 'candidate'}`,
      `来源=${item.source ?? 'unknown'}`, `匹配=${item.matchReason ?? 'unknown'}`,
      Number.isFinite(item.confidence) ? `置信度=${item.confidence}` : null,
    ].filter(Boolean).join('；')
    const track = item.track ? `；关联歌曲=${item.track.title} — ${item.track.artist}` : ''
    const evidence = formatEvidence(item.evidence)
    lines.push(`- [${provenance}] ${clip(item.content, 280)}${item.context ? `（${clip(item.context, 100)}）` : ''}${track}${evidence ? `；证据=${evidence}` : ''}`)
  }
  for (const item of profile) lines.push(`- [音乐偏好派生；证据 ID=${(item.evidenceIds ?? []).join(',') || 'none'}] ${item.dimension} ${item.stance}${item.attribute ? ` ${item.attribute}` : ''}（置信度 ${item.confidence ?? '未知'}）：${clip(item.summary ?? '', 220)}`)
  for (const item of associations) lines.push(`- [关联索引，不单独作为事实] ${item.relation ?? '相关'} ${item.source?.label ?? item.source?.key ?? ''} → ${item.target?.label ?? item.target?.key ?? ''}（权重 ${item.weight ?? '未知'}）`)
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
