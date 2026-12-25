/**
 * Ackem 风格的 Post-turn Memory Processing：检索旧事实 → 双提取 → 校验 → 存储 → 画像更新。
 * 原始对话先落库；本流程属于可重试派生任务，失败不得影响用户已经收到的回复。
 */
export function createPostTurnMemoryProcessor({ extractor, repository, userId, logInfo = () => {}, logError = () => {} }) {
  return {
    async process({ input, userMessage, assistantMessage, agentRunId = null, feedback = null }) {
      if (!repository?.available || !userId || (!extractor && !feedback) || !userMessage?.id || !assistantMessage?.id) return { processed: false, reason: 'unavailable' }
      const track = normalizedTrack(input.currentTrack)
      try {
        if (feedback) {
          if (feedback.scope !== 'LONG_TERM') return { processed: false, reason: 'session_feedback' }
          const category = feedback.stance === 'LIKE' ? 'preference' : 'dislike'
          const existing = await repository.listActiveMusicFacts({ userId, trackUri: feedback.track.uri, limit: 50 })
          const opposite = existing.find(item => item.status === 'confirmed' && item.track?.uri === feedback.track.uri && item.tags?.includes('dimension:track') && item.tags?.includes(category === 'preference' ? 'dislike' : 'preference'))
          await repository.upsertMusicFact({ userId, category, dimension: 'track', attribute: feedback.track.uri, content: feedback.evidence, evidence: feedback.evidence, sourceMessageId: userMessage.id, track: feedback.track, confirmed: false, confidence: 1, supersedesId: opposite?.id ?? null, createdAt: userMessage.createdAt })
          const profile = await repository.refreshTasteProfile({ userId, updatedAt: assistantMessage.createdAt })
          logInfo('memory', 'explicit_feedback_persisted', { userId, exchangeId: userMessage.exchangeId, agentRunId, trackUri: feedback.track.uri })
          return { processed: true, factCount: 1, momentCount: 0, tasteDimensionCount: profile.length }
        }
        const existingFacts = typeof repository.listActiveMusicFacts === 'function'
          ? (await repository.listActiveMusicFacts({ userId, trackUri: track?.uri ?? null, limit: 20 }))
            .map(({ id, content, status, confidence, tags, track: factTrack }) => ({ id, content, status, confidence, tags, track: factTrack ?? null }))
          : typeof repository.retrieveRelevant === 'function'
            ? (await repository.retrieveRelevant({ userId, query: input.userMessage, trackUri: track?.uri ?? null, limit: 5, includeCandidates: true }))
            .filter((item) => item.kind === 'preference' && item.source !== 'derived_profile')
            .map(({ id, content, status, confidence, tags, track: factTrack }) => ({ id, content, status, confidence, tags, track: factTrack ?? null }))
            : []
        const extracted = await extractor({
          userMessage: input.userMessage,
          assistantResponse: assistantMessage.content,
          conversationContext: (input.conversationHistory ?? []).slice(-4).map(({ role, content }) => ({ role, content })),
          currentTrack: track,
          existingFacts,
        })
        if (!extracted?.success) {
          logError('memory', 'post_turn_extraction_failed', new Error(extracted?.error ?? 'Memory extraction failed'), { userId, exchangeId: userMessage.exchangeId, agentRunId })
          return { processed: false, reason: 'extraction_failed' }
        }
        const facts = []
        for (const fact of extracted.data.facts) {
          // 冲突消解：同维度同属性的相反偏好，旧事实 supersede 而非并存，
          // 避免召回时新旧矛盾一起进 Context（与 Muse 记忆的 correction 语义一致）。
          const opposite = existingFacts.find((item) => item.status === 'confirmed' && (item.track?.uri ?? null) === (track?.uri ?? null)
            && fact.attribute && item.tags?.includes(`dimension:${fact.dimension}`) && item.tags?.includes(`attribute:${fact.attribute}`)
            && item.content !== fact.content
            && ((fact.category === 'preference' && item.tags?.includes('dislike'))
              || (fact.category === 'dislike' && item.tags?.includes('preference'))))
          facts.push(await repository.upsertMusicFact({
          userId, ...fact, supersedesId: fact.supersedesId ?? opposite?.id ?? null, sourceMessageId: userMessage.id, track,
          confirmed: false, // 抽取事实一律 candidate，确认只在设置页发生，不按模型自报置信度自动确认
          createdAt: userMessage.createdAt,
        })) }
        const moments = []
        for (const moment of extracted.data.moments) moments.push(await repository.createMusicMoment({
          // 每条用户消息最多一个自动 Moment，巩固和重试共用同一主键。
          id: userMessage.id, userId, summary: moment.summary, userReflection: moment.userReflection,
          sourceMessageIds: [userMessage.id, assistantMessage.id], track,
          // 自动 Episode 只作为候选；用户主动保存的 Moment 才能直接 confirmed。
          confirmed: false, occurredAt: userMessage.createdAt,
        }))
        const tasteProfile = facts.length && typeof repository.refreshTasteProfile === 'function'
          ? await repository.refreshTasteProfile({ userId, updatedAt: assistantMessage.createdAt }) : []
        const result = { processed: true, factCount: facts.length, momentCount: moments.length, tasteDimensionCount: tasteProfile.length }
        logInfo('memory', 'post_turn_processing_completed', { userId, exchangeId: userMessage.exchangeId, agentRunId, ...result })
        return result
      } catch (error) {
        logError('memory', 'post_turn_processing_failed', error, { userId, exchangeId: userMessage.exchangeId, agentRunId })
        return { processed: false, reason: 'processing_failed' }
      }
    },
  }
}

function normalizedTrack(track) {
  if (!track?.title || !track?.artist) return null
  return { uri: track.uri ?? `local:${track.artist}:${track.title}`, title: track.title, artist: track.artist }
}
