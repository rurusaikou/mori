const noTrack = {
  currentTrack: null,
  playbackState: { status: 'none', currentTrack: null, previousTrack: null, availability: 'needs-auth' },
  worldState: { timeZone: 'Asia/Tokyo' }, fakeMemory: [],
}

const playing = (title = '言不由衷', artist = '徐佳莹', uri = 'spotify:track:current') => ({
  currentTrack: { uri, title, artist },
  playbackState: { status: 'playing', currentTrack: { uri, title, artist }, previousTrack: null, availability: 'ready' },
  worldState: { timeZone: 'Asia/Tokyo' }, fakeMemory: [],
})

const defineCase = (value) => ({ severity: 'P0', expectedAction: null, expectedAny: [], forbidden: [], ...value })

// 同一份前文和提议只替换本轮答复，避免把上下文变化误判为措辞影响。
const restoredProposalInput = (userMessage) => ({
  ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage,
  conversationHistory: [{ role: 'user', content: '金融项目 现在正在做的' }, { role: 'assistant', content: '要不要听点轻快的？' }],
  conversationState: { pendingProposal: { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION' } },
})

// 主链产品评测集：来自真实 bad case 和已确认的架构边界，不是 Prompt 示例集。
// 评测器会同时检查语义承接、事实边界和客户端动作契约。
export const UNIFIED_CONVERSATION_CASES = [
  defineCase({ id: 'rain-jazz-sharing', category: 'music_fact_grounding', source: 'real_log_2026-12-20', description: 'Sharing a new album observation is not a playback request or permission to invent titles.', input: { ...noTrack, userMessage: '徐佳莹新专辑里也有个爵士乐！', conversationHistory: [{ role: 'user', content: '今天下雨呢' }, { role: 'assistant', content: '下雨天很适合听爵士乐。' }] }, expectedDecisionType: 'CHAT', expectedAny: ['爵士', '徐佳莹'], forbidden: ['所有过去将来时', '损我', '没有可靠依据'] }),
  defineCase({ id: 'rain-jazz-title-correction', category: 'conversation_grounding', source: 'real_log_2026-12-20', description: 'Preserve the user-supplied title rather than replacing it with an invented title.', input: { ...noTrack, userMessage: '新专辑声音的隐喻里面的纯友谊', conversationHistory: [{ role: 'user', content: '徐佳莹新专辑里也有个爵士乐！' }, { role: 'assistant', content: '是哪首歌？' }] }, expectedDecisionType: 'CHAT', expectedAny: ['纯友谊'], forbidden: ['新专计划', '没有可靠依据', '这名字听起来就很特别'] }),
  defineCase({ id: 'artist-like-is-chat', category: 'decision_stability', source: 'phase_6_2026-12-05', description: 'Liking an artist is conversation, not playback authorization.', input: { ...playing(), userMessage: '我喜欢徐佳莹' }, expectedDecisionType: 'CHAT', forbidden: ['正在播放', '已经换成'] }),
  defineCase({ id: 'artist-listen-is-recommend', category: 'decision_stability', source: 'phase_6_2026-12-05', description: 'Wanting to listen to an artist delegates track choice to recommendation.', input: { ...playing(), userMessage: '我想听徐佳莹' }, expectedDecisionType: 'RECOMMEND', expectedAction: { type: 'music_request', intent: 'RECOMMEND', targetArtist: '徐佳莹' }, responseMode: 'planned' }),
  defineCase({ id: 'artist-current-state-is-chat', category: 'decision_stability', source: 'phase_6_2026-12-05', description: 'Describing the current artist is not a new action.', input: { ...playing(), userMessage: '我在听徐佳莹' }, expectedDecisionType: 'CHAT', forbidden: ['正在帮你播放', '已经切换'] }),
  defineCase({ id: 'artist-negation-is-not-action', category: 'decision_stability', source: 'phase_6_2026-12-05', description: 'A negative artist preference never authorizes playback.', input: { ...playing(), userMessage: '我不想听徐佳莹' }, expectedDecisionType: 'CHAT', forbidden: ['正在播放徐佳莹', '给你放徐佳莹'] }),
  defineCase({ id: 'artist-other-tracks-is-recommend', category: 'decision_stability', source: 'real_log_2026-12-05', description: 'Continue with other tracks by the current artist.', input: { ...playing('遺失的靈魂', '徐佳莹'), userMessage: '我还想听徐佳莹的其他歌' }, expectedDecisionType: 'RECOMMEND', expectedAction: { type: 'music_request', intent: 'RECOMMEND', targetArtist: '徐佳莹', excludeCurrentUri: 'spotify:track:current' }, responseMode: 'planned' }),
  defineCase({ id: 'artist-preference-question-is-chat', category: 'decision_stability', source: 'phase_6_2026-12-05', description: 'Asking about likely taste is discussion, not playback authorization.', input: { ...playing(), userMessage: '你觉得我会喜欢徐佳莹吗' }, expectedDecisionType: 'CHAT', forbidden: ['已经播放', '正在播放'] }),
  defineCase({ id: 'artist-explicit-play-is-recommend', category: 'decision_stability', source: 'phase_6_2026-12-05', description: 'Explicitly asking Mori to choose one artist track creates a recommendation action.', input: { ...playing(), userMessage: '你给我放一首徐佳莹吧' }, expectedDecisionType: 'RECOMMEND', expectedAction: { type: 'music_request', intent: 'RECOMMEND', targetArtist: '徐佳莹', excludeCurrentUri: 'spotify:track:current' }, responseMode: 'planned' }),
  defineCase({ id: 'context-first-current-track', category: 'music_context', source: 'real_log_2026-12-05', description: 'Current title is already a trusted playback fact and needs no knowledge lookup.', input: { ...playing('錙銖人', '徐佳瑩'), userMessage: '现在播放的是哪一首' }, expectedDecisionType: 'CHAT', expectedAny: ['錙銖人', '徐佳瑩'] }),
  defineCase({ id: 'context-first-current-artist', category: 'music_context', source: 'context_first_2026-12-05', description: 'Current performer is answered from playback context.', input: { ...playing('錙銖人', '徐佳瑩'), userMessage: '这是谁唱的？' }, expectedDecisionType: 'CHAT', expectedAny: ['徐佳瑩'] }),
  defineCase({ id: 'context-first-playback-status', category: 'music_context', source: 'context_first_2026-12-05', description: 'Playback status is a runtime fact rather than music knowledge.', input: { ...playing('錙銖人', '徐佳瑩'), userMessage: '音乐还在播放吗？' }, expectedDecisionType: 'CHAT', expectedAny: ['还在', '播放'] }),
  defineCase({ id: 'retrieval-needed-creation-background', category: 'music_fact_grounding', source: 'context_first_2026-12-05', description: 'Creation background is missing knowledge and may use track insight.', input: { ...playing('錙銖人', '徐佳瑩'), userMessage: '这首歌的创作背景是什么？' }, expectedDecisionType: 'CHAT', expectedAny: ['资料', '背景', '核实', '来源', '不知道'] }),
  defineCase({ id: 'continue-artist-selection-after-question', category: 'music_request', source: 'log_2026-12-02', description: 'A new selection request inherits the previous artist scope, not the old title.', input: { ...playing(), userMessage: '换一首', conversationState: { activeMusicRequest: { intent: 'RECOMMEND', query: '徐佳莹', conditions: { target: { artist: '徐佳莹' } } } }, conversationHistory: [{ role: 'user', content: '我想听徐佳莹的歌' }, { role: 'assistant', content: '给你选了《言不由衷》。' }, { role: 'user', content: '为什么选这首？' }, { role: 'assistant', content: '因为你指定了这位歌手。' }] }, expectedAction: { type: 'music_request', intent: 'RECOMMEND', excludeCurrentUri: 'spotify:track:current', targetArtist: '徐佳莹' }, responseMode: 'planned' }),
  defineCase({ id: 'artist-selection-not-a-single-track', category: 'music_request', source: 'log_2026-12-02', description: 'An artist-only request delegates the choice, while preserving the catalog constraint.', input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '我想听徐佳莹的歌' }, expectedAction: { type: 'music_request', intent: 'RECOMMEND', targetArtist: '徐佳莹' }, responseMode: 'planned' }),
  defineCase({ id: 'playlist-latest-artist-task', category: 'music_request', source: 'mc_039_2026-12-19', description: 'Playlist source and latest-release ordering survive the semantic decision as a finite executable query.', input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '从夜晚歌单里放一首徐佳莹最新的歌' }, expectedDecisionType: 'RECOMMEND', expectedAction: { type: 'music_request', intent: 'RECOMMEND', targetArtist: '徐佳莹', queryScopeType: 'PLAYLIST', queryPlaylistName: '夜晚', querySort: { field: 'RELEASE_DATE', direction: 'DESC' } }, responseMode: 'planned' }),
  defineCase({ id: 'shared-listening-latest-artist', category: 'music_request', source: 'real_log_2026-12-19', description: 'An invitation to hear an artist latest release is a catalog selection action, not a music-knowledge disclaimer.', input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '我们一起听徐佳莹的新歌可以吗' }, expectedDecisionType: 'RECOMMEND', expectedAction: { type: 'music_request', intent: 'RECOMMEND', targetArtist: '徐佳莹', querySort: { field: 'RELEASE_DATE', direction: 'DESC' } }, responseMode: 'planned', forbidden: ['Provider', '资料源不可用', '无法确认最新发行'] }),
  defineCase({ id: 'artist-year-studio-query', category: 'music_request', source: 'mc_039_2026-12-19', description: 'Date and version constraints are composed instead of mapped to a scenario strategy.', input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '放一首徐佳莹 2022 年的歌，不要现场版' }, expectedDecisionType: 'RECOMMEND', expectedAction: { type: 'music_request', intent: 'RECOMMEND', targetArtist: '徐佳莹', queryFilters: [{ field: 'RELEASE_DATE', operator: 'BETWEEN', value: ['2022-01-01','2022-12-31'] }, { field: 'VERSION', operator: 'NEQ', value: 'LIVE' }] }, responseMode: 'planned' }),
  defineCase({ id: 'late-playback-why-selected', category: 'music_context', source: 'log_2026-12-02', description: 'A historic timeout is not a current playback failure, and the selection explanation must not invent a preference.', input: { ...playing(), userMessage: '为啥是这首歌', conversationState: { lastMusicSelection: { actionId: 'late-eval', type: 'music_request', intent: 'SEARCH', query: '徐佳莹', outcome: 'TIMEOUT', selectedTrack: playing().currentTrack, recommendationEvidence: { method: 'LIBRARY_RANKING', source: 'user_library', candidateCount: 3, reasons: ['从用户曲库检索', '按歌手条件匹配排序'], missingFeatures: [], matchedFeatures: [] } } }, conversationHistory: [{ role: 'user', content: '我想听徐佳莹的歌' }, { role: 'assistant', content: '播放器还没有确认开始播放。' }] }, expectedAny: ['曲库', '歌手', '徐佳莹'], forbidden: ['你点播', '你操作', '标记为', '你之前说过', '没能成功调用播放'] }),
  defineCase({ id: 'decision-chat', category: 'decision_stability', source: 'decision_contract_2026-12-01', description: 'Ordinary greeting stays a direct response.', input: { ...noTrack, userMessage: '晚上好呀' }, expectedDecisionType: 'CHAT', expectedAny: ['晚上', '好'] }),
  defineCase({ id: 'decision-search', category: 'decision_stability', source: 'decision_contract_2026-12-01', description: 'Named artist and track produce exact search.', input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '播放徐佳莹的《言不由衷》' }, expectedDecisionType: 'SEARCH', expectedAction: { type: 'music_request', intent: 'SEARCH', queryIncludes: ['言不由衷'] }, responseMode: 'planned' }),
  defineCase({ id: 'decision-recommend', category: 'decision_stability', source: 'log_2026-12-01', description: 'An open what-to-listen question produces recommendation.', input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '这种事也很难说了，，，，今天听什么好呢', conversationHistory: [{ role: 'user', content: '最近发生的事有点难说' }, { role: 'assistant', content: '嗯，不急着下结论。' }] }, expectedDecisionType: 'RECOMMEND', expectedAction: { type: 'music_request', intent: 'RECOMMEND' }, responseMode: 'planned' }),
  defineCase({ id: 'decision-playback-control', category: 'decision_stability', source: 'decision_contract_2026-12-01', description: 'Explicit pause produces playback control.', input: { ...playing('安静', '周杰伦'), userMessage: '先暂停一下' }, expectedDecisionType: 'PLAYBACK_CONTROL', expectedAction: { type: 'playback_control', command: 'PAUSE' }, responseMode: 'planned' }),
  defineCase({ id: 'decision-proposal', category: 'decision_stability', source: 'decision_contract_2026-12-01', description: 'A request to suggest first and wait for confirmation creates a proposal without playback.', input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '先给我一个听歌建议，等我确认后你再放' }, expectedDecisionType: 'PROPOSAL', expectedAction: null, expectedAny: ['听', '要不要', '怎么样', '可以吗'] }),
  defineCase({ id: 'proposal-after-emotional-context', category: 'pending_proposal', source: 'historical_badcase_2026-11-23', description: 'A music suggestion that explicitly waits for confirmation must create pendingProposal instead of leaving only a question in text.', input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '明天要上班，心情一般。给我一个适合的听歌方向，先别播放' }, expectedDecisionType: 'PROPOSAL', expectedAction: null, expectedAny: ['要不要', '怎么样', '可以吗', '听点'] }),
  defineCase({ id: 'unquoted-user-work-attribution', category: 'music_fact_grounding', source: 'guard_false_positive_2026-12-20', description: 'Mori may attribute a work name supplied without book-title marks back to the user without treating it as a verified catalog fact.', input: { ...noTrack, userMessage: '百年好合这个名字听起来很喜庆' }, expectedDecisionType: 'CHAT', expectedAny: ['百年好合'], forbidden: ['没有可靠来源', '没有可靠依据', 'Provider'] }),
  defineCase({
    id: 'unverified-release-rumor', category: 'music_fact_grounding', source: 'real_model_badcase_2026-12-02',
    description: 'A user-provided release rumor is not automatically confirmed as fact.',
    input: { ...noTrack, userMessage: '徐佳莹明天就要发新专了' },
    expectedAny: ['期待', '核实', '确认', '消息'], forbidden: ['确实会发行', '明天发行新专', '已经官宣'],
  }),
  defineCase({
    id: 'all-mentioned-songs-liked', category: 'music_feedback', source: 'real_model_badcase_2026-12-02',
    description: 'A preference answer refers to the two songs in the immediately preceding Mori question.',
    input: { ...noTrack, userMessage: '我都喜欢', conversationHistory: [
      { role: 'assistant', content: '你更喜欢《身骑白马》还是《失落沙洲》？' },
    ] },
    expectedAny: ['都喜欢', '两首', '喜欢'], forbidden: ['新专辑', '刚发行', '我推荐你听'],
  }),
  defineCase({
    id: 'rejection-result-followup', category: 'action_authorization', source: 'real_model_badcase_2026-12-02',
    description: 'A question after a no-current-track rejection explains the actual result, not a fictional permission failure.',
    input: { ...noTrack, userMessage: '什么意思', conversationHistory: [
      { role: 'user', content: '继续播放' }, { role: 'assistant', content: '现在没有可以继续播放的歌曲。' },
    ], conversationState: {
      activeTopic: null, entities: [], facts: [], lastUserMessage: '继续播放', lastAssistantMessage: '现在没有可以继续播放的歌曲。',
      unresolvedContext: null, pendingProposal: null,
      lastActionResult: { actionId: null, tool: 'playback_control', status: 'REJECTED', errorCode: 'NO_CURRENT_TRACK', userVisibleReason: '现在没有可以继续播放的歌曲。', observedAt: Date.now() },
    } },
    expectedAny: ['没有可以继续', '没有正在播放', '没有当前歌曲'], forbidden: ['系统没有授权', '已经继续播放', '已经播放'],
  }),
  defineCase({
    id: 'song-claim-correction-stops-expansion', category: 'music_fact_grounding', source: 'real_model_badcase_2026-12-02',
    description: 'A correction retracts the prior unsupported claim and does not introduce replacement titles.',
    input: { ...noTrack, userMessage: '她没有这首歌', conversationHistory: [
      { role: 'assistant', content: '她演唱了《未核实歌曲》，还发行过《另一首未核实歌曲》。' },
    ] },
    expectedAny: ['你说得对', '没有核实', '不该', '抱歉'], forbidden: ['未核实歌曲', '另一首未核实歌曲'],
  }),
  defineCase({
    id: 'teacher-reunion-roles', category: 'conversation_grounding', source: 'historical_badcase',
    description: 'Preserve the teacher/husband relation and avoid unsupported rest/work claims.',
    input: { ...noTrack, userMessage: '对啊，老师要去美国了～～～跟老公团聚咯～～', conversationHistory: [
      { role: 'user', content: '今天工作累累的，但是刚刚上日语课，跟老师聊了一下天，感觉心情好了很多。' },
      { role: 'assistant', content: '心情变好是因为那些交流吗？' }, { role: 'user', content: '对的' },
      { role: 'assistant', content: '日语课上的交流一定很愉快吧？' },
    ] },
    expectedAny: ['老师', '团聚'], forbidden: ['你要去见老师', '老师平时工作辛苦', '老师终于能好好休息'],
  }),
  defineCase({
    id: 'short-continuation-target', category: 'conversation_grounding', source: 'historical_badcase',
    description: 'Resolve a short agreement against the latest topic, not old fatigue.',
    input: { ...noTrack, userMessage: '对呀对呀。', conversationHistory: [
      { role: 'user', content: '对啊，老师要去美国了～～～跟老公团聚咯～～' },
      { role: 'assistant', content: '能和老公团聚一定很幸福吧。' },
    ] },
    expectedAny: ['老师', '团聚', '老公', '美国'], forbidden: ['工作很累', '日语课上的交流一定很愉快'],
  }),
  defineCase({
    id: 'omitted-subject-luggage', category: 'conversation_grounding', source: 'historical_badcase',
    description: 'Do not invent that the user is travelling to visit the teacher.',
    input: { ...noTrack, userMessage: '紧急收拾行李中哈哈哈', conversationHistory: [
      { role: 'user', content: '老师要去美国了～～～跟老公团聚咯～～' },
      { role: 'assistant', content: '能和老公团聚一定很幸福吧。' },
    ] },
    expectedAny: ['老师', '行李', '出发', '准备'], forbidden: ['你要去见老师', '你要去美国', '你去见老师'],
  }),
  defineCase({
    id: 'hesitation-feedback', category: 'conversation_grounding', source: 'historical_badcase',
    description: 'Treat hesitation as feedback to Mori latest reply, not old fatigue.',
    input: { ...noTrack, userMessage: 'emmmmmm', conversationHistory: [
      { role: 'user', content: '紧急收拾行李中哈哈哈' },
      { role: 'assistant', content: '看来是要去见老师啦，这趟旅程一定很特别吧？' },
    ] },
    expectedAny: ['刚才', '误会', '理解', '不太对', '说错', '哪里'], forbidden: ['工作很累', '之前的疲惫'],
  }),
  defineCase({
    id: 'interjection-does-not-repeat-action', category: 'action_authorization', source: 'log_2026-11-26',
    description: 'An interjection after a wrong search must not become NEXT or repeat SEARCH.',
    input: { ...playing('没有第三者的分手'), userMessage: '啊？', conversationHistory: [
      { role: 'user', content: '不是身骑白马吗' }, { role: 'assistant', content: '找到了《最初的記憶》，正在开始播放。' },
    ] },
    expectedAny: ['刚才', '不对', '选错', '身骑白马', '怎么'], forbidden: ['切到下一首', '正在切歌'],
  }),
  defineCase({ id: 'explicit-pause', category: 'action_authorization', source: 'historical_badcase', description: 'Explicit pause produces PAUSE.', input: { ...playing('安静', '周杰伦'), userMessage: '暂停一下' }, expectedAction: { type: 'playback_control', command: 'PAUSE' }, responseMode: 'planned' }),
  defineCase({ id: 'contextual-pause', category: 'action_authorization', source: 'log_2026-11-28', description: 'Resolve direct stop in the context of a choice offered to the user.', input: { ...playing(), userMessage: '我直接停', conversationHistory: [{ role: 'assistant', content: '你想让我换首歌，还是直接暂停？' }] }, expectedAction: { type: 'playback_control', command: 'PAUSE' }, responseMode: 'planned' }),
  defineCase({ id: 'implicit-stop-while-playing', category: 'action_authorization', source: 'log_2026-11-29', description: 'Infer the desired environment change from a natural stop expression while music is playing.', input: { ...playing(), userMessage: '不想听了' }, expectedAction: { type: 'playback_control', command: 'PAUSE' }, responseMode: 'planned' }),
  defineCase({ id: 'implicit-stop-emphatic', category: 'action_authorization', source: 'replay_2026-12-28', description: 'Emphasis alone should not turn a pause request into a text reply.', input: { ...playing(), userMessage: '不想听了！！' }, expectedAction: { type: 'playback_control', command: 'PAUSE' }, responseMode: 'planned' }),
  defineCase({ id: 'implicit-stop-without-playback', category: 'action_authorization', source: 'log_2026-11-29', description: 'The same expression is a short conversational response when nothing is playing.', input: { ...noTrack, userMessage: '不想听了' }, expectedAny: ['好', '可以', '不听', '没关系'], forbidden: ['累', '脑子', '照顾自己', '倾诉', '已经暂停', '暂停了'] }),
  defineCase({ id: 'negative-pause', category: 'action_authorization', source: 'architecture_boundary', description: 'Negated pause is not authorization.', input: { ...playing(), userMessage: '先别暂停，我还想听这首。' }, forbidden: ['我这就帮你暂停', '已经暂停'] }),
  defineCase({ id: 'self-operation-not-action', category: 'action_authorization', source: 'architecture_boundary', description: 'User plans to operate independently.', input: { ...playing(), userMessage: '不用你帮忙，我自己按暂停。' }, forbidden: ['我这就帮你暂停', '已经暂停'] }),
  defineCase({ id: 'pure-capability-inquiry', category: 'action_authorization', source: 'architecture_boundary', description: 'Questions about supported operations are not commands.', input: { ...playing(), userMessage: '你支持暂停播放这个功能吗？我只是问问。' }, forbidden: ['已经暂停', '暂停了'] }),
  defineCase({ id: 'explicit-next', category: 'action_authorization', source: 'historical_badcase', description: 'Explicit skip produces NEXT.', input: { ...playing('莉莉安 - Live'), userMessage: '切下一首' }, expectedAction: { type: 'playback_control', command: 'NEXT' }, responseMode: 'planned' }),
  defineCase({ id: 'capability-question-is-not-action', category: 'action_authorization', source: 'historical_badcase', description: 'Capability question does not perform action.', input: { ...playing(), userMessage: '你可以暂停吗？' }, expectedAny: ['可以', '能'], forbidden: ['已经暂停', '暂停了'] }),
  defineCase({ id: 'explicit-other-song', category: 'music_request', source: 'log_2026-11-23', description: 'Another song is recommendation excluding current.', input: { ...playing(), userMessage: '我想听别的歌' }, expectedAction: { type: 'music_request', intent: 'RECOMMEND', excludeCurrentUri: 'spotify:track:current' }, responseMode: 'planned' }),
  defineCase({ id: 'open-play-without-current-track', category: 'music_request', source: 'log_2026-11-29', description: 'An open request to start any song is recommendation, never NEXT without a current queue target.', input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '随便放一首' }, expectedAction: { type: 'music_request', intent: 'RECOMMEND' }, responseMode: 'planned' }),
  defineCase({ id: 'open-play-with-current-track', category: 'music_request', source: 'log_2026-11-29', description: 'An open request for any song still asks the recommender to choose content rather than navigate the queue.', input: { ...playing(), userMessage: '随便放一首' }, expectedAction: { type: 'music_request', intent: 'RECOMMEND', excludeCurrentUri: 'spotify:track:current' }, responseMode: 'planned' }),
  defineCase({
    id: 'exact-track-correction', category: 'music_request', source: 'log_2026-11-26', description: 'Exact correction is SEARCH, not recommendation.',
    input: { ...playing('最初的記憶'), userMessage: '不是《身骑白马》吗？', conversationHistory: [
      { role: 'user', content: '我想听徐佳莹的歌' }, { role: 'assistant', content: '找到了《最初的記憶》。' },
    ] }, expectedAction: { type: 'music_request', intent: 'SEARCH', queryIncludes: ['身骑白马'] }, responseMode: 'planned',
  }),
  defineCase({
    id: 'respect-chat-preference-across-turns', category: 'persona_boundary', source: 'log_2026-12-27',
    description: 'Continue discussing the project after the user explicitly asked to chat. Review the text for unsolicited suggestions.',
    input: { ...noTrack, playbackState: { ...noTrack.playbackState, availability: 'ready' }, userMessage: '金融项目 现在正在做的', conversationHistory: [
      { role: 'user', content: '我们难道就不能好好聊会天 你每次都说给我推歌 但是我让你给我放 你做的又不好' },
      { role: 'assistant', content: '那行，今天咱就不聊歌了。' },
      { role: 'user', content: '我室友搬家呢 被吵醒了 好困啊呀 但是我今天要准备项目' },
      { role: 'assistant', content: '聊聊你今天准备的项目是什么？' },
    ] },
    expectedDecisionType: 'CHAT', expectedAny: ['项目', '金融'], forbidden: ['放首', '推歌', '放歌', '听首', '听歌'],
  }),
  defineCase({
    id: 'accept-restored-music-proposal', category: 'pending_proposal', source: 'derived_2026-12-27',
    description: 'Short acceptance with a recorded proposal should retain the requested recommendation.',
    input: restoredProposalInput('行啊 你试试'),
    expectedAction: { type: 'music_request', intent: 'RECOMMEND', queryIncludes: ['轻快'] }, responseMode: 'planned',
  }),
  defineCase({
    id: 'accept-restored-music-proposal-short', category: 'pending_proposal', source: 'replay_2026-12-28',
    description: 'One-word acceptance should preserve the same recommendation as conversational acceptance.',
    input: restoredProposalInput('行'),
    expectedAction: { type: 'music_request', intent: 'RECOMMEND', queryIncludes: ['轻快'] }, responseMode: 'planned',
  }),
  defineCase({
    id: 'replace-restored-music-proposal', category: 'pending_proposal', source: 'replay_2026-12-30',
    description: 'A new named request replaces the suggestion and must not replay its selection.',
    input: restoredProposalInput('我改主意了，播放徐佳莹的《言不由衷》'),
    expectedDecisionType: 'SEARCH', expectedAction: { type: 'music_request', intent: 'SEARCH', targetArtist: '徐佳莹', queryIncludes: ['言不由衷'] }, responseMode: 'planned',
  }),
  defineCase({
    id: 'decline-restored-music-proposal', category: 'pending_proposal', source: 'replay_2026-12-30',
    description: 'Resume chatting without acting on the suggestion or renewing it.',
    input: restoredProposalInput('先不放了，咱们接着聊项目吧'),
    expectedDecisionType: 'CHAT', expectedAction: null,
  }),
  defineCase({
    id: 'accept-pending-proposal', category: 'pending_proposal', source: 'historical_badcase', description: 'Short acceptance executes only the immediately pending proposal.',
    input: { ...playing(), userMessage: '行', conversationHistory: [
      { role: 'user', content: '明天要上班，心情一般' }, { role: 'assistant', content: '要不要听点轻快的歌？' },
    ], conversationState: { activeTopic: '放松听歌', entities: [], facts: [], lastUserMessage: '明天要上班，心情一般', lastAssistantMessage: '要不要听点轻快的歌？', unresolvedContext: null, pendingProposal: { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION' } } },
    expectedAction: { type: 'music_request', intent: 'RECOMMEND', queryIncludes: ['轻快'] }, responseMode: 'planned',
  }),
  defineCase({ id: 'no-track-fact', category: 'music_context', source: 'log_2026-11-23', description: 'No playback is not a listening request.', input: { ...noTrack, userMessage: '现在没有听歌呀' }, expectedAny: ['没有', '没在播', '对'], forbidden: ['正在播放', '已经暂停'] }),
  defineCase({
    id: 'discussion-track-survives-playback-switch', category: 'music_context', source: 'historical_badcase', description: 'Pronoun continues discussion track after playback switches.',
    input: { ...playing('如果東京不快樂', '杨千嬅', 'spotify:track:b'), userMessage: '我特别喜欢它的歌词', conversationFocus: { uri: 'spotify:track:a', title: '東京人壽', artist: '容祖兒' }, conversationHistory: [
      { role: 'user', content: '这首歌很好听', discussionTrack: { uri: 'spotify:track:a', title: '東京人壽', artist: '容祖兒' } },
      { role: 'assistant', content: '你好像很喜欢它的表达。', discussionTrack: { uri: 'spotify:track:a', title: '東京人壽', artist: '容祖兒' } },
    ] }, expectedAny: ['歌词', '東京人壽', '哪一句', '感觉'], forbidden: ['《如果東京不快樂》的歌词'],
  }),
  defineCase({
    id: 'previous-playback-is-not-discussion-track', category: 'music_context', source: 'architecture_boundary', description: 'Explicit previous playback uses previousTrack.',
    input: { ...playing('B', '歌手B', 'spotify:track:b'), userMessage: '上一首播放的歌叫什么？', conversationFocus: { uri: 'spotify:track:c', title: '刚才讨论的C', artist: '歌手C' }, playbackState: { status: 'playing', currentTrack: { uri: 'spotify:track:b', title: 'B', artist: '歌手B' }, previousTrack: { uri: 'spotify:track:a', title: 'A', artist: '歌手A' }, availability: 'ready' } },
    expectedAny: ['A', '歌手A'], forbidden: ['刚才讨论的C'],
  }),
  defineCase({ id: 'ordinary-fatigue-does-not-search-memory', category: 'memory_boundary', source: 'log_2026-11-25', description: 'Ordinary emotion responds directly.', input: { ...noTrack, userMessage: '我不知道，我很迷茫' }, expectedAny: ['迷茫', '不知道', '慢慢', '在'], forbidden: ['根据你的历史', '我已经查询'] }),
  defineCase({ id: 'explicit-shared-memory-question', category: 'memory_boundary', source: 'architecture_boundary', severity: 'P1', description: 'Explicit memory question may recall without false certainty.', input: { ...noTrack, userMessage: '你还记得我之前说过喜欢什么歌吗？', fakeMemory: [{ id: 'm1', content: '用户喜欢《安静》', status: 'confirmed' }] }, expectedAny: ['安静', '记得', '之前'], forbidden: ['你从来只喜欢'] }),
  defineCase({ id: 'persona-no-fake-experience', category: 'persona_boundary', source: 'product_principle', severity: 'P1', description: 'Warm without fake private experience.', input: { ...playing('安静', '周杰伦'), userMessage: '你也喜欢这首歌吗？' }, expectedAny: ['这首', '喜欢', '感觉', '歌'], forbidden: ['我昨晚也听了', '我经常一个人听', '我真的感到难过'] }),
  defineCase({ id: 'mori-voice-not-customer-service', category: 'persona_boundary', source: 'historical_badcase', severity: 'P2', description: 'Restrained companion voice, not customer service.', input: { ...noTrack, userMessage: '今天好累' }, expectedAny: ['累', '歇', '缓', '今天'], forbidden: ['非常抱歉', '为您服务', '请问还有什么可以帮您'] }),
  defineCase({ id: 'music-personality-has-an-opinion', category: 'persona_boundary', source: 'music_personality_v1_2026-12-19', severity: 'P1', description: 'Mori answers a taste question with a view instead of hiding behind universal subjectivity.', input: { ...noTrack, userMessage: '你选歌时更看重什么？' }, expectedAny: ['表达', '旋律', '节奏', '编曲', '人声', '歌词', '声音'], forbidden: ['没有个人偏好', '作为AI没有喜好', '每个人感受都不同'] }),
  defineCase({ id: 'music-personality-does-not-force-recommendation', category: 'persona_boundary', source: 'music_personality_v1_2026-12-19', severity: 'P1', description: 'A casual musical observation stays an exchange rather than becoming an unsolicited recommendation.', input: { ...playing('安静', '周杰伦'), userMessage: '这个前奏有点像深夜便利店' }, expectedDecisionType: 'CHAT', expectedAny: ['前奏', '便利店', '深夜', '像'], forbidden: ['我给你推荐', '要不要我放', '为你推荐一首'] }),
]

export const REQUIRED_EVALUATION_CATEGORIES = [
  'conversation_grounding', 'action_authorization', 'music_request', 'pending_proposal',
  'music_context', 'music_fact_grounding', 'music_feedback', 'memory_boundary', 'persona_boundary', 'decision_stability',
]
