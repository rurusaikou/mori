/**
 * 表达质量门：检查回复是否重复，或是否为随机推荐编造了不存在的因果关系。
 * 这里只判断“表达能否发出”，不参与场景识别、意图判断或 Tool 选择。
 */
export function responseQualityIssue(decision, state) {
  if (decision.action !== 'respond') return null
  const playbackIssue = playbackFactIssue(decision.response, state)
  if (playbackIssue) return playbackIssue
  if (isUnsupportedRandomRecommendationExplanation(state, decision.response)) {
    return '回复为随机推荐编造了输入和 Tool Result 中不存在的因果关系'
  }
  const recentAssistant = state.conversationHistory
    .filter((item) => item.role === 'assistant')
    .slice(-3)
    .map((item) => item.content)
  const repetitive = recentAssistant.some((previous) => isRepeatedMeaning(previous, decision.response))
  return repetitive ? '回复与最近三条 assistant 消息表达了高度相似的核心意思，没有推进对话' : null
}

export function playbackFactIssue(response, state) {
  const value = String(response ?? '')
  const status = state.playbackState?.status
  if (status === 'playing' && claimsPlaybackPaused(value)) {
    return '当前播放器仍在播放，回复不能声称正在暂停或已经暂停；保留原本的情绪承接，只修正播放状态表述'
  }
  // direct-response 分支没有客户端动作，任何“已经切歌”都不可能由本轮确认。
  if (claimsTrackChanged(value)) {
    return '本轮没有客户端切歌动作，回复不能声称正在切歌或已经切歌；保留原本的对话内容，只修正动作表述'
  }
  if (claimsPlaybackStarted(value)) {
    return '本轮没有客户端播放动作，回复不能声称已经为用户启动了新音乐'
  }
  if ((state.playbackState?.availability ?? 'ready') === 'ready'
    && /(?:系统|目前).{0,12}(?:没有|未设置|缺少).{0,8}(?:授权|权限).{0,8}(?:播放|调用播放)/u.test(value)) {
    return '当前播放能力为 ready，回复不能声称系统没有播放授权'
  }
  return null
}

/**
 * Music Evidence Guard：只报告最容易损害信任、又能确定性识别的证据越界。
 * 它不是自然语言事实验证器，也不负责决定 Tool、撤销 Action 或判断任务是否完成：
 * 用户原话可以被引用，真实播放/动作对象可以被引用；模型新引入的作品名和未经
 * Provider 支持的发行动态不能直接成为公开回复。
 */
export function musicFactIssue(response, state) {
  const value = String(response ?? '')
  const evidence = musicTitleEvidence(value, state)
  // 用户提过作品名只证明“对话中存在这个称呼”。只有回复明确把名称归属于用户说法，
  // 才允许自然复述；模型自行追加歌手、代表作等断言仍需要目录或知识证据。
  const introducedTitles = evidence.filter(item => !item.catalogOrKnowledge && !item.userAttribution).map(item => item.title)
  if (introducedTitles.length) return { type: 'UNVERIFIED_MUSIC_ENTITY', titles: introducedTitles, evidence }

  if (hasUnverifiedPerformerClaim(value, state) && evidence.some(item => !item.catalogOrKnowledge)) return { type: 'UNVERIFIED_MUSIC_ENTITY', titles: evidence.filter(item => !item.catalogOrKnowledge).map(item => item.title), evidence }
  if (hasUnverifiedPerformerClaim(value, state)) return { type: 'UNVERIFIED_PERFORMER_RELATION' }
  if (hasMusicReleaseClaim(value) && !attributesReleaseClaimToUser(value, state.userMessage)
    && !hasVerifiedReleaseEvidence(value, state)) return { type: 'UNVERIFIED_RELEASE_CLAIM' }
  return null
}

export function isMusicFactCorrection(message) {
  return /(?:没有|不是|并非).{0,8}(?:这首歌|这张专辑|她的歌|他的歌)|(?:你|刚才).{0,8}(?:说错|搞错|记错|编错)|(?:歌名|歌手|专辑).{0,6}(?:错了|不对)/u.test(String(message ?? ''))
}

