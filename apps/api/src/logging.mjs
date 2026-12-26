/**
 * 作用：统一 Mori API 自身及 Extension 转发日志的结构化输出格式。
 * 输入：日志分类、事件、附加业务字段或错误。
 * 输出：apps/api/logs/api_YYYY-MM-DD.log 与 backend_YYYY-MM-DD.log 中的单行中文日志。
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const logsDirectory = fileURLToPath(new URL('../logs/', import.meta.url))
let apiWriteQueue = Promise.resolve()
let backendWriteQueue = Promise.resolve()

export function logInfo(category, event, data = {}) {
  const entry = { timestamp: new Date().toISOString(), level: 'info', source: 'api', category, event, ...data }
  apiWriteQueue = enqueue(apiWriteQueue, 'api', entry, entry.timestamp)
  return apiWriteQueue
}

export function logError(category, event, error, data = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level: 'error',
    source: 'api',
    category,
    event,
    ...data,
    error: error instanceof Error ? error.message : String(error),
  }
  apiWriteQueue = enqueue(apiWriteQueue, 'api', entry, entry.timestamp)
  return apiWriteQueue
}

export function logExtensionEntry(entry) {
  const backendEntry = { receivedAt: new Date().toISOString(), source: 'backend', ...entry }
  backendWriteQueue = enqueue(backendWriteQueue, 'backend', backendEntry, backendEntry.receivedAt)
  return backendWriteQueue
}

export function dailyLogFileName(prefix, timestamp) {
  const date = new Date(timestamp)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${prefix}_${year}-${month}-${day}.log`
}

export function formatLogLine(entry) {
  const timestamp = entry.timestamp ?? entry.receivedAt
  const time = formatLocalTime(timestamp)
  const level = entry.level === 'error' ? '错误' : '信息'
  const identity = `${entry.category ?? 'unknown'}/${entry.event ?? 'unknown'}`
  const correlation = [entry.requestId ? `Request ${entry.requestId}` : null, entry.exchangeId ? `Exchange ${entry.exchangeId}` : null, entry.agentRunId ? `Run ${entry.agentRunId}` : null].filter(Boolean).join('，')
  return `${time} [${level}] [${identity}]${correlation ? ` [${correlation}]` : ''} ${describe(entry)}`
}

function enqueue(queue, prefix, entry, timestamp) {
  return queue
    .catch(() => undefined)
    .then(async () => {
      // Resolve the path for every entry so a long-running API switches files at local midnight.
      const filePath = path.join(logsDirectory, dailyLogFileName(prefix, timestamp))
      await mkdir(logsDirectory, { recursive: true })
      await appendFile(filePath, `${formatLogLine(entry)}\n`, 'utf8')
    })
    .catch((error) => {
      // File logging is the primary sink; stderr is reserved for failures to write that sink.
      console.error(`[Mori API] Failed to write ${prefix} log:`, error)
    })
}

function formatLocalTime(timestamp) {
  const date = new Date(timestamp)
  const parts = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((value) => String(value).padStart(2, '0'))
  return `${parts[0]}-${parts[1]}-${parts[2]} ${parts[3]}:${parts[4]}:${parts[5]}`
}

function describe(entry) {
  const key = `${entry.category}/${entry.event}`
  const descriptions = {
    'server/listening': () => `Mori API 已启动，监听地址 ${entry.url}，已加载 ${entry.cachedFeatures ?? 0} 首歌曲特征缓存。`,
    'music_preference/request_received': () => `收到音乐画像分析请求，共 ${entry.requestedTracks} 首歌曲，当前已有 ${entry.cachedFeatures} 首特征缓存。`,
    'music_preference/batch_completed': () => `音乐画像已处理 ${entry.processed}/${entry.total} 首；本批成功 ${entry.resolved} 首，缓存命中 ${entry.cacheHits} 首，新获取 ${entry.fetchedFeatures} 首。`,
    'music_preference/analysis_started': () => '音乐画像后台分析已开始。',
    'music_preference/analysis_reused': () => '音乐画像分析已在运行，本次操作继续等待现有任务。',
    'music_preference/library_sample_ready': () => `Spotify 曲库抽样完成，共选取 ${entry.sampledTracks} 首歌曲。`,
    'music_preference/analysis_completed': () => `音乐画像分析完成，成功分析 ${entry.analyzedTracks ?? entry.trackCount}/${entry.requestedTracks ?? entry.requestedCount} 首，当前缓存 ${entry.cachedFeatures ?? '—'} 首${metrics(entry)}${entry.portraitSource ? `；画像来源：${entry.portraitSource === 'llm' ? 'LLM' : '本地规则'}` : ''}。`,
    'music_preference/analysis_failed': () => `音乐画像分析失败：${safe(entry.error)}。`,
    'music_preference/portrait_generation_started': () => `开始调用 LLM 生成音乐画像（模型：${safe(entry.model)}；节奏 ${entry.rhythm}/100，能量 ${entry.energy}/100，律动 ${entry.groove}/100，情绪 ${entry.mood}/100）。`,
    'music_preference/portrait_generated': () => `LLM 音乐画像生成成功（模型：${safe(entry.model)}）：${safe(entry.summary)}；特征：${list(entry.traits)}；关键词：${list(entry.keywords)}。`,
    'music_preference/portrait_fallback': () => 'LLM 未配置，本次使用本地规则生成听歌偏好与音乐画像。',
    'music_preference/portrait_generation_failed': () => `LLM 画像生成失败，本次使用本地规则回退：${safe(entry.error)}。`,
    'music_preference/melodata_retry': () => `MeloData 请求暂时失败，正在进行第 ${entry.attempt} 次重试（原因：${reason(entry.reason)}${entry.status ? `，HTTP ${entry.status}` : ''}）。`,
    'music_preference/track_skipped': () => `单曲特征多次请求失败，已跳过该歌曲（原因：${reason(entry.reason)}${entry.status ? `，HTTP ${entry.status}` : ''}）。`,
    'spotify/authorization_connected': () => 'Spotify 账号连接成功。',
    'spotify/authorization_disconnected': () => 'Spotify 账号已断开连接。',
    'spotify/playback_host_ready': () => 'Spotify 播放设备已准备就绪。',
    'playback/track_changed': () => `开始播放《${safe(entry.title)}》— ${safe(entry.artist)}。`,
    'user_event/presence_toggled': () => `用户${entry.visible ? '显示' : '隐藏'}了 Mori。`,
    'user_event/mori_closed': () => `用户通过${entry.source === 'toolbar' ? '工具栏' : entry.source === 'panel' ? '面板' : '未知入口'}关闭了 Mori${entry.playbackStopped === false ? '；播放暂停失败' : ''}。`,
    'user_event/presence_moved': () => '用户移动了 Mori 的悬浮位置。',
    'user_event/mori_connect_spotify': () => '用户点击连接 Spotify。',
    'user_event/mori_disconnect_spotify': () => '用户点击断开 Spotify。',
    'user_event/mori_toggle_playback': () => '用户点击播放或暂停。',
    'user_event/mori_refresh_library': () => '用户手动刷新 Spotify 曲库。',
    'user_event/mori_save_memory': () => '用户点击保存音乐瞬间。',
    'user_event/mori_analyze_music_preference': () => '用户点击开始或重新分析音乐画像。',
    'user_event/playback_command': () => `用户点击${entry.command === 'previous' ? '上一首' : '下一首'}。`,
    'user_event/playback_mode_changed': () => `用户将播放模式切换为 ${safe(entry.mode)}。`,
    'user_event/track_selected': () => `用户选择播放歌曲 ${safe(entry.uri)}。`,
    'user_event/chat_submitted': () => `用户提交对话：“${safe(entry.text)}”。`,
    'memory/moment_saved': () => `音乐瞬间已保存${entry.track?.title ? `，歌曲《${safe(entry.track.title)}》` : ''}${entry.mood ? `，心情“${moodName(entry.mood)}”` : ''}。`,
    'memory/repository_ready': () => `Memory Repository 已连接 PostgreSQL + pgvector（向量维度 ${entry.dimensions}，Embedding 模型 ${safe(entry.embeddingModel)}）。`,
    'memory/chain_status': () => `repositoryAvailable=${entry.repositoryAvailable}，postTurnExtraction=${entry.postTurnExtraction}，threadBackend=${safe(entry.threadBackend)}，embeddingConfigured=${entry.embeddingConfigured}。`,
    'memory/post_turn_processing_completed': () => `抽取完成，事实 ${entry.factCount} 条，Moment ${entry.momentCount} 条，${entry.factCount ? '本轮刷新画像维度 ' + entry.tasteDimensionCount : '本轮未刷新画像'}。`,
    'memory/consolidation_completed': () => `巩固完成 ${entry.completed}/${entry.days} 天，事实 ${entry.factCount} 条，Moment ${entry.momentCount} 条，过期 ${entry.expired} 条，向量回填 ${entry.backfill?.filled} 条。`,
    'memory/conversation_stored': () => `已归档 ${entry.localDate} 的${entry.role === 'user' ? '用户消息' : 'Mori 回复'}（状态：${safe(entry.status)}）。`,
    'memory/listening_event_stored': () => `已记录听歌事件 ${safe(entry.type)}，歌曲 ${safe(entry.trackUri)}。`,
    'memory/moment_persisted': () => `音乐瞬间已写入长期 Memory（心情：${moodName(entry.mood)}${entry.trackUri ? `，歌曲：${safe(entry.trackUri)}` : ''}）。`,
    'memory/search_completed': () => `Memory 检索完成，模式 ${entry.mode === 'hybrid' ? '语义+关键词' : '关键词'}，返回 ${entry.matchCount} 条相关记忆。`,
    'memory/embedding_failed': () => `Memory 向量生成失败，本次降级为关键词能力：${safe(entry.error)}。`,
    'memory/moment_persist_failed': () => `音乐瞬间写入服务端失败：${safe(entry.error)}。`,
    'memory/listening_sync_failed': () => `听歌事件同步失败：${safe(entry.error)}。`,
    'memory/listening_graph_refresh_failed': () => `听歌事实已保存，但频繁收听关系刷新失败：${safe(entry.error)}。`,
    'memory/memory_deleted': () => entry.deleted ? '用户记忆已软删除，不再参与检索。' : '未找到需要删除的用户记忆。',
    'conversation/message_exchange': () => `对话完成：用户“${safe(entry.userText)}”，Mori“${safe(entry.moriText)}”。`,
    'conversation/chat_request_received': () => `扩展收到用户发送请求：“${safe(entry.text)}”。`,
    'conversation/conversation_user_message_stored': () => `用户消息已先落入本地会话存储（消息 ID：${safe(entry.userMessageId)}）。`,
    'conversation/agent_http_request_started': () => `开始请求 Mori Agent API：“${safe(entry.text)}”。`,
    'conversation/agent_http_request_completed': () => `Mori Agent API 已返回（HTTP ${safe(entry.httpStatus)}；动作：${safe(entry.actionType)}；Exchange：${safe(entry.exchangeId)}；Run：${safe(entry.agentRunId)}）。`,
    'conversation/agent_http_request_failed': () => `Mori Agent API 请求失败：${safe(entry.error)}。`,
    'conversation/agent_music_action_failed': () => `Agent 音乐动作执行失败（意图：${safe(entry.intent)}；查询：${safe(entry.query)}）：${safe(entry.error)}。`,
    'conversation/agent_playback_control_started': () => `Run ${safe(entry.agentRunId)} 的播放控制已交给客户端执行（${safe(entry.command)}）。`,
    'conversation/agent_playback_control_completed': () => `Run ${safe(entry.agentRunId)} 的播放控制已由客户端确认完成（${safe(entry.command)}；播放状态：${entry.isPlaying ? '播放中' : '已暂停'}；歌曲 URI：${safe(entry.trackUri)}）。`,
    'conversation/agent_playback_control_failed': () => `Run ${safe(entry.agentRunId)} 的播放控制执行失败（${safe(entry.command)}）：${safe(entry.error)}。`,
    'conversation/music_search_catalog_ready': () => `选歌候选已准备：个人曲库共 ${entry.libraryTracks ?? 0} 首，本地命中 ${entry.libraryMatches ?? 0} 首${entry.spotifyFallback ? `；本地未命中，已请求 Spotify Search，返回 ${entry.spotifyMatches ?? 0} 首` : '；未请求 Spotify Search'}。查询：“${safe(entry.query)}”。`,
    'conversation/spotify_search_failed': () => `个人曲库未命中后请求 Spotify Search 失败：${safe(entry.error)}。查询：“${safe(entry.query)}”。`,
    'song_understanding/cache_hit': () => `歌曲理解命中缓存：《${safe(entry.title)}》。`,
    'song_understanding/analysis_completed': () => `歌曲四层理解完成：《${safe(entry.title)}》；缺失层：${list(entry.missingLayers)}；模型：${safe(entry.model)}。`,
    'song_understanding/analysis_failed': () => `歌曲理解模型失败，已返回证据约束的降级结果：《${safe(entry.title)}》；原因：${safe(entry.error)}。`,
    'song_understanding/provider_failed': () => `歌曲理解数据源 ${safe(entry.provider)} 请求失败：《${safe(entry.title)}》；原因：${safe(entry.error)}。`,
    'music_knowledge/provider_availability': () => entry.musicKnowledge?.available
      ? `音乐知识查询已启用：${list(entry.musicKnowledge.providers)}。`
      : `音乐知识查询不可用：${safe(entry.musicKnowledge?.reason)}；已配置 Provider：${list(entry.musicKnowledge?.configuredProviders)}。`,
    'extension/content_contexts_reinjected': () => `扩展更新后已恢复 ${entry.restoredTabs}/${entry.attemptedTabs} 个网页。`,
    'extension/content_reinjection_failed': () => `扩展网页恢复失败：${safe(entry.error)}。`,
    'runtime/request_failed': () => `扩展请求 ${safe(entry.type)} 处理失败：${safe(entry.error)}。`,
    'diagnostic/daily_log_probe_first': () => '日志按日期创建测试（第一次写入）。',
    'diagnostic/daily_log_probe_second': () => '日志追加测试（第二次写入）。',
    'diagnostic/file_log_probe': () => '日志文件写入诊断测试。',
  }
  if (descriptions[key]) return descriptions[key]()
  if (entry.category === 'conversation' && (entry.event?.startsWith('music_') || entry.event?.startsWith('agent_music_') || entry.event === 'agent_track_played')) {
    return `【Music Tool｜${safe(entry.tool)}】${musicToolStepName(entry.event)}；Action ${safe(entry.actionId)}；${compactBusinessData(entry)}。${entry.error ? ` 错误：${safe(entry.error)}。` : ''}`
  }
  return `记录事件“${safe(entry.event)}”。${entry.error ? ` 错误：${safe(entry.error)}。` : ''}`
}

function musicToolStepName(event) {
  return ({
    agent_music_action_started: '客户端执行开始', music_catalog_request_started: '请求解析', music_catalog_source_planned: '数据源规划',
    music_local_catalog_load_started: '曲库加载开始', music_local_catalog_loaded: '曲库加载完成', music_local_catalog_failed: '曲库加载失败',
    music_query_prepared: '结构化查询', music_local_catalog_matched: '本地候选匹配', music_spotify_query_variants_prepared: 'Spotify 查询规划',
    music_spotify_query_attempted: 'Spotify 查询尝试', music_spotify_search_started: 'Spotify 检索开始', music_spotify_search_completed: 'Spotify 检索完成',
    music_spotify_search_failed: 'Spotify 检索失败', music_spotify_candidates_evaluated: 'Spotify 候选验收', music_catalog_source_selected: '数据源确定',
    music_candidate_recall_completed: '候选召回完成', music_recommendation_profile_loaded: '用户画像读取', music_feature_cache_lookup_started: '特征读取开始',
    music_feature_cache_lookup_completed: '特征读取完成', music_feature_cache_unavailable: '特征不可用', music_recommendation_ranking_started: '推荐排序开始',
    music_recommendation_ranking_completed: '推荐排序完成', music_query_validation_completed: '条件验收', music_candidate_selected: '最终选择',
    music_candidate_selection_empty: '无可用候选', agent_music_query_result: '业务查询结果', agent_music_candidate_selected: '播放目标确定', agent_track_played: '播放状态确认',
  })[event] ?? safe(event)
}

function compactBusinessData(entry) {
  const omitted = new Set(['timestamp','receivedAt','source','level','category','event','agentRunId','promptVersion','tool','actionId','error'])
  try { return safe(JSON.stringify(Object.fromEntries(Object.entries(entry).filter(([key]) => !omitted.has(key))))) }
  catch { return '无可读业务字段' }
}

function reason(value) {
  return ({ network: '网络异常', server_error: '服务端异常', network_retries_exhausted: '网络重试已耗尽', server_retries_exhausted: '服务端重试已耗尽' })[value] ?? safe(value)
}

function moodName(value) {
  return ({ calm: '平静', happy: '开心', healing: '治愈', moved: '感动', nostalgic: '怀念', low: '低落' })[value] ?? safe(value)
}

function metrics(entry) {
  if (entry.averageBpm === undefined) return ''
  const percent = (value) => value === null || value === undefined ? '—' : `${Math.round(Number(value) * 100)}%`
  return `；平均节奏 ${entry.averageBpm === null ? '—' : `${Math.round(Number(entry.averageBpm))} BPM`}，能量 ${percent(entry.energy)}，律动 ${percent(entry.groove)}，明亮度 ${percent(entry.mood)}，原声感 ${percent(entry.acousticness)}`
}

function list(value) {
  return Array.isArray(value) ? value.map(safe).join('、') : '—'
}

function safe(value) {
  if (value === null || value === undefined) return '—'
  return String(value).replaceAll(/\s+/g, ' ').trim()
}
