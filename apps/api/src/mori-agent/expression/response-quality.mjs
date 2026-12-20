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
  const allowedTitles = verifiedMusicTitles(state)
  const introducedTitles = extractWorkTitles(value).filter((title, index, titles) => {
    if (allowedTitles.has(normalizeTitle(title))) return false
    // 用户提供作品名时不要求原文也使用书名号。书名号只是模型的排版方式，不是
    // 事实来源；但回复仍必须明确归属于用户说法，避免把偶然同名或模型猜测放进白名单。
    if (userMentionedTitle(state.userMessage, title) && attributesTitleToUser(value, title)) return false
    return true
  })
  if (introducedTitles.length) {
    return { type: 'UNVERIFIED_MUSIC_ENTITY', titles: introducedTitles }
  }
  if (hasUnverifiedPerformerClaim(value, state)) return { type: 'UNVERIFIED_PERFORMER_RELATION' }
  if (hasMusicReleaseClaim(value) && !attributesReleaseClaimToUser(value, state.userMessage)
    && !hasVerifiedReleaseEvidence(value, state)) return { type: 'UNVERIFIED_RELEASE_CLAIM' }
  return null
}

export function isMusicFactCorrection(message) {
  return /(?:没有|不是|并非).{0,8}(?:这首歌|这张专辑|她的歌|他的歌)|(?:你|刚才).{0,8}(?:说错|搞错|记错|编错)|(?:歌名|歌手|专辑).{0,6}(?:错了|不对)/u.test(String(message ?? ''))
}

export function safeMusicFactResponse(response, issue, state, providerAvailability = null) {
  // Evidence Guard 只移除缺少证据的 Claim，不能接管用户原任务。保留其余安全句子，
  // 再追加范围化说明；这样普通承接、复合问题和动作意图不会因一个音乐事实被整段抹掉。
  const preserved = preserveSupportedResponse(response, issue)
  let constraint
  if (issue?.type === 'UNVERIFIED_RELEASE_CLAIM') constraint = '这个发行消息我现在还没有可靠资料确认，先不替你说成已经确定。'
  // Knowledge Provider 的可用性只影响知识问题。普通聊天和听歌请求不能因为知识源
  // 关闭而退化成系统错误提示。
  else if (isKnowledgeQuestion(state?.userMessage) && providerAvailability && !providerAvailability.available) constraint = '这部分音乐资料我现在还没有可靠来源可以核实，所以先不凭印象补充。'
  else if (issue?.type === 'UNVERIFIED_MUSIC_ENTITY' && isListeningRequest(state?.userMessage)) constraint = '具体歌名还没有可靠依据，但你的听歌请求仍然有效。'
  else if (issue?.type === 'UNVERIFIED_MUSIC_ENTITY') constraint = '刚才涉及的具体作品没有可靠依据，我先不把它当成事实。'
  else constraint = '这条音乐信息目前没有可靠依据，我先不说得太确定。'
  if (preserved) return `${preserved}${/[。！？!?]$/u.test(preserved) ? '' : '。'}${constraint}`
  if (issue?.type === 'UNVERIFIED_MUSIC_ENTITY' && isShortEmotionalExpression(state?.userMessage)) return `好，我陪你慢慢缓一会儿。${constraint}`
  return constraint
}

function preserveSupportedResponse(response, issue) {
  const unsafeTitles = new Set((issue?.titles ?? []).map(normalizeTitle))
  const sentences = String(response ?? '').split(/(?<=[。！？!?\n])/u).map((value) => value.trim()).filter(Boolean)
  let unsafeEntityIntroduced = false
  const preserved = []
  for (const sentence of sentences) {
    if ([...extractWorkTitles(sentence)].some((title) => unsafeTitles.has(normalizeTitle(title)))) {
      unsafeEntityIntroduced = true
      continue
    }
    // 一个未验证实体被移除后，紧随其后的“这首歌/它……”仍依赖同一实体，不能把
    // 乐器、情绪或歌词描述单独留下；与该实体无关的前置对话承接继续保留。
    if (unsafeEntityIntroduced && /(?:这首歌|这首|它|该作品|这张专辑|这位歌手|其歌词|其旋律)/u.test(sentence)) continue
    if (issue?.type === 'UNVERIFIED_RELEASE_CLAIM' && hasMusicReleaseClaim(sentence)) continue
    if (issue?.type === 'UNVERIFIED_PERFORMER_RELATION' && /(?:演唱(?:了|过)?|演绎(?:了|过)?|唱了|唱过)/u.test(sentence)) continue
    preserved.push(sentence)
  }
  return preserved.join('')
}

function isKnowledgeQuestion(value) {
  return /(?:谁唱|哪张专辑|什么时候|何时|发行|创作|为什么写|歌词|讲了什么|背景|资料|新专|新歌|作品有哪些)/u.test(String(value ?? ''))
}

function isListeningRequest(value) {
  return /(?:想听|放一首|播一首|来一首|换一首|其他歌|别的歌|继续听|选一首|推荐一首)/u.test(String(value ?? ''))
}

function isShortEmotionalExpression(value) {
  const text = String(value ?? '').trim()
  return text.length <= 20 && /(?:治愈|难过|孤独|累|迷茫|烦|开心|放松|安静)/u.test(text)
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

function attributesTitleToUser(response, title) {
  const escaped = title.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const attribution = new RegExp(`(?:你提到|你说|你听说|你刚才提到|你提及|你认为)[^。！？\\n]{0,32}《${escaped}》`, 'u')
  return attribution.test(response)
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
    return /(?:19|20)\d{2}年.{0,12}(?:发行|发布|发售|推出|上线|上架)|(?:19|20)\d{2}[./-]\d{1,2}[./-]\d{1,2}.{0,12}(?:发行|发布|发售|推出|上线|上架)|\d{1,2}月\d{1,2}(?:日|号).{0,12}(?:发行|发布|发售|推出|上线|上架)|(?:明天|后天|即将|马上|近期|最近|本周|这周|下周|今年|今年内).{0,12}(?:发|发行|发布|发售|推出|上线|上架).{0,12}(?:新专|专辑|新歌|单曲)?|(?:新专|专辑|新歌|单曲).{0,12}(?:发行|发布|发售|推出|上线|上架)/u.test(sentence)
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
