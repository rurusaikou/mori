/**
 * 记忆巩固（对应 Muse 的夜间记忆整理）：消费 daily_analyses 的 dirty 日，
 * 把一天的对话蒸馏为 candidate 事实/时刻，等待设置页确认；同时回填缺失 Embedding。
 * 巩固只产生 candidate，永不直接写 confirmed——长期记忆的写入权在用户确认。
 */
export function createMemoryConsolidation({ repository, userId, extractor, logInfo = () => {}, logError = () => {} }) {
  return {
    async runOnce() {
      if (!repository?.available || !userId) return { ran: false, reason: 'unavailable' }
      const backfill = await repository.backfillEmbeddings({ limit: 100 }).catch(() => ({ scanned: 0, filled: 0 }))
      const days = await repository.listDirtyDays({ userId, limit: 7 })
      let factCount = 0
      for (const day of days) {
        try {
          const messages = await repository.listDayMessages({ userId, localDate: day.localDate })
          const userText = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n')
          if (userText.trim() && extractor) {
            const extracted = await extractor({ userMessage: userText, assistantResponse: '', conversationContext: [], currentTrack: null, existingFacts: [] })
            if (extracted?.success) {
              for (const fact of extracted.data.facts) {
                await repository.upsertMusicFact({ userId, ...fact, sourceMessageId: messages[0]?.id ?? null, track: null, confirmed: false, createdAt: new Date().toISOString() })
                factCount += 1
              }
            }
          }
          await repository.markDayAnalyzed({ userId, localDate: day.localDate })
        } catch (error) {
          logError('memory', 'consolidation_day_failed', error, { userId, localDate: day.localDate })
        }
      }
      const result = { ran: true, days: days.length, factCount, backfill }
      if (days.length || backfill.filled) logInfo('memory', 'consolidation_completed', { userId, ...result })
      return result
    },
  }
}
