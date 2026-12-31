import { detectSessionScopeSignal } from '../../agent/state/session-constraints.mjs'
import { memoryScenes, normalizeSceneName } from '../retrieval/scene-signal.mjs'

/**
 * Memory Validation（M4）：候选写入前的确定性代码校验。
 *
 * LLM 输出只是提议；dimension 封闭枚举、evidence 可定位、entity/scope
 * 合法性由代码裁决，不靠 Prompt 自觉。单条无效只丢该条，不连带整批
 * （moment evidence 失败不再整轮抛错丢掉 facts）。
 * 冲突候选保留为 candidate 并标注 conflict_retained，永不覆盖 confirmed；
 * 替代关系仍走 supersedesId + 用户确认。
 * MORI_MEMORY_VALIDATION=off 回滚为校验前直通（moment 仍单条处理）。
 */

// 与 memory.prompt.mjs 的 dimension 取值域一致；Prompt 是说明，这里是裁决。
export const MEMORY_DIMENSIONS = Object.freeze([
  'artist', 'track', 'genre', 'arrangement', 'vocal', 'lyrical_expression', 'tempo', 'mood',
])
export const MEMORY_FACT_CATEGORIES = Object.freeze(['preference', 'dislike', 'music_fact', 'profile_fact'])
export const MEMORY_SCOPES = Object.freeze(['long_term', 'contextual'])

export function memoryValidationEnabled(env = process.env) {
  const value = String(env?.MORI_MEMORY_VALIDATION ?? '').trim().toLowerCase()
  return !['off', '0', 'false'].includes(value)
}

function accept(reason = 'valid') {
  return { validationDecision: 'ACCEPT', reason }
}
function reject(reason) {
  return { validationDecision: 'REJECT', reason }
}

// 模型编造的实体 ID 形态（URI）与可解析文本对象区分：
// 文本对象保留待确认，虚假 ID 不绑定、不落库。
function looksLikeEntityId(value) {
  return /^(?:spotify:|local:|[a-z][a-z0-9+.-]*:\/\/)/iu.test(String(value ?? '').trim())
}

