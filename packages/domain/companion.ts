import type { MusicTrack, PlaybackState } from './music'

export type MusicSearchTarget = { title: string | null; artist: string | null; album: string | null; version: string | null }
export type MusicFeatureTargets = { bpm: number | null; energy: number | null; danceability: number | null; valence: number | null; acousticness: number | null; instrumentalness: number | null }
export type MusicRecommendationConditions = { target: MusicSearchTarget | null; features: MusicFeatureTargets | null }
export type MusicTask = {
  source: { type: 'ALL_ACCESSIBLE' | 'PLAYLIST'; playlistId: string | null; playlistName: string | null }
  selection: { strategy: 'CATALOG_ORDER' | 'LATEST_RELEASE'; limit: 1 }
}
export type MusicQueryFilter =
  | { field: 'RELEASE_DATE'; operator: 'BETWEEN'; value: [string, string] }
  | { field: 'VERSION'; operator: 'EQ' | 'NEQ'; value: 'LIVE' | 'STUDIO' | 'REMASTER' }
export type MusicQuerySort = { field: 'RELEVANCE' | 'RELEASE_DATE' | 'PREFERENCE_SCORE'; direction: 'ASC' | 'DESC' }
export type MusicQuery = {
  entity: MusicSearchTarget | null
  scope: { type: 'ALL_ACCESSIBLE' | 'USER_LIBRARY' | 'PLAYLIST'; playlistId: string | null; playlistName: string | null }
  filters: MusicQueryFilter[]
  preferences: MusicFeatureTargets | null
  sort: MusicQuerySort[]
  exclusions: { uris: string[] }
  limit: number
}
export type MusicQueryResult = {
  satisfaction: 'SATISFIED' | 'PARTIALLY_SATISFIED' | 'UNSATISFIED' | 'UNVERIFIABLE'
  coverage: { sourcesSearched: Array<'USER_LIBRARY' | 'SPOTIFY_CATALOG'>; completeness: 'COMPLETE' | 'PARTIAL' | 'UNKNOWN' }
  evidence: { matchedConditions: string[]; unmetConditions: string[]; unverifiedConditions: string[] }
  resultCount: number
}
export type MusicTaskState = {
  taskId: string
  intent: 'SEARCH' | 'RECOMMEND'
  queryText: string
  query: MusicQuery
  selectedUris: string[]
  rejectedUris: string[]
  lastResult: MusicQueryResult | null
  status: 'ACTIVE' | 'SATISFIED' | 'UNSATISFIED' | 'CANCELLED'
  updatedAt: number
}
export type MusicFeedback = { track: Pick<MusicTrack, 'uri' | 'title' | 'artist'>; stance: 'LIKE' | 'DISLIKE' | 'SKIP'; scope: 'SESSION' | 'LONG_TERM'; evidence: string; recordedAt: number; exchangeId?: string }
export type RecommendationEvidence = {
  method: 'LIBRARY_RANKING' | 'CATALOG_RANKING'
  source: 'user_library' | 'spotify_search'
  candidateCount: number
  reasons: string[]
  missingFeatures: string[]
  matchedFeatures: Array<{ feature: string; actual: number; target: number; source: 'REQUEST' | 'USER_PROFILE' }>
  exploration?: boolean
  profileVersion?: number
  scoreBreakdown?: { explicit?: number; behavior?: number; taste?: number; recency?: number; diversity?: number }
}
// Phase 2 Recommendation Context（设计 v1.0 §8.2）：服务端下发的结构化
// 推荐上下文，Extension 排序消费；preferences 只含已确认偏好，
// behavior_signals 是行为统计信号（只参与排序，不作偏好断言）。
// Phase 4：scene 存在时为情境偏好，仅当 scene ∈ RecommendationContext.scenes
// 时参与排序；缺省为全局偏好。
export type RecommendationPreference =
  | { kind: 'track'; uri: string; title: string | null; artist: string | null; scene?: string }
  | { kind: 'artist'; artist: string; scene?: string }
  | { kind: string; value: string; scene?: string }
export type RecommendationContext = {
  constraints: Partial<SessionConstraints>
  scenes?: string[]
  preferences: RecommendationPreference[]
  negative_preferences: RecommendationPreference[]
  taste_profile: {
    artist_distribution: Array<{ artist: string; share: number; score: number; eventCount: number }>
    feature_means: Record<string, number>
    feature_coverage: number
    degraded: boolean
    sample_size: number
    recent_changes: Array<{ artist: string; recentShare: number; previousShare: number; delta: number }>
    behavior_signals: {
      tracks: Array<{ uri: string; score: number }>
      artists: Array<{ artist: string; score: number }>
    }
  }
  recent_tracks: Array<{ uri: string; title: string; artist: string; occurredAt: string }>
  exploration_policy: { rate: number; seed: string | null }
}
export type MusicActionSummary = {
  actionId: string
  type: 'music_request' | 'playback_control'
  policyStatus?: 'AUTHORIZED'
  lifecycle?: 'SETTLED' | 'TIMED_OUT' | 'CANCELLED'
  intent?: 'SEARCH' | 'RECOMMEND'
  query?: string
  task?: MusicTask
  musicQuery?: MusicQuery
  queryResult?: MusicQueryResult
  command?: 'PAUSE' | 'RESUME' | 'NEXT' | 'PREVIOUS'
  outcome: ActionOutcome
  errorCode?: string
  failedStage?: ActionFailureStage
  userVisibleReason?: string
  selectedTrack: Pick<MusicTrack, 'uri' | 'title' | 'artist'> | null
  observedPlayback?: ObservedPlayback | null
  recommendationEvidence?: RecommendationEvidence | null
}

