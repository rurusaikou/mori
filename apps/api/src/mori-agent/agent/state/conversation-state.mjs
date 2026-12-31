import { normalizeConditions, normalizeFeedback, normalizeMusicQuery, normalizeMusicTask, normalizeTarget } from '../../music/catalog/music-request.mjs'
import { EMPTY_SESSION_CONSTRAINTS, normalizeSessionConstraints } from './session-constraints.mjs'
export const EMPTY_CONVERSATION_STATE = Object.freeze({
  activeTopic: null,
  entities: [],
  facts: [],
  lastUserMessage: null,
  lastAssistantMessage: null,
  unresolvedContext: null,
  pendingProposal: null,
  sessionConstraints: EMPTY_SESSION_CONSTRAINTS,
})

export function normalizeConversationState(value, fallback = EMPTY_CONVERSATION_STATE) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback
  const activeTopic = value.activeTopic === null ? null : optionalText(value.activeTopic, 160) ?? fallback.activeTopic
  const sameTopic = activeTopic !== null && activeTopic === fallback.activeTopic
  const entities = normalizeEntities(value.entities, sameTopic ? fallback.entities : [])
  const facts = normalizeFacts(value.facts, sameTopic ? fallback.facts : [])
  return {
    activeTopic,
    entities: mergeEntities(sameTopic ? fallback.entities : [], entities),
    facts: mergeFacts(sameTopic ? fallback.facts : [], facts),
    lastUserMessage: optionalText(value.lastUserMessage, 500) ?? fallback.lastUserMessage,
    lastAssistantMessage: optionalText(value.lastAssistantMessage, 500) ?? fallback.lastAssistantMessage,
    unresolvedContext: value.unresolvedContext === null ? null : optionalText(value.unresolvedContext, 240) ?? fallback.unresolvedContext,
    lastActionResult: normalizeLastActionResult(value.lastActionResult, fallback.lastActionResult ?? null),
    musicTask: normalizeSemanticTask(value.musicTask ?? fallback.musicTask),
    activeMusicRequest: normalizeActiveMusicRequest(value.activeMusicRequest ?? fallback.activeMusicRequest),
    pendingProposal: normalizePendingProposal(value.pendingProposal, fallback.pendingProposal),
    // 服务端 checkpoint 注入为准（routes/agent 无条件覆盖）；这里只做形状规范化。
    sessionConstraints: normalizeSessionConstraints(value.sessionConstraints, fallback.sessionConstraints),
    ...(Array.isArray(value.musicFeedback ?? fallback.musicFeedback) ? { musicFeedback: normalizeFeedback(value.musicFeedback ?? fallback.musicFeedback) } : {}),
    ...(Array.isArray(value.retractedFacts ?? fallback.retractedFacts) ? { retractedFacts: normalizeRetractedFacts(value.retractedFacts ?? fallback.retractedFacts) } : {}),
    ...(Array.isArray(value.musicKnowledge ?? fallback.musicKnowledge) ? { musicKnowledge: normalizeMusicKnowledge(value.musicKnowledge ?? fallback.musicKnowledge) } : {}),
  }
}

