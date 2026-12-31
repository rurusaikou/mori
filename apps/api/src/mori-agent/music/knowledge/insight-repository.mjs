/** Perception 的进程内歌曲洞察缓存；接口与存储实现分离，后续可替换为 PostgreSQL。 */
export function createTrackInsightRepository({ ttlMs = 7 * 24 * 60 * 60 * 1_000, maxKnowledgeEntries = 500 } = {}) {
  const cache = new Map()
  const invalidatedFactIds = new Set()
  return {
    get(key) {
      const item = cache.get(key)
      if (!item || Date.now() - item.storedAt > ttlMs) { if (item) cache.delete(key); return null }
      return structuredClone(item.value)
    },
    set(key, value) { cache.set(key, { storedAt: Date.now(), value: structuredClone(value) }); return value },
    getKnowledge(key) {
      const item = cache.get(`knowledge:${key}`)
      if (!item || Date.now() >= item.expiresAt) { if (item) cache.delete(`knowledge:${key}`); return null }
      const value = structuredClone(item.value)
      value.facts = (value.facts ?? []).filter((fact) => !invalidatedFactIds.has(fact.id))
      return value
    },
    setKnowledge(key, value, entryTtlMs, meta = {}) {
      const now = Date.now()
      // 长期运行有界：先清过期条目，仍超上限按写入顺序淘汰最旧。
      for (const [entryKey, item] of cache) {
        if (entryKey.startsWith('knowledge:') && item.expiresAt != null && now >= item.expiresAt) cache.delete(entryKey)
      }
      cache.delete(`knowledge:${key}`)
      cache.set(`knowledge:${key}`, {
        storedAt: now, expiresAt: now + entryTtlMs, value: structuredClone(value),
        meta: { version: meta.version ?? null, sources: meta.sources ?? [], aspect: meta.aspect ?? null },
      })
      const knowledgeKeys = [...cache.keys()].filter((entryKey) => entryKey.startsWith('knowledge:'))
      for (const entryKey of knowledgeKeys.slice(0, Math.max(0, knowledgeKeys.length - maxKnowledgeEntries))) cache.delete(entryKey)
      return value
    },
    knowledgeMeta(key) {
      const item = cache.get(`knowledge:${key}`)
      if (!item || Date.now() >= item.expiresAt) return null
      return { ...item.meta, storedAt: item.storedAt, expiresAt: item.expiresAt }
    },
    invalidateFacts(factIds = []) {
      for (const id of factIds) if (typeof id === 'string' && id) invalidatedFactIds.add(id)
    },
    isFactInvalidated(id) { return invalidatedFactIds.has(id) },
    get size() { return cache.size },
  }
}
