import { containsProtocolOutput } from '../../response/validation/public-protocol.mjs'
export { containsProtocolOutput } from '../../response/validation/public-protocol.mjs'
import { randomUUID } from 'node:crypto'
import { normalizeConditions } from '../../music/catalog/music-request.mjs'
import { KNOWN_TOOL_NAMES, TOOL_PARAMETERS } from '../tools/contracts.mjs'

export function expandExperimentalMusicArguments(name, args, state, mode) {
  if (mode !== 'compact' || !['search_music', 'recommend_music'].includes(name) || !args?.musicQuery) return args
  const entity = args.musicQuery.entity
  const query = [entity?.artist, entity?.title, entity?.album, entity?.version].filter(Boolean).join(' ') || state.userMessage.trim()
  const currentUri = state.playbackState?.currentTrack?.uri ?? state.currentTrack?.uri
  const exclusions = args.musicQuery.exclusions?.uris ?? []
  const excludeCurrentTrack = Boolean(currentUri && exclusions.includes(currentUri))
  if (name === 'search_music') return {
    query, excludeCurrentTrack, target: entity ?? null, task: null, musicQuery: args.musicQuery,
  }
  return {
    query, excludeCurrentTrack,
    continueSelection: args.continueSelection === true,
    authorizationSource: args.authorizationSource ?? 'CURRENT_TURN',
    conditions: entity || args.musicQuery.preferences ? { target: entity ?? null, features: args.musicQuery.preferences ?? null } : null,
    task: null, musicQuery: args.authorizationSource === 'ACCEPTED_PROPOSAL' ? null : args.musicQuery,
  }
}

export function validateToolArguments(name, args, tool = null) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Tool 参数必须是 JSON 对象'
  if (name === 'record_music_feedback') return matchesSchema(args, TOOL_PARAMETERS.record_music_feedback) && args.response.trim() && !containsProtocolOutput(args.response) ? null : 'Invalid feedback parameters'
  if (name === 'search_memory') return typeof args.query === 'string' && args.query.trim() && Object.keys(args).every((key) => key === 'query') ? null : 'search_memory 只接受非空 query'
  if (name === 'get_track_insight') {
    if (tool?.supportsEntityLookup === false) return Object.keys(args).length ? '当前歌曲证据读取不接受实体查询参数' : null
    if (!Object.keys(args).length) return null
    if (Object.keys(args).some((key) => !['entity', 'aspect', 'refresh'].includes(key))) return 'get_track_insight 包含未知参数'
    if (!args.entity || typeof args.entity !== 'object' || Array.isArray(args.entity)) return 'get_track_insight.entity 必须是对象'
    if (!['artist', 'track', 'album'].includes(args.entity.type) || typeof args.entity.name !== 'string' || !args.entity.name.trim()) return 'get_track_insight.entity 无效'
    if (args.aspect !== undefined && !(tool?.supportedAspects ?? ['facts', 'background']).includes(args.aspect)) return 'get_track_insight.aspect 当前不受已启用 Provider 支持'
    if (args.refresh !== undefined && typeof args.refresh !== 'boolean') return 'get_track_insight.refresh 无效'
    return null
  }
  if (name === 'propose_music') { try { normalizeConditions(args.conditions) } catch (error) { return error.message } }
  if (name === 'propose_music') return typeof args.query === 'string' && args.query.trim() && typeof args.response === 'string' && args.response.trim()
    ? null : 'propose_music 参数结构无效'
  return 'Tool 未授权'
}

export function normalizeResponse(response) {
  return {
    content: typeof response.content === 'string' ? response.content : '',
    toolCalls: Array.isArray(response.toolCalls) ? response.toolCalls.map((call) => ({
      id: call.id || randomUUID(), name: call.name, arguments: call.arguments,
    })) : [],
  }
}

export function decisionResponse(response) {
  const normalized = normalizeResponse(response)
  return {
    ...normalized,
    decisionType: normalized.toolCalls.length ? 'TOOL_DECISION' : normalized.content.trim() ? 'DIRECT_RESPONSE' : 'INVALID',
  }
}