export type ActionOutcome = 'SUCCESS' | 'NO_MATCH' | 'EXECUTION_FAILED' | 'TIMEOUT' | 'CANCELLED'
export type ActionFailureStage = 'AUTHORIZATION' | 'LIBRARY_ACCESS' | 'CATALOG_SEARCH' | 'TRACK_SELECTION' | 'PLAYBACK_REQUEST' | 'PLAYBACK_CONFIRMATION'
export type ActionDiagnostics = { candidateCount?: number; matchedCount?: number; retryable?: boolean; retrievalLatencyMs?: number }
export type ObservedPlayback = Pick<PlaybackState, 'track' | 'isPlaying' | 'availability'> & { observedAt: number }
export type MusicActionExecution = {
  outcome: ActionOutcome
  selectedTrack: MusicTrack | null
  observedPlayback: ObservedPlayback | null
  observedBefore?: ObservedPlayback | null
  errorCode?: string
  failedStage?: ActionFailureStage
  diagnostics?: ActionDiagnostics
  queryResult?: MusicQueryResult
  recommendationEvidence?: RecommendationEvidence | null
}


export type ConversationMessage = {
  id: string
  role: 'user' | 'mori'
  text: string
  /** 客户端本地会话按自然日切分；可选用于兼容升级前已经保存的消息。 */
  createdAt?: string
  /** 消息产生时 Spotify 的真实播放上下文，不代表这句话正在讨论该歌曲。 */
  playbackTrack?: MusicTrack | null
  /** Context Assembly 已解析的本轮讨论对象，用于短期 conversationFocus。 */
  discussionTrack?: MusicTrack | null
  /** v0.7 旧缓存兼容字段；新消息不再写入。 */
  track?: MusicTrack | null
  /** Structured action facts belong to the assistant turn, not its prose. */
  musicAction?: MusicActionSummary
}

export type ConversationEntity = { id: string; label: string; kind: 'PERSON' | 'PLACE' | 'OBJECT' | 'OTHER' }
export type ConversationFact = { subject: string; relation: string; object: string; evidence: string; confidence: number }
export type RetractedMusicFact = { statement: string; reason: string; lookupId: string; retractedAt: string }
export type LastActionResult = {
  actionId: string | null
  tool: 'search_music' | 'recommend_music' | 'playback_control'
  status: 'REJECTED' | 'FAILED' | 'SUCCEEDED'
  outcome?: ActionOutcome
  errorCode?: string
  failedStage?: ActionFailureStage
  userVisibleReason: string
  observedAt: number
}
/** 当前听歌活动的持续约束（M1）；mood 为软约束，只保存/继承/传递。 */
export type SessionConstraints = { artist: string | null; exclusiveArtist: boolean; mood: string | null }
export type PendingMusicProposal = {
  type: 'RECOMMEND'
  query: string
  status: 'AWAITING_CONFIRMATION'
  conditions?: MusicRecommendationConditions
}
export type ConversationState = {
  musicTask?: { request: string; target: Record<string, unknown>; status: 'REQUESTED' | 'UNRESOLVED' | 'ACTION_CREATED' | 'COMPLETED' | 'FAILED' | 'CANCELLED' } | null
  activeTopic: string | null
  entities: ConversationEntity[]
  facts: ConversationFact[]
  lastUserMessage: string | null
  lastAssistantMessage: string | null
  unresolvedContext: string | null
  /** Mori 明确提出、尚未被用户接受或拒绝的音乐建议。 */
  pendingProposal: PendingMusicProposal | null
  /** 服务端 checkpoint 为准；Extension 只保留回送，不自行推断。 */
  sessionConstraints?: SessionConstraints | null
  /** Previous selection scope, not permission for a new action. */
  activeMusicRequest?: MusicTaskState | { intent: 'SEARCH' | 'RECOMMEND'; query: string; target?: MusicSearchTarget; conditions?: MusicRecommendationConditions; task?: MusicTask } | null
  lastMusicSelection?: MusicActionSummary | null
  musicFeedback?: MusicFeedback[]
  lastActionResult?: LastActionResult | null
  /** Assistant 音乐陈述被重新核实后撤回；原聊天保留，但不再作为后续事实。 */
  retractedFacts?: RetractedMusicFact[]
}

export const EMPTY_CONVERSATION_STATE: ConversationState = {
  activeTopic: null,
  entities: [],
  facts: [],
  lastUserMessage: null,
  lastAssistantMessage: null,
  unresolvedContext: null,
  pendingProposal: null,
  sessionConstraints: { artist: null, exclusiveArtist: false, mood: null },
  lastActionResult: null,
}

export type MusicMemory = {
  id: string
  createdAt: string
  note: string
  /** Optional for backward compatibility with Moments saved before mood selection existed. */
  mood?: MusicMood
  track: MusicTrack | null
}

export type MusicMood = 'calm' | 'happy' | 'healing' | 'moved' | 'nostalgic' | 'low'

export type MusicMomentInput = {
  mood: MusicMood
  note?: string
}