function normalizeMusicKnowledge(value) {
  return value.slice(-8).flatMap((item) => {
    if (!item || typeof item !== 'object' || !item.entity || typeof item.entity !== 'object') return []
    const lookupId = optionalText(item.lookupId, 100)
    const name = optionalText(item.entity.name, 160)
    const type = ['artist', 'track', 'album'].includes(item.entity.type) ? item.entity.type : null
    const aspect = ['facts', 'background', 'latest'].includes(item.aspect) ? item.aspect : null
    const retrievedAt = optionalText(item.retrievedAt, 40)
    if (!lookupId || !name || !type || !aspect || !retrievedAt) return []
    const facts = (item.facts ?? []).slice(0, 12).flatMap((fact) => {
      if (!fact || typeof fact !== 'object') return []
      const id = optionalText(fact.id, 120)
      const predicate = optionalText(fact.predicate, 80)
      const factValue = optionalText(fact.value, 500)
      const source = optionalText(fact.source, 80)
      return id && predicate && factValue && source ? [{ id, predicate, value: factValue, source, ...(optionalText(fact.sourceUrl, 500) ? { sourceUrl: optionalText(fact.sourceUrl, 500) } : {}) }] : []
    })
    const content = (item.content ?? []).slice(0, 2).flatMap((entry) => {
      const text = optionalText(entry?.text, 1200)
      const source = optionalText(entry?.source, 80)
      return text && source ? [{ type: 'background', text, source, ...(optionalText(entry.sourceUrl, 500) ? { sourceUrl: optionalText(entry.sourceUrl, 500) } : {}) }] : []
    })
    if (!facts.length && !content.length) return []
    return [{
      lookupId, entity: { type, name, ...(optionalText(item.entity.artist, 120) ? { artist: optionalText(item.entity.artist, 120) } : {}) },
      aspect, facts, content, providersChecked: (item.providersChecked ?? []).flatMap((provider) => optionalText(provider, 80) ?? []).slice(0, 4),
      retrievedAt, ...(optionalText(item.expiresAt, 40) ? { expiresAt: optionalText(item.expiresAt, 40) } : {}),
    }]
  })
}

function normalizeLastActionResult(value, fallback) {
  if (value === null) return null
  if (!value || typeof value !== 'object' || !['search_music', 'recommend_music', 'playback_control'].includes(value.tool)
    || !['REJECTED', 'FAILED', 'SUCCEEDED'].includes(value.status) || !Number.isFinite(value.observedAt)) return fallback
  const outcome = ['SUCCESS', 'NO_MATCH', 'EXECUTION_FAILED', 'TIMEOUT', 'CANCELLED'].includes(value.outcome) ? value.outcome : undefined
  return {
    actionId: typeof value.actionId === 'string' ? value.actionId.slice(0, 100) : null,
    tool: value.tool, status: value.status, ...(outcome ? { outcome } : {}),
    ...(typeof value.errorCode === 'string' ? { errorCode: value.errorCode.slice(0, 100) } : {}),
    userVisibleReason: optionalText(value.userVisibleReason, 300) ?? '', observedAt: value.observedAt,
  }
}

function normalizeRetractedFacts(value) {
  return value.slice(-8).flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const statement = optionalText(item.statement, 500)
    const reason = optionalText(item.reason, 80)
    const lookupId = optionalText(item.lookupId, 100)
    const retractedAt = optionalText(item.retractedAt, 40)
    return statement && reason && lookupId && retractedAt ? [{ statement, reason, lookupId, retractedAt }] : []
  })
}

function normalizePendingProposal(value, fallback) {
  // Proposal 是短期执行协议，不是普通 Fact。严格校验固定结构，
  // 防止旧版本的自由文本 unresolvedContext 被误当成可执行授权。
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback ?? null
  const query = optionalText(value.query, 160)
  let conditions
  try { conditions = normalizeConditions(value.conditions) } catch { return fallback ?? null }
  return value.type === 'RECOMMEND' && value.status === 'AWAITING_CONFIRMATION' && query
    ? { type: 'RECOMMEND', query, status: 'AWAITING_CONFIRMATION', ...(conditions ? { conditions } : {}) }
    : fallback ?? null
}

function mergeEntities(previous, current) {
  return [...new Map([...previous, ...current].map((entity) => [entity.id, entity])).values()].slice(-12)
}

function mergeFacts(previous, current) {
  const key = (fact) => `${fact.subject}\u0000${fact.relation}\u0000${fact.object}`
  // 当前请求由本轮 listeningRequest 表达，不能沉淀成跨轮事实；否则下一句“啊？”也可能
  // 从旧的“当前意图”恢复播放动作。这里只过滤明确的运行时关系，不删除稳定偏好事实。
  const stable = [...previous, ...current].filter((fact) => !/(当前意图|本轮意图|当前请求|待执行动作)/u.test(fact.relation))
  return [...new Map(stable.map((fact) => [key(fact), fact])).values()].slice(-16)
}

