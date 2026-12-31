import { musicQueryFromLegacy, normalizeTarget, normalizeConditions, normalizeMusicQuery, normalizeMusicTask, recommendationSignals } from '../../music/catalog/music-request.mjs'
/**
 * Unified 的动作策略只校验执行边界。Tool Call 的语义正确性由 Unified Agent 和
 * 真实模型评测负责；当前原文由服务端绑定；兼容旧调用的显式引句仍校验，不等于独立的语义授权证明。
 */
import { effectiveConstraints, normalizeSessionConstraints, sessionConstraintsEnabled } from '../state/session-constraints.mjs'
const MUSIC_TOOLS = new Set(['search_music', 'recommend_music', 'playback_control'])
const COMMANDS = new Set(['PAUSE', 'RESUME', 'NEXT', 'PREVIOUS'])

export function isMusicSideEffectTool(name) { return MUSIC_TOOLS.has(name) }

/** A narrow safety veto, not a second intent classifier: explicit prohibitions cannot
 * authorize the very action they forbid. Mixed/ambiguous turns are left to the Agent.
 * Do not treat dislike ('不喜欢') or negation of an unrelated operation as a veto.
 */
export function explicitlyForbidsMusicAction(message, toolName, command = null) {
  const normalized = String(message ?? '').normalize('NFKC').replaceAll(/\s+/gu, '')
  const segments = normalized.split(/[，,。;；!！?？]|但是|不过|而是|改成|然后/u).filter(Boolean)
  const negation = '(?:不要|别|不许|禁止|不准|千万别|先别|无需|不用|停止|取消)'
  const musicOperation = '(?:暂停|停歌|停播|关音乐|继续播放|恢复播放|播放|放歌|播歌|选歌|推荐|下一首|上一首|切歌|切回|换歌|换一首|跳过|找歌|搜歌)'
  const prohibited = segments.findIndex((part) => new RegExp(`${negation}(?:再|给我|帮我|现在|先|继续|随便){0,3}${musicOperation}`, 'u').test(part))
  if (prohibited < 0) return false
  // A later affirmative request can supersede an earlier prohibition. It still
  // needs the normal Agent decision and runtime policy; this only removes a veto.
  const positive = (part) => {
    if (new RegExp(`${negation}(?:再|给我|帮我|现在|先|继续|随便){0,3}${musicOperation}`, 'u').test(part)) return false
    if (toolName === 'playback_control') {
      const verbs = { PAUSE: /暂停|停歌|停播/u, RESUME: /继续播放|恢复播放/u, NEXT: /下一首|切歌|换歌|换一首|跳过/u, PREVIOUS: /上一首|切回/u }
      return (verbs[command] ?? /a^/u).test(part)
    }
    return /(?:放|播|听|选|推荐|换|切|找|搜)(?:一首|首歌|歌|音乐)|下一首/u.test(part)
  }
  return !segments.slice(prohibited + 1).some(positive)
}

