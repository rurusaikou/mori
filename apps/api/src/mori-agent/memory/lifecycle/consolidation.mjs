/**
 * 记忆巩固（对应 Muse 的夜间记忆整理）：消费 daily_analyses 的 dirty 日，
 * 把一天的对话蒸馏为 candidate 事实/时刻，等待设置页确认；同时回填缺失 Embedding。
 * 巩固只产生 candidate，永不直接写 confirmed——长期记忆的写入权在用户确认。
 */
import { evaluateIngestionGate } from './ingestion-gate.mjs'

// Candidate TTL 默认启用（M6）：未配置 30 天；显式 0/off 关闭；正整数可配。
export function resolveCandidateTtlDays(env = process.env) {
  const raw = String(env?.MORI_MEMORY_CANDIDATE_TTL_DAYS ?? '').trim().toLowerCase()
  if (!raw) return 30
  if (['off', '0', 'false'].includes(raw)) return 0
  const days = Number(raw)
  return Number.isSafeInteger(days) && days > 0 ? days : 30
}

export function createMemoryConsolidation({ repository, userId, extractor, candidateTtlDays = resolveCandidateTtlDays(), logInfo = () => {}, logError = () => {} }) {
  return {
    async runOnce() {
      if (!repository?.available || !userId) return { ran: false, reason: 'unavailable' }
      const backfill = await repository.backfillEmbeddings({ userId, limit: 100 }).catch(error => {
        logError('memory', 'embedding_backfill_failed', error, { userId })
        return { scanned: 0, filled: 0 }
      })
      const conversationBackfill = typeof repository.backfillConversationEmbeddings === 'function'
        ? await repository.backfillConversationEmbeddings({ userId, limit: 100 }).catch(error => {
          logError('memory', 'conversation_embedding_backfill_failed', error, { userId })
          return { scanned: 0, filled: 0 }
        }) : { scanned: 0, filled: 0 }
      const days = await repository.listDirtyDays({ userId, limit: 7 })
      let factCount = 0, momentCount = 0, completed = 0, gateSkipped = 0, validationRejected = 0
      for (const day of days) {
        try {
          const messages = await repository.listDayMessages({ userId, localDate: day.localDate })
          if (!extractor) continue
          // 同一批只能对应一首歌，不能将切歌前的感受写入下一首的 Moment。
          const groups = new Map()
          for (const message of messages) {
            if (message.role !== 'user') continue
            // 与 post-turn 共享同一 Gate 纯函数并在分组前逐消息过滤，
            // 否则巩固通道会把已拦截的纯指令重新抽成长期候选。
            const gate = evaluateIngestionGate(message.content)
            if (gate.decision === 'SKIP') {
              gateSkipped++
              logInfo('memory', 'ingestion_gate_skipped', { userId, messageId: message.id, localDate: day.localDate, channel: 'consolidation', gateDecision: gate.decision, gateReason: gate.reason, candidateRecords: [] })
              continue
            }
            const key = message.track_uri ?? null
            if (!groups.has(key)) groups.set(key, [])
            groups.get(key).push(message)
          }
          for (const group of groups.values()) for (let i = 0; i < group.length; i += 20) {
            const batch = group.slice(i, i + 20)
            const first = batch[0]
            const track = first.track_uri && first.track_title && first.track_artist
              ? { uri: first.track_uri, title: first.track_title, artist: first.track_artist } : null
            const extracted = await extractor({ userMessage: batch.map(m => m.content).join('\n'), conversationContext: [], currentTrack: track, existingFacts: [] })
            if (!extracted?.success) throw new Error(extracted?.error ?? 'Daily extraction failed')
            // 与 post-turn 共享同一 Validation 裁决与日志口径，巩固通道不绕过。
            for (const decision of extracted.data.validationDecisions ?? []) {
              if (decision.validationDecision !== 'REJECT') continue
              validationRejected++
              logInfo('memory', 'candidate_validation_rejected', { userId, localDate: day.localDate, channel: 'consolidation', ...decision })
            }
            function sourceFor(item) {
              const matches = batch.filter(m => item.evidence && m.content.includes(item.evidence))
              return matches.length === 1 ? matches[0] : null
            }
            for (const fact of extracted.data.facts) {
              const source = sourceFor(fact)
              if (!source) continue
              const stored = await repository.upsertMusicFact({ ...fact, userId, sourceMessageId: source.id, exchangeId: source.exchange_id ?? null,
                track: fact.dimension === 'track' ? track : null, confirmed: false, createdAt: source.created_at })
              if (!stored?.tombstoned) factCount++
            }
            for (const moment of extracted.data.moments) {
              const source = sourceFor(moment)
              if (!source || !track) continue
              const storedMoment = await repository.createMusicMoment({ id: source.id, userId, summary: moment.summary,
                userReflection: moment.userReflection, sourceMessageIds: [source.id], track, confirmed: false, occurredAt: source.created_at })
              if (!storedMoment?.tombstoned) momentCount++
            }
          }
          if (await repository.markDayAnalyzed({ userId, localDate: day.localDate, revision: day.revision })) completed++
        } catch (error) {
          logError('memory', 'consolidation_day_failed', error, { userId, localDate: day.localDate })
        }
      }
      await repository.refreshTasteProfile?.({ userId })
      // Phase 4 跨会话长期摘要：随巩固（jobs 定时触发）刷新，只由
      // 已确认记录抽取式生成；失败不阻断巩固其余部分。
      const summary = typeof repository.refreshLongTermSummary === 'function'
        ? await repository.refreshLongTermSummary({ userId }).catch(error => {
          logError('memory', 'summary_refresh_failed', error, { userId })
          return null
        }) : null
      const expired = Number.isSafeInteger(candidateTtlDays) && candidateTtlDays > 0 && typeof repository.expireCandidates === 'function'
        ? await repository.expireCandidates({ userId, days: candidateTtlDays }) : 0
      const result = { ran: true, days: days.length, completed, factCount, momentCount, expired, backfill, conversationBackfill, gateSkipped, validationRejected, summary: summary ? { id: summary.id, regenerated: summary.regenerated, evidenceRefCount: summary.evidenceRefs?.length ?? 0 } : null }
      if (days.length || backfill.filled || conversationBackfill.filled || summary?.regenerated) logInfo('memory', 'consolidation_completed', { userId, ...result })
      return result
    },
  }
}
