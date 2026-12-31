/**
 * Ackem 风格的 Post-turn Memory Processing：检索旧事实 → 双提取 → 校验 → 存储 → 画像更新。
 * 原始对话先落库；本流程属于可重试派生任务，失败不得影响用户已经收到的回复。
 */
import { evaluateIngestionGate } from './ingestion-gate.mjs'
import { memoryScene } from '../retrieval/scene-signal.mjs'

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
          const opposite = existing.find(item => memoryScene(item) === null && item.status === 'confirmed'
            && item.track?.uri === feedback.track.uri && item.tags?.includes('dimension:track')
            && item.tags?.includes(category === 'preference' ? 'dislike' : 'preference'))
          const stored = await repository.upsertMusicFact({ userId, category, dimension: 'track', attribute: feedback.track.uri, content: feedback.evidence, evidence: feedback.evidence, sourceMessageId: userMessage.id, exchangeId: userMessage.exchangeId ?? null, track: feedback.track, confirmed: false, bypassTombstone: true, confidence: 1, supersedesId: opposite?.id ?? null, createdAt: userMessage.createdAt })
          const profile = await repository.refreshTasteProfile({ userId, updatedAt: assistantMessage.createdAt })
          // 显式反馈是确定性直写，Gate 不拦；日志如实记 bypass 而非伪装成抽取放行。
          const candidateRecords = [candidateRecord(stored, category, [userMessage.id])]
          logInfo('memory', 'explicit_feedback_persisted', { userId, exchangeId: userMessage.exchangeId, agentRunId, trackUri: feedback.track.uri, gateDecision: 'PASS', gateReason: 'explicit_feedback_bypass', candidateRecords })
          return { processed: true, factCount: 1, momentCount: 0, tasteDimensionCount: profile.length, gateDecision: 'PASS', gateReason: 'explicit_feedback_bypass', candidateRecords }
        }
        // M2 Gate 在 feedback 确定性分支之后、existingFacts 查询之前：
        // 纯指令/纯疑问/纯临时约束不进抽取，也不白查旧事实。
        const gate = evaluateIngestionGate(input.userMessage)
        if (gate.decision === 'SKIP') {
          logInfo('memory', 'ingestion_gate_skipped', { userId, exchangeId: userMessage.exchangeId, agentRunId, messageId: userMessage.id, gateDecision: gate.decision, gateReason: gate.reason, candidateRecords: [] })
          return { processed: false, reason: 'ingestion_gate_skip', gateDecision: gate.decision, gateReason: gate.reason, candidateRecords: [] }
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
          logError('memory', 'post_turn_extraction_failed', new Error(extracted?.error ?? 'Memory extraction failed'), { userId, exchangeId: userMessage.exchangeId, agentRunId, gateDecision: gate.decision, gateReason: gate.reason, candidateRecords: [] })
          return { processed: false, reason: 'extraction_failed' }
        }
        // M4 Validation 逐条裁决进日志：拒绝分原因记录，不静默丢弃。
        const validationDecisions = extracted.data.validationDecisions ?? []
        for (const decision of validationDecisions) {
          if (decision.validationDecision === 'REJECT') logInfo('memory', 'candidate_validation_rejected', { userId, exchangeId: userMessage.exchangeId, agentRunId, messageId: userMessage.id, channel: 'post_turn', ...decision })
        }
        const facts = []
        for (const fact of extracted.data.facts) {
          // 歌手偏好不应受发言时碰巧播放的歌曲限制。候选只记录关联，确认后才替换旧事实。
          const factTrack = fact.dimension === 'track' ? track : null
          // 确认时会真的把 supersedesId 指向的旧记录退役。抽取建议和自动查找
          // 都只能指向同一作用域，避免“睡前不想听”撤销通勤或全局偏好。
          const sameScope = existingFacts.filter(item => memoryScene(item) === memoryScene(fact))
          const suggested = sameScope.find(item => item.id === fact.supersedesId)
          const opposite = sameScope.find((item) => item.status === 'confirmed' && (!factTrack || item.track?.uri === factTrack.uri)
            && fact.attribute && item.tags?.includes(`dimension:${fact.dimension}`) && item.tags?.includes(`attribute:${fact.attribute}`)
            && item.content !== fact.content
            && ((fact.category === 'preference' && item.tags?.includes('dislike'))
              || (fact.category === 'dislike' && item.tags?.includes('preference'))))
          facts.push(await repository.upsertMusicFact({
            userId, ...fact, supersedesId: suggested?.id ?? opposite?.id ?? null, sourceMessageId: userMessage.id,
            exchangeId: userMessage.exchangeId ?? null,
            track: factTrack, confirmed: false, createdAt: userMessage.createdAt,
          }))
        }
        const moments = []
        for (const moment of extracted.data.moments) moments.push(await repository.createMusicMoment({
          // 每条用户消息最多一个自动 Moment，巩固和重试共用同一主键。
          id: userMessage.id, userId, summary: moment.summary, userReflection: moment.userReflection,
          sourceMessageIds: [userMessage.id, assistantMessage.id], track,
          // 自动 Episode 只作为候选；用户主动保存的 Moment 才能直接 confirmed。
          confirmed: false, occurredAt: userMessage.createdAt,
        }))
        const tasteProfile = facts.some((stored, index) => !stored?.tombstoned && extracted.data.facts[index]?.category !== 'profile_fact') && typeof repository.refreshTasteProfile === 'function'
          ? await repository.refreshTasteProfile({ userId, updatedAt: assistantMessage.createdAt }) : []
        const candidateRecords = [
          ...facts.map((stored, index) => candidateRecord(stored, extracted.data.facts[index]?.category ?? null, [userMessage.id])),
          ...moments.map((stored) => candidateRecord(stored, 'moment', [userMessage.id, assistantMessage.id])),
          // Association 与 Moment 同批 candidate，单独留痕可观测。
          ...moments.filter((stored) => stored?.associationId)
            .map((stored) => candidateRecord({ id: stored.associationId, status: stored.status }, 'association', [userMessage.id])),
        ]
        const result = { processed: true, factCount: facts.filter((stored) => !stored?.tombstoned).length, momentCount: moments.filter((stored) => !stored?.tombstoned).length, tasteDimensionCount: tasteProfile.length, gateDecision: gate.decision, gateReason: gate.reason, validationDecisions, candidateRecords }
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

// 候选观测记录：deduplicated 只有仓库明确回报才写布尔值，未回报时写 null，避免把未知说成未去重。
function candidateRecord(stored, category, evidenceMessageIds) {
  return {
    id: stored?.id ?? null,
    category: stored?.category ?? category,
    status: stored?.status ?? 'candidate',
    deduplicated: typeof stored?.deduplicated === 'boolean' ? stored.deduplicated : null,
    dedupDecision: stored?.dedupDecision ?? null,
    evidenceMessageIds,
  }
}