function normalizeEntities(value, fallback) {
  if (!Array.isArray(value)) return fallback
  return value.slice(-12).flatMap((entity) => {
    if (!entity || typeof entity !== 'object') return []
    const label = optionalText(entity.label, 80)
    const id = optionalText(entity.id, 80) ?? label
    const kind = ['PERSON', 'PLACE', 'OBJECT', 'OTHER'].includes(entity.kind) ? entity.kind : 'OTHER'
    return label ? [{ id, label, kind }] : []
  })
}

function normalizeFacts(value, fallback) {
  if (!Array.isArray(value)) return fallback
  return value.slice(-16).flatMap((fact) => {
    if (!fact || typeof fact !== 'object') return []
    const subject = optionalText(fact.subject, 80)
    const relation = optionalText(fact.relation, 80)
    const object = optionalText(fact.object, 160)
    const evidence = optionalText(fact.evidence, 240)
    const confidence = Number.isFinite(fact.confidence) ? Math.max(0, Math.min(1, fact.confidence)) : 0
    return subject && relation && object && evidence ? [{ subject, relation, object, evidence, confidence }] : []
  })
}

function optionalText(value, maxLength) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : null
}

// A selection scope is continuity context, never permission to execute a later action.
function normalizeActiveMusicRequest(value) {
  if (!value || !['SEARCH', 'RECOMMEND'].includes(value.intent)) return null
  try {
    if (typeof value.taskId === 'string' && typeof value.queryText === 'string' && value.query) {
      const query = normalizeMusicQuery(value.query)
      if (!query || !['ACTIVE','SATISFIED','UNSATISFIED','CANCELLED'].includes(value.status) || !Number.isFinite(value.updatedAt)) return null
      return {
        taskId: value.taskId.slice(0,100), intent: value.intent, queryText: value.queryText.slice(0,500), query,
        selectedUris: normalizeUris(value.selectedUris), rejectedUris: normalizeUris(value.rejectedUris),
        lastResult: normalizeQueryResult(value.lastResult), status: value.status, updatedAt: value.updatedAt,
      }
    }
    if (typeof value.query !== 'string') return null
    const target = normalizeTarget(value.target)
    const conditions = normalizeConditions(value.conditions)
    const task = normalizeMusicTask(value.task)
    return { intent: value.intent, query: value.query.slice(0, 500), ...(target ? { target } : {}), ...(conditions ? { conditions } : {}), ...(task ? { task } : {}) }
  } catch { return null }
}

function normalizeUris(value) { return Array.isArray(value) ? [...new Set(value.filter((uri) => typeof uri === 'string' && uri).map((uri) => uri.slice(0,240)))].slice(-100) : [] }

export function normalizeQueryResult(value) {
  if (value == null) return null
  if (!value || !['SATISFIED','PARTIALLY_SATISFIED','UNSATISFIED','UNVERIFIABLE'].includes(value.satisfaction)
    || !value.coverage || !Array.isArray(value.coverage.sourcesSearched) || !['COMPLETE','PARTIAL','UNKNOWN'].includes(value.coverage.completeness)
    || !value.evidence || !Number.isInteger(value.resultCount) || value.resultCount < 0) return null
  return {
    satisfaction: value.satisfaction,
    coverage: { sourcesSearched: value.coverage.sourcesSearched.filter((source) => ['USER_LIBRARY','SPOTIFY_CATALOG'].includes(source)).slice(0,4), completeness: value.coverage.completeness },
    evidence: Object.fromEntries(['matchedConditions','unmetConditions','unverifiedConditions'].map((key) => [key, Array.isArray(value.evidence[key]) ? value.evidence[key].filter((item) => typeof item === 'string').slice(0,20).map((item) => item.slice(0,200)) : []])),
    resultCount: Math.max(0, value.resultCount),
  }
}

function normalizeSemanticTask(value) {
  if (!value || typeof value.request !== "string" || !["REQUESTED","UNRESOLVED","ACTION_CREATED","COMPLETED","FAILED","CANCELLED"].includes(value.status)) return null
  return {request:value.request.slice(0,500), target: value.target && typeof value.target === "object" && !Array.isArray(value.target) && JSON.stringify(value.target).length < 4000 ? value.target : {}, status:value.status}
}
