/** Perception 的进程内歌曲洞察缓存；接口与存储实现分离，后续可替换为 PostgreSQL。 */
export function createTrackInsightRepository({ ttlMs = 7 * 24 * 60 * 60 * 1_000 } = {}) {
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
    setKnowledge(key, value, entryTtlMs) {
      cache.set(`knowledge:${key}`, {
        storedAt: Date.now(), expiresAt: Date.now() + entryTtlMs, value: structuredClone(value),
      })
      return value
    },
    invalidateFacts(factIds = []) {
      for (const id of factIds) if (typeof id === 'string' && id) invalidatedFactIds.add(id)
    },
    isFactInvalidated(id) { return invalidatedFactIds.has(id) },
    get size() { return cache.size },
  }
}