export function validateFactCandidate(fact, { userMessage = '', existingFacts = [], currentTrack = null } = {}, env = process.env) {
  if (!memoryValidationEnabled(env)) return accept('validation_disabled')
  if (!MEMORY_FACT_CATEGORIES.includes(fact?.category)) return reject('category_not_allowed')
  // Phase 4 Contextual Preference：scope/scene 只接受结构化提议并由
  // 代码裁决。抽取 Prompt 未提及这两字段（不改 Prompt），生产者当前
  // 休眠——模型不产出时全部按 long_term，与 Phase 3 profile_fact
  // 同口径：链路完整、等待生产者。contextual 只对音乐偏好成立，
  // Profile 是稳定信息、music_fact 是客观事实，都不带场景。
  if (fact.scope != null && !MEMORY_SCOPES.includes(fact.scope)) return reject('scope_not_allowed')
  const scene = fact.scene == null ? null : normalizeSceneName(fact.scene)
  if (fact.scene != null && !scene) return reject('scene_invalid')
  if (fact.scope === 'contextual' && !scene) return reject('scene_missing')
  if (scene && fact.scope === 'long_term') return reject('scene_scope_conflict')
  if (scene && !['preference', 'dislike'].includes(fact.category)) return reject('scene_category_not_allowed')
  // Evidence 必须逐字定位到当前用户消息；对象名相同不能证明偏好方向，
  // 不能用整条消息或助手的话替模型补证据。
  if (typeof fact.evidence !== 'string' || !fact.evidence.trim() || !String(userMessage).includes(fact.evidence)) {
    return reject('evidence_not_locatable')
  }
  // Phase 3 Personal Profile：attribute 是 Profile Key（去重依据，
  // 设计 5.5），dimension 不参与；key 缺失或为编造 ID 形态不落库。
  // 不维护 profile key 词表，key 的语义由抽取提议、用户确认裁决。
  if (fact.category === 'profile_fact') {
    const profileKey = typeof fact.attribute === 'string' && fact.attribute.trim() ? fact.attribute : fact.dimension
    if (!(typeof profileKey === 'string' && profileKey.trim())) return reject('profile_key_missing')
    if (looksLikeEntityId(profileKey)) return reject('entity_id_unverified')
  } else {
    if (fact.category !== 'music_fact' && !fact.dimension) return reject('dimension_missing')
    if (fact.dimension != null && !MEMORY_DIMENSIONS.includes(fact.dimension)) return reject('dimension_not_allowed')
    if (fact.category !== 'music_fact' && !(typeof fact.attribute === 'string' && fact.attribute.trim())) {
      return reject('entity_unresolved')
    }
  }
  // Scope：临时约束（只想听/想听…的歌/mood 叠加/清除）属于 Session，
  // 即使 Gate 关闭或混合表达放行，也不得落长期候选。复用 M1 的确定性
  // scope 信号，不新增语义词表。
  if (detectSessionScopeSignal(fact.evidence) || detectSessionScopeSignal(userMessage)) {
    return reject('temporary_scope')
  }
  // Entity：track 偏好必须能绑到确定歌曲；URI 形态的 attribute 必须与
  // 当前歌曲一致，否则视为未验证 ID，不绑虚假身份。
  if (fact.category !== 'profile_fact' && fact.dimension === 'track' && !currentTrack) return reject('entity_unresolved_no_track')
  if (fact.category !== 'profile_fact' && looksLikeEntityId(fact.attribute) && fact.attribute.trim() !== currentTrack?.uri) {
    return reject('entity_id_unverified')
  }
  if (fact.supersedesId != null && !(existingFacts ?? []).some((item) => item.id === fact.supersedesId)) {
    return reject('supersedes_unresolved')
  }
  // Conflict：与已确认记录方向相反时保留冲突候选，等待用户确认裁决；
  // 校验层不覆盖、不合并 confirmed。
  const oppositeCategory = fact.category === 'preference' ? 'dislike' : fact.category === 'dislike' ? 'preference' : null
  // 情境偏好只与同场景的相反偏好冲突：通勤喜欢快歌与睡前不喜欢
  // 快歌可以同时成立，不互相保留为冲突。
  const conflict = oppositeCategory && (existingFacts ?? []).some((item) => item.status === 'confirmed'
    && item.tags?.includes(`dimension:${fact.dimension}`)
    && item.tags?.includes(`attribute:${fact.attribute}`)
    && item.tags?.includes(oppositeCategory)
    && (scene ? memoryScenes(item).includes(scene) : memoryScenes(item).length === 0))
  if (conflict) return accept('conflict_retained')
  return accept()
}

export function validateMomentCandidate(moment, { userMessage = '', currentTrack = null } = {}, env = process.env) {
  if (!memoryValidationEnabled(env)) return accept('validation_disabled')
  if (typeof moment?.evidence !== 'string' || !moment.evidence.trim() || !String(userMessage).includes(moment.evidence)) {
    return reject('evidence_not_locatable')
  }
  if (!currentTrack) return reject('entity_unresolved_no_track')
  return accept()
}

/**
 * 批量校验：返回通过的 facts/moments 与逐条 decisions（日志溯源用）。
 * decisions 不含 evidence 原文，避免日志重复保存用户消息。
 */
export function validateExtractionCandidates({ facts = [], moments = [] } = {}, context = {}, env = process.env) {
  const decisions = []
  const acceptedFacts = []
  for (const fact of facts) {
    const decision = validateFactCandidate(fact, context, env)
    decisions.push({ kind: 'fact', category: fact?.category ?? null, dimension: fact?.dimension ?? null, scope: fact?.scene ? 'contextual' : fact?.scope ?? 'long_term', scene: normalizeSceneName(fact?.scene), ...decision })
    if (decision.validationDecision === 'ACCEPT') acceptedFacts.push(fact)
  }
  const acceptedMoments = []
  for (const moment of moments) {
    const decision = validateMomentCandidate(moment, context, env)
    decisions.push({ kind: 'moment', category: 'moment', dimension: null, ...decision })
    if (decision.validationDecision === 'ACCEPT') acceptedMoments.push(moment)
  }
  return { facts: acceptedFacts, moments: acceptedMoments, validationDecisions: decisions }
}
