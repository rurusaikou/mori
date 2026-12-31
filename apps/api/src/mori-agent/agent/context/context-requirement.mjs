/**
 * Phase 4 Context Builder 任务驱动（设计 v1.0 §7）：Context
 * Requirement 由 Router matchedRule + Session State + 既有确定性
 * Ingestion Gate 分类决定检索子集，不加独立 LLM 分类、不堆新词表。
 *
 * 任务 -> 检索子集：
 * - playback_control / proposal_reject / session_clear：只用
 *   Playback/Session State，不检索长期记忆（换一首靠约束与
 *   last_music_request 承接，同样不查长期记忆）；
 * - entity_search（指定歌曲/单次歌手）：实体相关记忆 + 约束；
 * - recommendation（方向/排他/mood 约束、接受提议、泛化播放
 *   请求）：偏好记忆 + Taste/Listening 画像；
 * - track_query（有当前歌的纯疑问）：当前歌相关记忆 + 关联 +
 *   推荐决策记录 + 外部知识。知识查询与推荐解释在无结构化信号
 *   区分时合并子集（决策记录只有一条且与当前歌绑定），不靠
 *   问句词表猜意图；
 * - chat（无当前歌/无进行中音乐任务的陈述或疑问）：轻量召回
 *   （记忆少量 + 历史对话 + 长期摘要）；
 * - unknown（混合表达、听歌中陈述、Gate 关闭等无法确定）：
 *   保守全子集但限额收紧，主 LLM 在现有信息上理解。
 * 误判边界：Requirement 只决定检索子集与预算，不决定动作授权；
 * 判错最多多查/少查一类记忆，当前指令与 Session 约束永远在场。
 */
import { evaluateIngestionGate } from '../../memory/lifecycle/ingestion-gate.mjs'
import { detectSessionScopeSignal } from '../state/session-constraints.mjs'

const SOURCES = ['session', 'memory', 'taste', 'associations', 'decision', 'conversations', 'summary', 'knowledge']

function requirement(task, reason, matchedRule, enabled, limits, budget) {
  return {
    task,
    reason,
    matchedRule: matchedRule ?? null,
    sources: Object.fromEntries(SOURCES.map((name) => [name, enabled.includes(name)])),
    limits: { memory: 0, fact: 0, moment: 0, profile: 0, taste: 0, associations: 0, conversations: 0, ...limits },
    budget,
  }
}

export function deriveContextRequirement({
  matchedRule = null,
  kind = null,
  userMessage = '',
  // sessionConstraints 由调用方随 Session State 传入备查；当前
  // 任务判定只用 scopeSignal/约束存在性信号，不读约束内容猜意图。
  sessionConstraints: _sessionConstraints = null,
  hasCurrentTrack = false,
  hasPendingProposal = false,
  hasActiveMusicRequest = false,
  hasLastSelection = false,
  scopeSignal = undefined,
  gate = undefined,
} = {}) {
  const rule = matchedRule ?? (kind === 'playback_control' ? 'playback_control' : kind)
  if (rule?.startsWith('playback_control') || kind === 'playback_control') {
    return requirement('playback_control', 'router_playback_control', rule, ['session'], {},
      { memoryChars: 0, knowledgeChars: 0, historyChars: 2_400 })
  }
  if (rule === 'proposal_no' || kind === 'proposal_reject') {
    return requirement('proposal_reject', 'router_proposal_reject', rule, ['session'], {},
      { memoryChars: 0, knowledgeChars: 0, historyChars: 2_400 })
  }
  if (rule === 'proposal_yes' || kind === 'proposal_accept') {
    return recommendation(rule, 'router_proposal_accept')
  }
  if (rule?.startsWith('explicit_search') || kind === 'explicit_search') {
    return entitySearch(rule, 'router_explicit_search')
  }

  const scope = scopeSignal === undefined ? detectSessionScopeSignal(userMessage) : scopeSignal
  if (scope?.kind === 'clear') {
    return requirement('session_clear', 'scope_clear', rule, ['session'], {},
      { memoryChars: 0, knowledgeChars: 0, historyChars: 2_400 })
  }
  if (['exclusive', 'direction', 'mood'].includes(scope?.kind)) {
    return recommendation(rule, `scope_${scope.kind}`)
  }
  if (scope?.kind === 'single') return entitySearch(rule, 'scope_single')

  const classified = gate ?? evaluateIngestionGate(userMessage)
  if (classified.reason === 'pure_playback_control') {
    return requirement('playback_control', 'gate_pure_playback_control', rule, ['session'], {},
      { memoryChars: 0, knowledgeChars: 0, historyChars: 2_400 })
  }
  if (classified.reason === 'pure_music_request') return recommendation(rule, 'gate_pure_music_request')
  if (classified.reason === 'pure_query') {
    if (hasCurrentTrack || hasLastSelection) {
      return requirement('track_query', 'gate_pure_query_with_track', rule,
        ['session', 'memory', 'associations', 'decision', 'knowledge'],
        { memory: 5, fact: 2, moment: 2, profile: 0, associations: 4 },
        { memoryChars: 2_400, knowledgeChars: 1_600, historyChars: 4_800 })
    }
    return chat(rule, 'gate_pure_query_no_track')
  }
  if (classified.decision === 'PASS' && classified.reason === 'statement_or_unknown'
    && !hasCurrentTrack && !hasActiveMusicRequest && !hasPendingProposal) {
    return chat(rule, 'statement_no_music_task')
  }
  // 混合表达、听歌中陈述、Gate 关闭、约束存在但本轮无明确任务：
  // 保守全子集，限额与预算收紧，不每轮全量注入。
  return requirement('unknown', `conservative_${classified.reason ?? 'unclassified'}`, rule,
    SOURCES,
    { memory: 5, fact: 2, moment: 2, profile: 1, taste: 3, associations: 4, conversations: 2 },
    { memoryChars: 3_200, knowledgeChars: 1_200, historyChars: 7_200 })
}

function recommendation(rule, reason) {
  return requirement('recommendation', reason, rule,
    ['session', 'memory', 'taste', 'knowledge'],
    { memory: 5, fact: 3, moment: 1, profile: 0, taste: 3 },
    { memoryChars: 3_200, knowledgeChars: 800, historyChars: 4_800 })
}

function entitySearch(rule, reason) {
  return requirement('entity_search', reason, rule,
    ['session', 'memory'],
    { memory: 5, fact: 2, moment: 1, profile: 0 },
    { memoryChars: 1_600, knowledgeChars: 0, historyChars: 3_600 })
}

function chat(rule, reason) {
  return requirement('chat', reason, rule,
    ['session', 'memory', 'associations', 'conversations', 'summary'],
    { memory: 3, fact: 1, moment: 1, profile: 1, associations: 2, conversations: 2 },
    { memoryChars: 1_800, knowledgeChars: 0, historyChars: 7_200 })
}
