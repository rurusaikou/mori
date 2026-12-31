import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CACHEABLE_KNOWLEDGE_ASPECTS, SEMANTIC_CACHE_VERSION, createMusicKnowledgeLookup,
  isCacheableKnowledgeQuery, knowledgeCacheKey, normalizeKnowledgeQuery, semanticCacheEnabled,
} from '../../../../src/mori-agent/music/knowledge/music-knowledge-lookup.mjs'
import { createTrackInsightRepository } from '../../../../src/mori-agent/music/knowledge/insight-repository.mjs'

// Phase 5 Semantic Cache：只缓存客观事实查询，键=版本+实体+查询
// 类型，带 TTL/来源/版本元数据，命中/未命中均有日志，env 可关。
function factProvider(calls) {
  return {
    usage: { llmInputAllowed: true, cacheAllowed: true },
    async lookup(query) {
      calls.push(query.aspect)
      return {
        provider: 'wikidata', outcome: 'found',
        candidates: [{
          id: 'Q1', name: '人间', description: '徐佳莹的歌曲', sourceUrl: 'https://example.test/q1',
          facts: [{ predicate: 'release_date', value: '2017' }, { predicate: 'genre', value: 'pop' }],
        }],
      }
    },
  }
}
const trackQuery = { entity: { type: 'track', name: '人间', artist: '徐佳莹' }, aspect: 'facts' }

test('semantic cache only allows objective fact aspects', () => {
  assert.deepEqual([...CACHEABLE_KNOWLEDGE_ASPECTS], ['facts', 'background', 'latest'])
  for (const aspect of ['interpretation', 'lyrics']) {
    assert.equal(isCacheableKnowledgeQuery({ aspect }), false)
  }
  assert.equal(semanticCacheEnabled({}), true)
  assert.equal(semanticCacheEnabled({ MORI_SEMANTIC_CACHE: 'off' }), false)
})

test('cache key includes version, entity and query type', () => {
  const facts = knowledgeCacheKey(normalizeKnowledgeQuery(trackQuery))
  const background = knowledgeCacheKey(normalizeKnowledgeQuery({ ...trackQuery, aspect: 'background' }))
  assert.notEqual(facts, background)
  assert.equal(facts, knowledgeCacheKey(normalizeKnowledgeQuery(trackQuery)))
})

test('fact query hits cache with version/source metadata and hit/miss logs', async () => {
  const calls = []
  const logs = []
  const cache = createTrackInsightRepository()
  const lookup = createMusicKnowledgeLookup({
    providers: { wikidata: factProvider(calls) }, cache,
    logInfo: (category, event, data) => logs.push({ category, event, data }),
  })
  const first = await lookup(trackQuery)
  const second = await lookup(trackQuery)
  assert.equal(first.cacheHit, false)
  assert.equal(second.cacheHit, true)
  assert.equal(calls.length, 1)
  const meta = cache.knowledgeMeta(knowledgeCacheKey(normalizeKnowledgeQuery(trackQuery)))
  assert.equal(meta.version, SEMANTIC_CACHE_VERSION)
  assert.deepEqual(meta.sources, ['wikidata'])
  assert.equal(meta.aspect, 'facts')
  assert.ok(meta.expiresAt > meta.storedAt)
  assert.deepEqual(logs.filter(({ event }) => event.startsWith('cache_')).map(({ event, data }) => [event, data.reason ?? null]),
    [['cache_miss', 'not_cached_or_expired'], ['cache_hit', null]])
  assert.deepEqual(lookup.cacheStats(), { hits: 1, misses: 1, bypasses: 0, cacheVersion: SEMANTIC_CACHE_VERSION, enabled: true })
})

test('interpretation is never cached and disabled cache always refetches', async () => {
  const calls = []
  const logs = []
  const lookup = createMusicKnowledgeLookup({
    providers: { wikidata: factProvider(calls) }, cache: createTrackInsightRepository(),
    logInfo: (category, event, data) => logs.push({ event, data }),
  })
  // interpretation 无数据源且不在缓存白名单：永不读/写语义缓存。
  const first = await lookup({ ...trackQuery, aspect: 'interpretation' })
  const second = await lookup({ ...trackQuery, aspect: 'interpretation' })
  assert.equal(first.cacheHit, false)
  assert.equal(second.cacheHit, false)
  assert.equal(calls.length, 0)
  assert.equal(logs.filter(({ event, data }) => event === 'cache_miss' && data.reason === 'not_cacheable_aspect').length, 2)

  const disabledCalls = []
  const disabled = createMusicKnowledgeLookup({
    providers: { wikidata: factProvider(disabledCalls) }, cache: createTrackInsightRepository(), cacheEnabled: false,
  })
  await disabled(trackQuery)
  const again = await disabled(trackQuery)
  assert.equal(disabledCalls.length, 2)
  assert.equal(again.cacheHit, false)
  assert.equal(disabled.cachedBackground({ title: '人间', artist: '徐佳莹' }), null)
})

test('knowledge cache is bounded for long-running processes', () => {
  const cache = createTrackInsightRepository({ maxKnowledgeEntries: 2 })
  cache.setKnowledge('a', { facts: [] }, 60_000)
  cache.setKnowledge('b', { facts: [] }, 60_000)
  cache.setKnowledge('c', { facts: [] }, 60_000)
  assert.equal(cache.getKnowledge('a'), null)
  assert.ok(cache.getKnowledge('c'))
})
