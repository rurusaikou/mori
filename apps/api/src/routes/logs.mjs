/**
 * 作用：接收 Extension 转发的结构化业务日志并输出到 API 终端。
 * 输入：POST /logs JSON 日志对象。
 * 输出：202 accepted 或可读的 400 JSON 错误。
 */
import { json, readRequestJson } from '../http.mjs'
import { logExtensionEntry } from '../logging.mjs'
import { MORI_AGENT_PROMPT_VERSION } from '../mori-agent/response/generation/prompts.mjs'
import { capabilityStage } from '../mori-agent/infrastructure/logger.mjs'

export async function handleLogsRoute(request, response) {
  try {
    const entry = await readRequestJson(request)
    if (!entry || typeof entry.category !== 'string' || typeof entry.event !== 'string') {
      json(request, response, 400, { error: 'Invalid log entry' }); return
    }
    await logExtensionEntry(entry)
    mirrorAgentClientEvent(entry)
    json(request, response, 202, { accepted: true })
  } catch (error) {
    json(request, response, error?.statusCode ?? 400, { error: error?.statusCode === 413 ? 'Request body is too large' : 'Invalid JSON' })
  }
}

function mirrorAgentClientEvent(entry) {
  const stages = {
    agent_playback_control_started: 'agent_client_action_started',
    agent_playback_control_completed: 'agent_client_action_completed',
    agent_playback_control_failed: 'agent_client_action_failed',
  }
  const musicToolEvent = entry.category === 'conversation'
    && (entry.event?.startsWith('music_') || ['agent_music_action_started', 'agent_music_query_result', 'agent_music_candidate_selected', 'agent_track_played', 'agent_action_failed'].includes(entry.event))
  const stage = entry.category === 'conversation' ? stages[entry.event] ?? (musicToolEvent ? 'agent_music_tool_flow' : null) : null
  if (!stage || typeof entry.agentRunId !== 'string' || !entry.agentRunId) return
  // Extension 与服务端不共享进程内 Run 对象；使用 agentRunId 把真实副作用回执追加到
  // 同一份 Capability Log，避免服务端 planned 与客户端 result 分散在两套日志中。
  capabilityStage({
    runId: entry.agentRunId,
    capability: 'conversation_agent',
    promptVersion: typeof entry.promptVersion === 'string' && entry.promptVersion ? entry.promptVersion : MORI_AGENT_PROMPT_VERSION,
    logSource: 'runtime',
  }, stage, {
    ...(musicToolEvent ? {
      tool: entry.tool ?? null,
      actionId: entry.actionId ?? null,
      clientEvent: entry.event,
      step: musicToolStep(entry.event),
      details: withoutEnvelope(entry),
      clientLevel: entry.level ?? 'info',
    } : {}),
    command: entry.command,
    status: entry.event.endsWith('_completed') ? 'COMPLETED' : entry.event.endsWith('_failed') ? 'FAILED' : 'STARTED',
    isPlaying: entry.isPlaying,
    trackUri: entry.trackUri ?? null,
    ...(entry.error ? { error: entry.error } : {}),
  })
}

function musicToolStep(event) {
  return ({
    agent_music_action_started: '客户端执行开始',
    music_catalog_request_started: '请求解析', music_catalog_source_planned: '数据源规划',
    music_local_catalog_load_started: '曲库加载开始', music_local_catalog_loaded: '曲库加载完成', music_local_catalog_failed: '曲库加载失败',
    music_query_prepared: '结构化查询', music_local_catalog_matched: '本地候选匹配',
    music_spotify_query_variants_prepared: 'Spotify 查询规划', music_spotify_query_attempted: 'Spotify 查询尝试',
    music_spotify_search_started: 'Spotify 检索开始', music_spotify_search_completed: 'Spotify 检索完成', music_spotify_search_failed: 'Spotify 检索失败',
    music_spotify_candidates_evaluated: 'Spotify 候选验收', music_catalog_source_selected: '数据源确定', music_candidate_recall_completed: '候选召回完成',
    music_recommendation_profile_loaded: '用户画像读取', music_feature_cache_lookup_started: '音乐特征读取开始',
    music_feature_cache_lookup_completed: '音乐特征读取完成', music_feature_cache_unavailable: '音乐特征不可用',
    music_recommendation_ranking_started: '推荐排序开始', music_recommendation_ranking_completed: '推荐排序完成',
    music_query_validation_completed: '结构化条件验收', music_candidate_selected: '最终候选选择', music_candidate_selection_empty: '无可用候选',
    agent_music_query_result: '业务查询结果', agent_music_candidate_selected: '播放目标确定', agent_track_played: '播放状态确认', agent_action_failed: '客户端执行失败',
  })[event] ?? event
}

function withoutEnvelope(entry) {
  const { timestamp, receivedAt, source, level, category, event, agentRunId, promptVersion, tool, actionId, ...details } = entry
  return details
}