export function validateMusicActionPolicy(call, state, { musicSearchMode = 'library', enabled = true } = {}) {
  const reject = (reason, code = 'INVALID_ACTION') => ({ status: 'REJECTED', code, reason })
  if (!enabled || !isMusicSideEffectTool(call?.name)) return reject('该音乐 Tool 未开放', 'TOOL_DISABLED')
  const args = call.arguments
  if (!args || typeof args !== 'object' || Array.isArray(args)) return reject('动作参数必须是 JSON 对象')
  const allowedKeys = call.name === 'playback_control'
    ? ['command', 'authorizationQuote']
    : ['query', 'authorizationQuote', 'excludeCurrentTrack', 'task', 'musicQuery', ...(call.name === 'recommend_music' ? ['authorizationSource', 'conditions', 'continueSelection'] : ['target'])]
  if (Object.keys(args).some((key) => !allowedKeys.includes(key))) return reject('动作参数包含未声明字段')
  const quote = args.authorizationQuote === undefined ? state.userMessage?.trim() : typeof args.authorizationQuote === 'string' ? args.authorizationQuote.trim() : ''
  if (!quote || typeof state.userMessage !== 'string' || !state.userMessage.includes(quote)) {
    return reject('动作授权引句必须是本轮用户原文的连续片段', 'INVALID_EVIDENCE')
  }
  if (call.name !== 'playback_control' && (typeof args.query !== 'string' || typeof args.excludeCurrentTrack !== 'boolean')) return reject('音乐请求参数结构无效')
  if (call.name === 'search_music' && !args.query.trim()) return reject('搜索目标不能为空', 'MISSING_QUERY')
  if (explicitlyForbidsMusicAction(state.userMessage, call.name, args.command)) {
    return reject('用户明确禁止本轮音乐操作', 'ACTION_NEGATED')
  }
  const source = args.authorizationSource ?? 'CURRENT_TURN'
  if (!['CURRENT_TURN', 'ACCEPTED_PROPOSAL'].includes(source)) return reject('授权来源无效')
  if (args.continueSelection !== undefined && typeof args.continueSelection !== 'boolean') return reject('延续选歌范围参数无效')
  if (args.continueSelection && source !== 'CURRENT_TURN') return reject('延续选歌范围与待确认提议不能同时使用')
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
    // 换一首保持 NEXT 队列切歌语义；effectiveConstraints 只透传本轮生效约束
    // （持续约束优先，无约束时靠 last_music_request 承接，不升级排他）。
    const effective = sessionConstraintsEnabled()
      ? effectiveConstraints(state.conversationState?.sessionConstraints,
          ['NEXT', 'PREVIOUS'].includes(args.command) ? state.conversationState?.activeMusicRequest : null)
      : null
    return { status: 'AUTHORIZED', source, evidence: quote,
      parameters: { command: args.command, ...(effective ? { effectiveConstraints: effective } : {}) } }
  }
  let target, conditions, task, musicQuery
  const signals = call.name === 'recommend_music' ? recommendationSignals(state) : { excluded: [], preferred: [] }
  try {
    // Extension 优先执行结构化查询。接受提议时文本、范围与目录目标必须来自同一份原提议。
    task = source === 'ACCEPTED_PROPOSAL' ? null : normalizeMusicTask(args.task)
    target = call.name === 'search_music' ? normalizeTarget(args.target) : null
    conditions = call.name === 'recommend_music' ? normalizeConditions(source === 'ACCEPTED_PROPOSAL' ? state.conversationState.pendingProposal.conditions : args.conditions) : null
    if (call.name === 'recommend_music' && args.continueSelection) {
      const previous = state.conversationState?.activeMusicRequest
      if (previous?.taskId && previous.query) {
        const previousQuery = normalizeMusicQuery(previous.query)
        const inheritedEntity = normalizeTarget({ artist: previousQuery?.entity?.artist, album: previousQuery?.entity?.album })
        musicQuery = previousQuery ? { ...previousQuery, entity: inheritedEntity } : null
        conditions = normalizeConditions({ target: inheritedEntity, features: previousQuery?.preferences })
        query = [inheritedEntity?.artist, inheritedEntity?.album].filter(Boolean).join(' ') || previous.queryText
      } else if (previous && (previous.target || previous.conditions || previous.intent === 'RECOMMEND')) {
        const previousTarget = previous.conditions?.target ?? previous.target
        // A single recording/title is not a reusable selection range. Keep broader catalog and
        // measured-feature constraints only. This never reuses a historical authorization.
        const inheritedTarget = normalizeTarget({ artist: previousTarget?.artist, album: previousTarget?.album })
        conditions = normalizeConditions({ target: inheritedTarget, features: previous.conditions?.features })
        query = inheritedTarget ? [inheritedTarget.artist, inheritedTarget.album].filter(Boolean).join(' ') : previous.intent === 'RECOMMEND' && !previousTarget?.title ? previous.query : ''
      }
    }
    const exclusions = [...new Set([...((args.excludeCurrentTrack || args.continueSelection) && (playback?.currentTrack?.uri ?? state.currentTrack?.uri) ? [playback?.currentTrack?.uri ?? state.currentTrack?.uri] : []), ...signals.excluded])]
    const requestedMusicQuery = source === 'ACCEPTED_PROPOSAL' ? null : normalizeMusicQuery(args.musicQuery)
    musicQuery = args.continueSelection && musicQuery ? musicQuery : requestedMusicQuery ?? musicQuery ?? musicQueryFromLegacy({ target, conditions, task, excludeUris: exclusions, limit: 1 })
    // Runtime-owned feedback and current-track exclusions cannot be removed by model arguments.
    musicQuery = { ...musicQuery, exclusions: { uris: [...new Set([...musicQuery.exclusions.uris, ...exclusions])] } }
  } catch (error) { return reject(error.message) }
  const applied = applySessionConstraints({ musicQuery, target, conditions }, state, args)
  return {
    status: 'AUTHORIZED', source, evidence: quote,
    parameters: { query, excludeUris: applied.musicQuery.exclusions.uris, ...(applied.target ? { target: applied.target } : {}), ...(applied.conditions ? { conditions: applied.conditions } : {}), ...(task ? { task } : {}), musicQuery: applied.musicQuery, ...(signals.preferred.length ? { preferredUris: signals.preferred } : {}), ...(applied.effectiveConstraints ? { effectiveConstraints: applied.effectiveConstraints } : {}) },
  }
}

