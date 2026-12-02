import { normalizeTarget, normalizeConditions, recommendationSignals } from '../shared/music-request.mjs'
/**
 * Unified 的动作策略只校验执行边界。Tool Call 的语义正确性由 Unified Agent 和
 * 真实模型评测负责；原文引句是可追溯证据，不等于独立的语义授权证明。
 */
const MUSIC_TOOLS = new Set(['search_music', 'recommend_music', 'playback_control'])
const COMMANDS = new Set(['PAUSE', 'RESUME', 'NEXT', 'PREVIOUS'])

export function isMusicSideEffectTool(name) { return MUSIC_TOOLS.has(name) }

export function validateMusicActionPolicy(call, state, { musicSearchMode = 'library', enabled = true } = {}) {
  const reject = (reason, code = 'INVALID_ACTION') => ({ status: 'REJECTED', code, reason })
  if (!enabled || !isMusicSideEffectTool(call?.name)) return reject('该音乐 Tool 未开放', 'TOOL_DISABLED')
  const args = call.arguments
  if (!args || typeof args !== 'object' || Array.isArray(args)) return reject('动作参数必须是 JSON 对象')
  const allowedKeys = call.name === 'playback_control'
    ? ['command', 'authorizationQuote']
    : ['query', 'authorizationQuote', 'excludeCurrentTrack', ...(call.name === 'recommend_music' ? ['authorizationSource', 'conditions'] : ['target'])]
  if (Object.keys(args).some((key) => !allowedKeys.includes(key))) return reject('动作参数包含未声明字段')
  const quote = typeof args.authorizationQuote === 'string' ? args.authorizationQuote.trim() : ''
  if (!quote || typeof state.userMessage !== 'string' || !state.userMessage.includes(quote)) {
    return reject('动作授权引句必须是本轮用户原文的连续片段', 'INVALID_EVIDENCE')
  }
  if (call.name !== 'playback_control' && (typeof args.query !== 'string' || typeof args.excludeCurrentTrack !== 'boolean')) return reject('音乐请求参数结构无效')
  if (call.name === 'search_music' && !args.query.trim()) return reject('搜索目标不能为空', 'MISSING_QUERY')
  const source = args.authorizationSource ?? 'CURRENT_TURN'
  if (!['CURRENT_TURN', 'ACCEPTED_PROPOSAL'].includes(source)) return reject('授权来源无效')
  let query = typeof args.query === 'string' ? args.query.trim() : ''
  if (source === 'ACCEPTED_PROPOSAL') {
    const proposal = state.conversationState?.pendingProposal
    if (call.name !== 'recommend_music' || proposal?.type !== 'RECOMMEND' || proposal.status !== 'AWAITING_CONFIRMATION' || !proposal.query?.trim()) {
      return reject('没有仍有效的待确认音乐建议', 'PROPOSAL_EXPIRED')
    }
    // 对已接受的提议沿用原提议条件；若用户改变条件，由 Agent 决策为 CURRENT_TURN。
    query = proposal.query.trim()
  }
  const playback = state.playbackState
  if (call.name === 'playback_control') {
    if (!COMMANDS.has(args.command)) return reject('播放命令无效')
    if (playback?.status === 'none' || !(playback?.currentTrack ?? state.currentTrack)) return reject('当前没有可控制的歌曲', 'NO_CURRENT_TRACK')
  }
  // needs-device / autoplay-blocked 等状态可能由 Extension 恢复，不在 API 猜测设备结果。
  if (musicSearchMode === 'library' && ['needs-auth', 'needs-premium'].includes(playback?.availability)) {
    return reject('Spotify 当前没有可用的播放授权', 'PLAYBACK_UNAVAILABLE')
  }
  if (call.name === 'playback_control') {
    return { status: 'AUTHORIZED', source, evidence: quote, parameters: { command: args.command } }
  }
  let target, conditions
  try {
    target = call.name === 'search_music' ? normalizeTarget(args.target) : null
    conditions = call.name === 'recommend_music' ? normalizeConditions(source === 'ACCEPTED_PROPOSAL' ? state.conversationState.pendingProposal.conditions : args.conditions) : null
  } catch (error) { return reject(error.message) }
  const signals = call.name === 'recommend_music' ? recommendationSignals(state) : { excluded: [], preferred: [] }
  const uri = playback?.currentTrack?.uri ?? state.currentTrack?.uri
  return {
    status: 'AUTHORIZED', source, evidence: quote,
    parameters: { query, excludeUris: [...new Set([...(args.excludeCurrentTrack && uri ? [uri] : []), ...signals.excluded])], ...(target ? { target } : {}), ...(conditions ? { conditions } : {}), ...(signals.preferred.length ? { preferredUris: signals.preferred } : {}) },
  }
}

export function rejectedMusicActionResponse(code) {
  if (code === 'PLAYBACK_UNAVAILABLE') return '这次不能播放，先确认一下 Spotify 的连接状态吧。'
  if (code === 'NO_CURRENT_TRACK') return '现在没有正在使用的歌曲，暂时不能控制播放。'
  if (code === 'PROPOSAL_EXPIRED') return '刚才的选歌建议已经失效了。你现在想听什么？'
  if (code === 'MISSING_QUERY') return '你想找哪首歌或哪位歌手？'
  return '这次没有发出音乐操作。你可以告诉我现在想怎么听。'
}