export function validateDecisionContract(response, completion = null, definitions = [], mode = 'legacy') {
  if (!response.toolCalls.length && containsProtocolOutput(response.content)) return { valid: false, reason: 'PUBLIC_PROTOCOL_OUTPUT' }
  if (completion?.status === 'failed') return { valid: false, reason: 'MODEL_FAILED' }
  if (completion?.status === 'incomplete') return { valid: false, reason: `MODEL_INCOMPLETE:${completion.finishReason ?? 'unknown'}` }
  if (response.decisionType === 'TOOL_DECISION') {
    // Contract validation protects the execution boundary only. It checks that the model made one
    // executable choice, but deliberately does not re-classify the user's natural-language intent.
    if (response.toolCalls.length !== 1) return { valid: false, reason: 'TOOL_CALL_COUNT' }
    const [call] = response.toolCalls
    // A known but dynamically hidden Tool still reaches Policy for a precise state error
    // (for example NO_CURRENT_TRACK); only names outside the Runtime contract are unknown.
    if (!KNOWN_TOOL_NAMES.has(call.name)) return { valid: false, reason: 'UNKNOWN_TOOL' }
    if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) return { valid: false, reason: 'INVALID_TOOL_ARGUMENTS' }
    const definition = definitions.find((tool) => tool.name === call.name)
    // flat 模式只广告 play_music，但 search/recommend 仍是已知执行入口，
    // 用其静态参数契约校验；authorizationQuote 是 Policy 证据字段，不进模型 Schema。
    const parameters = definition?.parameters ?? TOOL_PARAMETERS[call.name]
    const { authorizationQuote, conditions: _legacyConditions, ...schemaArguments } = call.name === 'propose_music' ? call.arguments : { ...call.arguments, conditions: undefined }
    if (mode !== 'legacy' && (!parameters || !matchesSchema(schemaArguments, parameters))) return { valid: false, reason: 'INVALID_TOOL_SCHEMA', details: { tool: call.name, arguments: call.arguments, errors: schemaErrors(schemaArguments, parameters) } }
    return { valid: true, reason: null }
  }
  if (response.decisionType === 'DIRECT_RESPONSE') return { valid: true, reason: null }
  return { valid: false, reason: 'EMPTY_DECISION' }
}

function schemaErrors(value, schema, path = '') {
  if (!schema) return [{path, reason:'TOOL_NOT_EXPOSED'}]
  if (matchesSchema(value, schema)) return []
  if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    return [...(schema.required ?? []).filter(key => !Object.hasOwn(value,key)).map(key => ({path: `${path}/${key}`, reason:'REQUIRED'})), ...Object.entries(value).flatMap(([key,item]) => Object.hasOwn(schema.properties ?? {},key) ? schemaErrors(item,schema.properties[key],`${path}/${key}`) : schema.additionalProperties === false ? [{path:`${path}/${key}`,reason:'ADDITIONAL_PROPERTY'}] : [])]
  }
  return [{path, reason:'SCHEMA_MISMATCH', expected:schema, actualType:Array.isArray(value)?'array':value===null?'null':typeof value}]
}

// Validate the existing advertised schema, not a second set of semantic rules.
function matchesSchema(value, schema) {
  if (!schema) return true
  if (schema.anyOf) return schema.anyOf.some((branch) => matchesSchema(value, branch))
  if (schema.enum && !schema.enum.includes(value)) return false
  if (schema.type === 'null') return value === null
  if (schema.type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (schema.required ?? []).every((key) => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, item]) => Object.hasOwn(schema.properties ?? {}, key)
      ? matchesSchema(item, schema.properties[key]) : schema.additionalProperties !== false)
  if (schema.type === 'array') return Array.isArray(value) && value.length >= (schema.minItems ?? 0)
    && value.length <= (schema.maxItems ?? Infinity) && value.every((item) => matchesSchema(item, schema.items))
  if (schema.type === 'integer' || schema.type === 'number') return Number.isFinite(value)
    && (schema.type !== 'integer' || Number.isInteger(value)) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity)
  return typeof value === schema.type
}

// Mori's public conversation is prose, not serialized protocol. Reject the whole
// candidate, including truncated objects, rather than stripping a suffix.
