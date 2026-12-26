/**
 * 记忆巩固（对应 Muse 的夜间记忆整理）：消费 daily_analyses 的 dirty 日，
 * 把一天的对话蒸馏为 candidate 事实/时刻，等待设置页确认；同时回填缺失 Embedding。
 * 巩固只产生 candidate，永不直接写 confirmed——长期记忆的写入权在用户确认。
 */
export function createMemoryConsolidation({ repository, userId, extractor, candidateTtlDays, logInfo = () => {}, logError = () => {} }) {
  return {
    async runOnce() {
      if (!repository?.available || !userId) return { ran: false, reason: 'unavailable' }
      const backfill = await repository.backfillEmbeddings({ userId, limit: 100 }).catch(error => {
        logError('memory', 'embedding_backfill_failed', error, { userId })
        return { scanned: 0, filled: 0 }
      })
      const days = await repository.listDirtyDays({ userId, limit: 7 })
      let factCount = 0, momentCount = 0, completed = 0
      for (const day of days) {
        try {
          const messages = await repository.listDayMessages({ userId, localDate: day.localDate })
          if (!extractor) continue
          // 同一批只能对应一首歌，不能将切歌前的感受写入下一首的 Moment。
          const groups = new Map()
          for (const message of messages) {
            if (message.role !== 'user') continue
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
            function sourceFor(item) {
              const matches = batch.filter(m => item.evidence && m.content.includes(item.evidence))
              return matches.length === 1 ? matches[0] : null
            }
            for (const fact of extracted.data.facts) {
              const source = sourceFor(fact)
              if (!source) continue
              await repository.upsertMusicFact({ ...fact, userId, sourceMessageId: source.id,
                track: fact.dimension === 'track' ? track : null, confirmed: false, createdAt: source.created_at })
              factCount++
            }
            for (const moment of extracted.data.moments) {
              const source = sourceFor(moment)
              if (!source || !track) continue
              await repository.createMusicMoment({ id: source.id, userId, summary: moment.summary,
                userReflection: moment.userReflection, sourceMessageIds: [source.id], track, confirmed: false, occurredAt: source.created_at })
              momentCount++
            }
          }
          if (await repository.markDayAnalyzed({ userId, localDate: day.localDate, revision: day.revision })) completed++
        } catch (error) {
          logError('memory', 'consolidation_day_failed', error, { userId, localDate: day.localDate })
        }
      }
      await repository.refreshTasteProfile?.({ userId })
      const expired = Number.isSafeInteger(candidateTtlDays) && candidateTtlDays > 0
        ? await repository.expireCandidates({ userId, days: candidateTtlDays }) : 0
      const result = { ran: true, days: days.length, completed, factCount, momentCount, expired, backfill }
      if (days.length || backfill.filled) logInfo('memory', 'consolidation_completed', { userId, ...result })
      return result
    },
  }
}