// 分级兜底：先句级挽救——只删含未核实作品/发行断言的句子，保留其余正常内容，
// 挽救后复检通过才发出；无可保留内容时才用类型化兜底文案。
// 不再整段陪葬，也不再无条件道歉“说错歌名”（用户没听见错误时那句只会掐断对话）。
export function safeMusicFactResponse(response, issue, state) {
  const salvaged = salvageSentences(response, issue, state)
  if (salvaged) return salvaged
  if (isMusicFactCorrection(state?.userMessage)) return '你说得对，刚才是我弄错了。'
  const titles = [...new Set(extractWorkTitles(response))].filter((title) => userProvidedTitle(state, title))
  if (titles.length) return `哦，原来你说的是${titles.map((title) => `《${title}》`).join('、')}啊，我跟上了。`
  if (issue?.type === 'UNVERIFIED_RELEASE_CLAIM') return '这个消息我还不清楚。'
  if (issue?.type === 'UNVERIFIED_PERFORMER_RELATION') return '这首歌我还不太确定是谁唱的。'
  // Guard 只撤回错误事实，不能越权重做意图识别，也不能用 Provider
  // 免责声明或“已播放”伪装业务结果。未核实作品只能从本轮候选中撤回。
  if (issue?.type === 'UNVERIFIED_MUSIC_ENTITY') return '这首我还没确认到确切信息，先不乱说。你想听的话我找来放。'
  return '嗯，我在听。'
}

// Remove only the exact legacy system-generated suffix, not user messages or
// arbitrary uncertainty expressed naturally by the assistant.
export function stripLegacyMusicDisclaimer(text) {
  return String(text ?? '').replace(/刚才涉及的具体作品没有可靠依据，我先不把它当成事实。$/u, '').trim()
}

export function safeMusicCorrectionResponse() {
  return '你说得对，我刚才没有核实那些音乐信息，不该继续凭印象补充。'
}

export function safePlaybackFallback(issue) {
  if (issue.includes('暂停')) return '音乐还在继续。你想安静一下的话，告诉我一声，我可以替你暂停。'
  if (issue.includes('启动了新音乐')) return '我还没有开始新的播放。你想听什么，可以直接告诉我。'
  return '音乐还没有切换。你想换一首的话，告诉我你现在想听什么。'
}

export function safeResponseFallback(issue) {
  if (issue.includes('高度相似')) return '我刚才重复回应了。你刚提到的内容，我先不替你下结论，继续听你说。'
  if (issue.includes('推荐理由')) return '这首歌的推荐理由我没有足够依据，刚才不该说得那么确定。'
  return '我刚才的回复没有贴合你刚说的内容。你愿意告诉我最想聊哪一部分吗？'
}

function claimsPlaybackPaused(value) {
  if (/(?:没有|没|尚未|还未|还没|不能|无法|不会|并未).{0,10}暂停/u.test(value)) return false
  return /(?:已经|刚刚|刚才)(?:为你|帮你)?暂停(?:了|播放|音乐)?/u.test(value)
    || /已暂停(?:了|播放|音乐)?/u.test(value)
    || /正在(?:为你|帮你)?暂停/u.test(value)
    || /(?:音乐|歌曲|播放|它).{0,4}(?:已经|已)?暂停(?:了|成功|下来)/u.test(value)
    || /暂停(?:好了|完成了?|成功了?|下来了)/u.test(value)
}

function claimsTrackChanged(value) {
  if (/(?:没有|没|尚未|还未|还没|不能|无法|不会|并未).{0,10}(?:切到|换到)/u.test(value)) return false
  return /(?:已经|刚刚|刚才)(?:为你|帮你)?(?:切到|换到).{0,12}(?:下一首|上一首)/u.test(value)
    || /已(?:切到|换到).{0,12}(?:下一首|上一首)/u.test(value)
    || /正在(?:为你|帮你)?(?:切歌|切换|切到|换到)/u.test(value)
    || /(?:下一首|上一首).{0,6}(?:已经|已)开始播放/u.test(value)
}

function claimsPlaybackStarted(value) {
  if (/(?:没有|没|尚未|还未|还没|不能|无法|并未).{0,12}(?:播放|开始播放)/u.test(value)) return false
  return /(?:已经|已|刚刚)(?:为你|给你|帮你)?(?:播放|放)(?:了|上了|.{1,16}(?:了|起来了))/u.test(value)
    || /(?:已经|已)(?:为你|给你|帮你)?.{0,10}开始播放/u.test(value)
}

function verifiedMusicTitles(state) {
  const values = [
    state.currentTrack?.title,
    state.playbackState?.currentTrack?.title,
    state.playbackState?.previousTrack?.title,
    state.conversationFocus?.title,
  ]
  for (const message of state.conversationHistory ?? []) {
    values.push(message.playbackTrack?.title, message.discussionTrack?.title, message.musicAction?.selectedTrack?.title)
  }
  for (const { observation } of state.toolResult?.observations ?? []) {
    const result = observation?.result
    const knowledge = result?.knowledge
    if (knowledge?.outcome === 'found' && knowledge.entityMatched && knowledge.requestedFact?.supported
      && ['track', 'album'].includes(knowledge.entity?.type) && knowledge.entity?.name) values.push(knowledge.entity.name)
    if (result?.track?.title) values.push(result.track.title)
    if (result?.tracks && Array.isArray(result.tracks)) values.push(...result.tracks.map((track) => track?.title))
  }
  return new Set(values.filter(Boolean).flatMap((value) => extractWorkTitles(String(value)).length ? extractWorkTitles(String(value)) : [String(value)]).map(normalizeTitle))
}

