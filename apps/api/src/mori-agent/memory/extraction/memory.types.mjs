/** Memory Extraction 的独立 Input/Output Schema；Fact 与 Moment 分开验证。 */
import { confidence, noExtra, object, text } from '../../infrastructure/capability-executor.mjs'
import { validateExtractionCandidates } from '../lifecycle/validation.mjs'

export const MEMORY_SCHEMA = {
  type: 'object',
  properties: {
    facts: { type: 'array', maxItems: 2, items: { type: 'object', properties: {
      category: { type: 'string', enum: ['preference', 'dislike', 'music_fact', 'profile_fact'] },
      dimension: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      attribute: { anyOf: [{ type: 'string' }, { type: 'null' }] }, content: { type: 'string' },
      confidence: { type: 'number' }, evidence: { type: 'string' },
      supersedesId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      // Phase 4：可选 scope/scene（contextual 偏好）。Prompt 未提及，
      // 生产者休眠；Schema 先接受，Validation 裁决，链路完整。
      scope: { anyOf: [{ type: 'string', enum: ['long_term', 'contextual'] }, { type: 'null' }] },
      scene: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    }, required: ['category', 'dimension', 'attribute', 'content', 'evidence'], additionalProperties: false } },
    moments: { type: 'array', maxItems: 1, items: { type: 'object', properties: {
      summary: { type: 'string' }, userReflection: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      confidence: { type: 'number' }, evidence: { type: 'string' },
    }, required: ['summary', 'userReflection', 'confidence', 'evidence'], additionalProperties: false } },
  }, required: ['facts', 'moments'], additionalProperties: false,
}

export function validateMemoryInput(value) {
  object(value); noExtra(value, ['userMessage', 'assistantResponse', 'conversationContext', 'currentTrack', 'existingFacts'], 'Memory input')
  text(value.userMessage, 'userMessage')
  if (value.assistantResponse != null) text(value.assistantResponse, 'assistantResponse')
  if (value.currentTrack != null) validateTrack(value.currentTrack)
  if (value.existingFacts != null && !Array.isArray(value.existingFacts)) throw new Error('existingFacts 必须是数组')
  return value
}

export function validateMemoryOutput(value, input) {
  object(value, 'Memory output'); noExtra(value, ['facts', 'moments'], 'Memory output')
  if (!Array.isArray(value.facts) || value.facts.length > 2) throw new Error('facts 无效')
  if (!Array.isArray(value.moments) || value.moments.length > 1) throw new Error('moments 无效')
  // 结构校验（形状/类型）失败仍整轮抛错；语义校验（M4 Validation：
  // evidence 可定位、dimension 封闭枚举、entity/scope、冲突保留）
  // 单条裁决，单条无效只丢该条，moment 失败不连带 facts。
  for (const fact of value.facts) {
    object(fact, 'fact'); noExtra(fact, ['category', 'dimension', 'attribute', 'content', 'confidence', 'evidence', 'supersedesId', 'scope', 'scene'], 'fact')
    if (!['preference', 'dislike', 'music_fact', 'profile_fact'].includes(fact.category)) throw new Error('fact.category 无效')
    if (fact.dimension != null) text(fact.dimension, 'fact.dimension')
    if (fact.attribute != null) text(fact.attribute, 'fact.attribute')
    if (fact.scope != null && !['long_term', 'contextual'].includes(fact.scope)) throw new Error('fact.scope 无效')
    if (fact.scene != null) text(fact.scene, 'fact.scene')
    text(fact.content, 'fact.content'); if (fact.confidence != null) confidence(fact.confidence)
  }
  for (const moment of value.moments) {
    object(moment, 'moment'); noExtra(moment, ['summary', 'userReflection', 'confidence', 'evidence'], 'moment')
    text(moment.summary, 'moment.summary'); if (moment.userReflection != null) text(moment.userReflection, 'moment.userReflection')
    confidence(moment.confidence)
  }
  return validateExtractionCandidates(
    { facts: value.facts, moments: value.moments },
    { userMessage: input.userMessage, existingFacts: input.existingFacts ?? [], currentTrack: input.currentTrack ?? null },
  )
}

function validateTrack(value) { object(value, 'currentTrack'); text(value.uri, 'currentTrack.uri'); text(value.title, 'currentTrack.title'); text(value.artist, 'currentTrack.artist') }
