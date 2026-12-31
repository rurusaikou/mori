import { composeRelevantMemory } from './recall-composer.mjs'
import { memoryScenes, normalizeSceneName } from './scene-signal.mjs'

export { memoryScenes } from './scene-signal.mjs'

/**
 * Retrieval & Context Gate（M5）：召回结果注入 Context 前的确定性门。
 *
 * candidate 三重隔离（SQL 只查 confirmed、runtime 过滤、Context Builder
 * 过滤）保持不变，本层补：相关性阈值、contextual 场景匹配、提及冷却、
 * 类型预算，并产出逐条溯源 decisions（注入了哪几条+原因+分数）。
 * 不改 Prompt 文本；被门拦下的记忆不进 Context，模型无从提及。
 *
 * Phase 3 起提及冷却以 DB last_mentioned_at 为准（候选自带
 * lastMentionedAt，跨重启持久）；调用方进程内 Map 仅作 DB 写失败
 * 时的同进程兜底，两者取较新。DB 的 last_accessed_at 语义是检索
 * 访问而非提及，不复用。
 * MORI_MEMORY_CONTEXT_GATE=off 回滚为原 composer 直通（confirmed
 * 隔离不在本层开关范围内，关门不放行 candidate）。
 */

export function contextGateEnabled(env = process.env) {
  const value = String(env?.MORI_MEMORY_CONTEXT_GATE ?? '').trim().toLowerCase()
  return !['off', '0', 'false'].includes(value)
}

export function recallMinScore(env = process.env) {
  const value = Number(env?.MORI_MEMORY_RECALL_MIN_SCORE)
  return Number.isFinite(value) && value >= 0 ? value : 0.1
}

export function profileMinScore(env = process.env) {
  const value = Number(env?.MORI_MEMORY_PROFILE_MIN_SCORE)
  return Number.isFinite(value) && value >= 0 ? value : 0.2
}

export function mentionCooldownMs(env = process.env) {
  const value = Number(env?.MORI_MEMORY_MENTION_COOLDOWN_MS)
  return Number.isFinite(value) && value >= 0 ? value : 30 * 60_000
}

/** tags 最小承载 scene：`scene:<name>`；无 scene tag 即全局记忆（见 scene-signal）。 */

/**
 * @param candidates repository 召回结果（含 status/score/matchReason/tags）
 * @param options { scene | scenes, mentionedAt: Map<id, epochMs>, now, minScore,
 *                  cooldownMs, limit, factLimit, momentLimit, env }
 * @returns { selected, decisions: [{id, decision, reason, score, matchReason}] }
 */