export function rejectedMusicActionResponse(code) {
  if (code === 'PLAYBACK_UNAVAILABLE') return '这次不能播放，先确认一下 Spotify 的连接状态吧。'
  if (code === 'NO_CURRENT_TRACK') return '现在没有正在使用的歌曲，暂时不能控制播放。'
  if (code === 'PROPOSAL_EXPIRED') return '刚才的选歌建议已经失效了。你现在想听什么？'
  if (code === 'ACTION_NEGATED') return '好的，不会执行你刚才禁止的音乐操作。'
  if (code === 'MISSING_QUERY') return '你想找哪首歌或哪位歌手？'
  return '这次没有发出音乐操作。你可以告诉我现在想怎么听。'
}

/**
 * 硬约束并入 musicQuery.entity 下发（Extension 现有 target 过滤即生效，
 * executeMusicQuery 再复核）；effectiveConstraints 只作透传与日志，
 * mood 不承诺精确过滤。当前明确指定歌曲/歌手是单次覆盖，不改 session，
 * 也不被持续约束改写；continueSelection 承接旧范围时持续约束优先。
 */
function applySessionConstraints({ musicQuery, target, conditions }, state, args) {
  if (!sessionConstraintsEnabled()) return { musicQuery, target, conditions, effectiveConstraints: null }
  const constraints = normalizeSessionConstraints(state.conversationState?.sessionConstraints)
  const entity = musicQuery.entity
  const specifiedTitle = entity?.title ?? conditions?.target?.title ?? target?.title ?? null
  const mayMerge = constraints.artist && !specifiedTitle
    && (!entity?.artist || (args.continueSelection && entity.artist !== constraints.artist))
  if (mayMerge) {
    const mergedEntity = { title: null, artist: constraints.artist, album: entity?.album ?? null, version: entity?.version ?? null }
    musicQuery = { ...musicQuery, entity: mergedEntity }
    if (target) target = { ...target, artist: constraints.artist }
    // recommend 的 conditions 与 musicQuery.entity 保持同一歌手，避免两处口径漂移。
    if (!target) {
      conditions = { target: { title: null, artist: constraints.artist, album: conditions?.target?.album ?? null, version: conditions?.target?.version ?? null }, features: conditions?.features ?? null }
    }
  }
  const appliedArtist = musicQuery.entity?.artist ?? null
  const effective = appliedArtist || constraints.mood
    ? { artist: appliedArtist, exclusiveArtist: Boolean(appliedArtist && appliedArtist === constraints.artist && constraints.exclusiveArtist), mood: constraints.mood }
    : null
  return { musicQuery, target, conditions, effectiveConstraints: effective }
}