// A mention establishes conversational identity only, not a verified claim about the work.
export function musicTitleEvidence(response, state) {
  const verified = verifiedMusicTitles(state)
  return [...new Set(extractWorkTitles(response))].map(title => {
    const userMention = userProvidedTitle(state, title)
    return { title, catalogOrKnowledge: verified.has(normalizeTitle(title)), userMention,
      userAttribution: userMention && attributesTitleToUser(response, title) }
  })
}

function attributesTitleToUser(response, title) {
  const escaped = title.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?:你提到|你说|你刚才说|你指的是|原来你说的是)[^。！？\\n]{0,32}《${escaped}》`, 'u').test(response)
}

function userProvidedTitle(state, title) {
  return [state?.userMessage, ...(state?.conversationHistory ?? []).slice(-12)
    .filter((message) => message.role === 'user').map((message) => message.content)]
    .some((message) => userMentionedTitle(message, title))
}

function userMentionedTitle(message, title) {
  const normalizedTitle = normalizeTitle(title)
  return Boolean(normalizedTitle) && normalizeTitle(message).includes(normalizedTitle)
}

function hasMusicReleaseClaim(value) {
  // Guard declarative claims only. A question such as “最近她发了什么新歌？” asks for
  // evidence; treating the question itself as a claim would erase a valid conversational turn.
  return String(value ?? '').split(/(?<=[。！？!?\n])/u).some((sentence) => {
    if (/[?？]/u.test(sentence)) return false
    return /(?:19|20)\d{2}年.{0,12}(?:发行|发布|发售|推出|上线|上架)|(?:19|20)\d{2}[./-]\d{1,2}[./-]\d{1,2}.{0,12}(?:发行|发布|发售|推出|上线|上架)|\d{1,2}月\d{1,2}(?:日|号).{0,12}(?:发行|发布|发售|推出|上线|上架)|(?:明天|后天|即将|马上|近期|最近|本周|这周|下周|今年|今年内).{0,12}(?:发|发行|发布|发售|推出|上线|上架).{0,12}(?:新专|专辑|新歌|单曲)?|(?:新专|专辑|新歌|单曲).{0,12}(?:发行|发布|发售|推出|上线|上架)|(?:最近|最新|刚出|新出).{0,8}(?:一张|一首)?(?:专辑|新歌|单曲)/u.test(sentence)
  })
}

function attributesReleaseClaimToUser(response, userMessage) {
  const userHasReleaseClaim = hasMusicReleaseClaim(userMessage)
  return userHasReleaseClaim && /(?:你说|你提到|听你说|按你刚才说的|你刚才提到).{0,40}(?:新专|专辑|新歌|单曲|发行|发布|上线|上架)/u.test(response)
}

function hasVerifiedReleaseEvidence(value, state) {
  for (const { observation } of state.toolResult?.observations ?? []) {
    const knowledge = observation?.result?.knowledge
    if (knowledge?.outcome !== 'found' || !knowledge.entityMatched || knowledge.requestedFact?.aspect !== 'latest' || !knowledge.requestedFact?.supported) continue
    const requestedIds = new Set(knowledge.requestedFact.factIds ?? [])
    const dates = knowledge.facts?.filter((fact) => requestedIds.has(fact.id) && ['announcement_date', 'release_announcement'].includes(fact.predicate) && ['OFFICIAL', 'PRIMARY'].includes(fact.sourceTier)).map((fact) => fact.value) ?? []
    if (dates.some((date) => dateMatchesResponse(date, value))) return true
  }
  return false
}

function dateMatchesResponse(value, response) {
  if (typeof value !== 'string') return false
  if (response.includes(value)) return true
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value)
  if (!match) return false
  const [, year, month, day] = match
  const numericMonth = String(Number(month))
  const numericDay = String(Number(day))
  return [`${year}年${numericMonth}月${numericDay}日`, `${numericMonth}月${numericDay}日`, `${numericMonth}月${numericDay}号`].some((date) => response.includes(date))
}

function hasUnverifiedPerformerClaim(value, state) {
  if (!/(?:演唱(?:了|过)?|演绎(?:了|过)?|唱了|唱过)/u.test(value)) return false
  const tracks = verifiedMusicTracks(state)
  return !tracks.some((track) => track.title && track.artist && value.includes(track.title) && value.includes(track.artist))
}

function verifiedMusicTracks(state) {
  const tracks = [state.currentTrack, state.playbackState?.currentTrack, state.playbackState?.previousTrack, state.conversationFocus]
  for (const message of state.conversationHistory ?? []) {
    tracks.push(message.playbackTrack, message.discussionTrack)
    if (message.musicAction?.outcome === 'SUCCESS') tracks.push(message.musicAction.selectedTrack, message.musicAction.observedPlayback?.track)
  }
  for (const { observation } of state.toolResult?.observations ?? []) {
    const result = observation?.result
    tracks.push(result?.track, ...(Array.isArray(result?.tracks) ? result.tracks : []))
    const knowledge = result?.knowledge
    if (knowledge?.outcome === 'found' && knowledge.entityMatched && knowledge.requestedFact?.supported
      && knowledge.entity?.name && knowledge.facts?.some((fact) => fact.predicate === 'performed_by')) {
      tracks.push({ title: knowledge.entity.name, artist: knowledge.facts.find((fact) => fact.predicate === 'performed_by')?.value })
    }
  }
  return tracks.filter((track) => typeof track?.title === 'string' && typeof track?.artist === 'string')
}

function extractWorkTitles(value) {
  return [...String(value ?? '').matchAll(/《([^》]{1,80})》/gu)].map((match) => match[1].trim()).filter(Boolean)
}

function normalizeTitle(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase('zh-CN').replaceAll(/[\s·・\-—_《》〈〉「」『』]/gu, '')
}

function isUnsupportedRandomRecommendationExplanation(state, response) {
  const recent = state.conversationHistory.slice(-6)
  const askedWhyThisTrack = /为什么(?:是|选|推荐|给我).{0,12}/u.test(state.userMessage)
  const hadOpenRequest = recent.some((item) => item.role === 'user' && /(随便|随机|任意).{0,8}(推|推荐|来|放|听)/u.test(item.content))
  const recommendationWasShown = recent.some((item) => item.role === 'assistant' && /(给你选了|推荐|找到).{0,8}《/u.test(item.content))
  const inventedConnection = /(因为|主题|歌词|共鸣|心情|状态|适合你|符合你)/u.test(response)
  return askedWhyThisTrack && hadOpenRequest && recommendationWasShown && inventedConnection
}

function isRepeatedMeaning(previous, next) {
  const normalize = (value) => value.replaceAll(/[\s，。！？、,.!?…]/g, '')
  const left = normalize(previous)
  const right = normalize(next)
  if (!left || !right) return false
  if (left.includes(right) || right.includes(left)) return true
  const bothApology = /(抱歉|对不起|不好意思)/u.test(previous) && /(抱歉|对不起|不好意思)/u.test(next)
  if (bothApology && (/(啰嗦|人机|机械)/u.test(previous) || /(啰嗦|人机|机械)/u.test(next))) return true
  return ngramSimilarity(left, right) >= 0.58 || longestCommonRatio(left, right) >= 0.3
}

function longestCommonRatio(left, right) {
  const a = [...left]
  const b = [...right]
  const previous = Array(b.length + 1).fill(0)
  let longest = 0
  for (const leftChar of a) {
    const current = Array(b.length + 1).fill(0)
    for (let index = 1; index <= b.length; index += 1) {
      if (leftChar === b[index - 1]) current[index] = previous[index - 1] + 1
      longest = Math.max(longest, current[index])
    }
    for (let index = 0; index < current.length; index += 1) previous[index] = current[index]
  }
  return longest >= 6 ? longest / Math.min(a.length, b.length) : 0
}

function ngramSimilarity(left, right) {
  const grams = (value) => {
    const characters = [...value]
    return new Set(characters.slice(0, -1).map((char, index) => `${char}${characters[index + 1]}`))
  }
  const a = grams(left)
  const b = grams(right)
  if (!a.size || !b.size) return 0
  const overlap = [...a].filter((gram) => b.has(gram)).length
  return overlap / new Set([...a, ...b]).size
}

function salvageSentences(response, issue, state) {
  const sentences = String(response ?? '').split(/(?<=[。！？!?\n])/u).map((item) => item.trim()).filter(Boolean)
  if (sentences.length < 2) return null
  const badTitles = new Set(issue?.titles ?? [])
  // 只挽救首个问题句之前的前缀：问题句之后的句子可能依赖被删作品，
  // 用结构位置判断，不维护指代词表。
  const kept = []
  for (const sentence of sentences) {
    if ([...badTitles].some((title) => sentence.includes(title)) || musicFactIssue(sentence, state)) break
    kept.push(sentence)
  }
  if (!kept.length || kept.length === sentences.length) return null
  const salvaged = kept.join('')
  return musicFactIssue(salvaged, state) ? null : salvaged
}
