import { randomUUID } from 'node:crypto'

// The model chooses the goal and capability together. Transport never executes a tool.
export function structuredDecisionRequest(request) {
  const names = request.tools.map(t => t.name)
  const schema = { type: 'object', additionalProperties: false, required: ['goal','route','capability','arguments','response'], properties: {
    goal: { type: 'string', enum: ['conversation','music_action','information','feedback','proposal'] },
    route: { type: 'string', enum: ['respond','execute','clarify'] },
    capability: { type: 'string', enum: ['', ...names] },
    arguments: { type: 'object' }, response: { type: 'string' },
  } }
  const instruction = `Return only a JSON decision matching this schema: ${JSON.stringify(schema)}. Available capabilities and argument schemas: ${JSON.stringify(request.tools)}. Resolve the latest user goal using the conversation, including unfinished requests. A user reporting that a previously authorized operation did not happen can be requesting completion of that operation; resolve the target from the original user request, not from an old successful action. Do not treat a request to stop or cancel as authorization to start playback. A request to perform music operations must use goal music_action and route execute with the appropriate capability, or clarify if authorization or target is unclear. Never use respond for an unfulfilled action. For execute leave response empty (execution results determine the reply). For clarify ask a question without claiming execution. For respond use conversation or information and no capability or arguments. Historical assistant claims are not execution evidence.`
  return { ...request, tools: [], toolChoice: 'none', decisionSchema: schema, messages: [{...request.messages[0], content: request.messages[0].content.replace("工具参数只通过原生 Tool Call 提交，正文只写给用户的自然语言。", "工具参数通过结构化决策提交。") + "\n\n" + instruction + "\nThis JSON protocol replaces the native Tool Call output instructions above."}, ...request.messages.slice(1)] }
}
export function decodeStructuredDecision(raw, definitions) {
  const invalid = reason => ({ ...raw, content: '', toolCalls: [], decisionError: reason })
  if (raw.completion?.status === 'incomplete' || raw.completion?.status === 'failed') return invalid('INCOMPLETE_DECISION')
  let d
  try { d = JSON.parse(raw.content) } catch { return invalid('INVALID_DECISION_JSON') }
  if (!d || Object.keys(d).some(k => !['goal','route','capability','arguments','response'].includes(k)) || !['conversation','music_action','information','feedback','proposal'].includes(d.goal) || !['respond','execute','clarify'].includes(d.route) || typeof d.response !== 'string' || typeof d.capability !== 'string' || !d.arguments || typeof d.arguments !== 'object' || Array.isArray(d.arguments)) return invalid('INVALID_DECISION_SHAPE')
  const action = ['play_music','search_music','recommend_music','playback_control'].includes(d.capability)
  if (d.route === 'execute') {
    if (!definitions.some(t => t.name === d.capability) || d.response.trim() || action !== (d.goal === 'music_action')) return invalid('GOAL_CAPABILITY_MISMATCH')
    return { ...raw, content:'', toolCalls:[{id:randomUUID(),name:d.capability,arguments:d.arguments}], semanticDecision:d }
  }
  if (d.capability || Object.keys(d.arguments).length || !d.response.trim() || (d.goal === 'music_action' && d.route !== 'clarify')) return invalid('UNFULFILLED_GOAL')
  return {...raw, content:d.response, toolCalls:[], semanticDecision:d}
}