export function applyContextGate(candidates, options = {}) {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now()
  const minScore = options.minScore ?? recallMinScore(env)
  const cooldownMs = options.cooldownMs ?? mentionCooldownMs(env)
  // Phase 4：当前场景是集合（时间段/星期/mood/显式），单值 scene 兼容旧调用。
  const scenes = new Set((options.scenes ?? (options.scene ? [options.scene] : []))
    .map(normalizeSceneName).filter(Boolean))
  const mentionedAt = options.mentionedAt ?? new Map()
  const decisions = []
  const eligible = []

  for (const candidate of candidates ?? []) {
    const base = { id: candidate?.id ?? null, score: Number(candidate?.score) || 0, matchReason: candidate?.matchReason ?? null }
    if (!candidate?.id) { decisions.push({ ...base, decision: 'SKIP', reason: 'missing_id' }); continue }
    // 隔离验证：即使上游 SQL/runtime 已过滤，本层仍独立拒绝非 confirmed 并留痕。
    if (String(candidate.status ?? '').toLowerCase() !== 'confirmed') {
      decisions.push({ ...base, decision: 'SKIP', reason: 'not_confirmed' }); continue
    }
    // Phase 4 长期摘要只走 Context 压缩位，不作普通记忆重复注入。
    if (candidate.kind === 'summary') {
      decisions.push({ ...base, decision: 'SKIP', reason: 'summary_via_compression' }); continue
    }
    if (!contextGateEnabled(env)) { eligible.push(candidate); decisions.push({ ...base, decision: 'INJECT', reason: 'gate_disabled' }); continue }
    const ownScenes = memoryScenes(candidate)
    const matchedScene = ownScenes.find((name) => scenes.has(name)) ?? null
    if (ownScenes.length && !matchedScene) {
      decisions.push({ ...base, decision: 'SKIP', reason: 'scene_mismatch', scene: ownScenes[0] }); continue
    }
    const trackMatch = candidate.matchReason === 'TRACK_URI' || candidate.matchReason === 'TRACK_IDENTITY'
    // Phase 3 Personal Profile 只在话题明确相关时注入（设计 4.1）：
    // 用高于普通记忆的相关性阈值裁决，不维护话题词表；且不参与
    // 推荐（推荐侧只消费 preference，见 recommendation-context）。
    if (candidate.kind === 'profile_fact' && base.score < (options.profileMinScore ?? profileMinScore(env))) {
      decisions.push({ ...base, decision: 'SKIP', reason: 'below_profile_threshold' }); continue
    }
    if (!trackMatch && base.score < minScore) {
      decisions.push({ ...base, decision: 'SKIP', reason: 'below_relevance_threshold' }); continue
    }
    // 提及冷却只控制 Episodic/Moment 的提及频率（设计 5.7）；已确认
    // 偏好是功能性数据（负向过滤/推荐每轮都要用），不因刚注入过就消失。
    // 当前歌曲精确命中是当下话题，同样不受冷却压制。
    const dbMentioned = candidate.lastMentionedAt ? Date.parse(candidate.lastMentionedAt) : NaN
    const processMentioned = mentionedAt.get(candidate.id)
    const lastMentioned = Math.max(
      Number.isFinite(dbMentioned) ? dbMentioned : -Infinity,
      Number.isFinite(processMentioned) ? processMentioned : -Infinity)
    if (['moment', 'profile_fact'].includes(candidate.kind) && !trackMatch && cooldownMs > 0 && Number.isFinite(lastMentioned) && now - lastMentioned < cooldownMs) {
      decisions.push({ ...base, decision: 'SKIP', reason: 'mention_cooldown' }); continue
    }
    eligible.push(candidate)
    decisions.push({
      ...base, decision: 'INJECT',
      ...(matchedScene ? { scene: matchedScene } : {}),
      reason: trackMatch ? 'track_match' : matchedScene ? 'scene_match'
        : candidate.kind === 'profile_fact' ? 'profile_relevant' : 'relevant',
    })
  }

  const selected = composeRelevantMemory(eligible, {
    limit: options.limit ?? 5, factLimit: options.factLimit ?? 2, momentLimit: options.momentLimit ?? 2,
    profileLimit: options.profileLimit ?? 1,
  })
  const selectedIds = new Set(selected.map((item) => item.id))
  for (const decision of decisions) {
    if (decision.decision === 'INJECT' && !selectedIds.has(decision.id)) {
      decision.decision = 'SKIP'
      decision.reason = 'over_context_budget'
    }
  }
  return { selected, decisions }
}

export function conversationMinScore(env = process.env) {
  const value = Number(env?.MORI_MEMORY_CONVERSATION_MIN_SCORE)
  return Number.isFinite(value) && value >= 0 ? value : 0.3
}

/**
 * Phase 3 历史对话注入门：原始对话不全量进 Context（设计 4.3），
 * 只在与当前话题明确相关（混合检索分数达阈值）时注入少量摘录；
 * 已在近期历史中的原文不重复注入。明确询问过去时，问题本身与
 * 历史原文的语义/关键词相关性即触发信号，不维护询问词表。
 * @returns { selected, decisions: [{id, decision, reason, score, matchReason, mode}] }
 */
export function applyConversationGate(candidates, options = {}) {
  const env = options.env ?? process.env
  const minScore = options.minScore ?? conversationMinScore(env)
  const limit = options.limit ?? 2
  const historyContents = new Set((options.historyContents ?? []).map((text) => String(text ?? '').trim()).filter(Boolean))
  const decisions = []
  const selected = []
  for (const candidate of candidates ?? []) {
    const base = {
      id: candidate?.id ?? null, score: Number(candidate?.score) || 0,
      matchReason: candidate?.matchReason ?? null, mode: candidate?.mode ?? null,
    }
    if (!candidate?.id || !candidate?.content) { decisions.push({ ...base, decision: 'SKIP', reason: 'missing_content' }); continue }
    if (historyContents.has(String(candidate.content).trim())) {
      decisions.push({ ...base, decision: 'SKIP', reason: 'already_in_history' }); continue
    }
    if (base.score < minScore) { decisions.push({ ...base, decision: 'SKIP', reason: 'below_conversation_threshold' }); continue }
    if (selected.length >= limit) { decisions.push({ ...base, decision: 'SKIP', reason: 'over_context_budget' }); continue }
    selected.push(candidate)
    decisions.push({ ...base, decision: 'INJECT', reason: 'conversation_relevant' })
  }
  return { selected, decisions }
}
