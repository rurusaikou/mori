import assert from 'node:assert/strict'
import test from 'node:test'
import { createMusicKnowledgeLookup, knowledgeCacheKey, normalizeKnowledgeQuery } from '../../../../src/mori-agent/perception/song-understanding/music-knowledge-lookup.mjs'
import { createMusicKnowledgeProviders, musicKnowledgeProviderAvailability } from '../../../../src/mori-agent/perception/song-understanding/providers.mjs'
import { createTrackInsightRepository } from '../../../../src/mori-agent/perception/song-understanding/insight-repository.mjs'

const trackQuery = { entity: { type: 'track', name: '人间', artist: '徐佳莹' }, aspect: 'facts' }

test('normalizes a music knowledge query and builds a stable cache key', () => {
  const first = normalizeKnowledgeQuery(trackQuery)
  const second = normalizeKnowledgeQuery({ entity: { type: 'track', name: '《人间》', artist: '徐佳莹' }, aspect: 'facts' })
  assert.equal(first.entity.name, '人间')
  assert.equal(knowledgeCacheKey(first), knowledgeCacheKey(second))
  assert.throws(() => normalizeKnowledgeQuery({ entity: { type: 'playlist', name: 'x' } }), /type 无效/)
})

test('uses deterministic artist matching and caches a supported fact result', async () => {
  let calls = 0
  const cache = createTrackInsightRepository()
  const lookup = createMusicKnowledgeLookup({
    cache,
    providers: {
      wikidata: {
        usage: { llmInputAllowed: true, cacheAllowed: true },
        async lookup() {
          calls += 1
          return { provider: 'wikidata', outcome: 'found', candidates: [
            { id: 'Q1', name: '人间', performers: ['王菲'], facts: [], sourceUrl: 'https://example.test/Q1' },
            { id: 'Q2', name: '人间', performers: ['徐佳莹'], description: '徐佳莹演唱的歌曲', facts: [{ predicate: 'release_date', value: '2026-01-01' }], sourceUrl: 'https://example.test/Q2' },
          ] }
        },
      },
    },
  })
  const first = await lookup(trackQuery)
  const second = await lookup(trackQuery)
  assert.equal(first.outcome, 'found')
  assert.equal(first.entity.externalIds.wikidata, 'Q2')
  assert.equal(first.assessment, 'supported')
  assert.equal(first.facts.some((fact) => fact.predicate === 'release_date'), true)
  assert.equal(second.cacheHit, true)
  assert.equal(calls, 1)
})

test('scopes not_found to checked providers and never treats a disallowed provider as evidence', async () => {
  let forbiddenCalls = 0
  const lookup = createMusicKnowledgeLookup({
    providers: {
      wikidata: { usage: { llmInputAllowed: true, cacheAllowed: true }, lookup: async () => ({ provider: 'wikidata', outcome: 'not_found', candidates: [] }) },
      wikipedia: { usage: { llmInputAllowed: false, cacheAllowed: false }, lookup: async () => { forbiddenCalls += 1 } },
    },
  })
  const result = await lookup(trackQuery)
  assert.equal(result.outcome, 'not_found')
  assert.deepEqual(result.providersChecked, ['wikidata'])
  assert.match(result.responseConstraint, /只能说明当前查询范围未找到/)
  assert.equal(forbiddenCalls, 0)
})

test('returns unavailable when no configured provider is allowed to enter the model', async () => {
  const providers = {
    wikidata: { usage: { llmInputAllowed: false, cacheAllowed: false }, lookup: async () => { throw new Error('must not call') } },
  }
  const lookup = createMusicKnowledgeLookup({ providers })
  const result = await lookup(trackQuery)
  assert.equal(result.outcome, 'unavailable')
  assert.equal(result.unavailableReason, 'NO_ALLOWED_PROVIDER')
  assert.deepEqual(result.providersChecked, [])
  assert.match(result.responseConstraint, /资料源暂时不可用/)
  assert.deepEqual(musicKnowledgeProviderAvailability(providers), {
    available: false, providers: [], configuredProviders: ['wikidata'], reason: 'NO_ALLOWED_PROVIDER',
  })
})

test('historical catalog release dates do not support a latest-release claim', async () => {
  const lookup = createMusicKnowledgeLookup({ providers: {
    wikidata: {
      usage: { llmInputAllowed: true, cacheAllowed: false },
      lookup: async () => ({ provider: 'wikidata', outcome: 'found', candidates: [{
        id: 'Q2', name: '人间', performers: ['徐佳莹'], facts: [{ predicate: 'release_date', value: '2015-02-02' }], sourceUrl: 'https://www.wikidata.org/wiki/Q2',
      }] }),
    },
  } })
  const result = await lookup({ ...trackQuery, aspect: 'latest' })
  assert.equal(result.outcome, 'found')
  assert.equal(result.entityMatched, true)
  assert.equal(result.requestedFact.supported, false)
  assert.equal(result.requestedFact.factIds.length, 0)
  assert.match(result.responseConstraint, /没有支持.*latest/)
})

test('reports no allowed provider when all four deployment flags are unset', () => {
  const providers = createMusicKnowledgeProviders({ env: {}, fetchImpl: async () => { throw new Error('must not call') } })
  assert.deepEqual(musicKnowledgeProviderAvailability(providers), {
    available: false, providers: [], configuredProviders: [], reason: 'NO_ALLOWED_PROVIDER',
  })
})

test('deduplicates concurrent provider requests for the same entity', async () => {
  let calls = 0
  let release
  const waiting = new Promise((resolve) => { release = resolve })
  const lookup = createMusicKnowledgeLookup({ providers: {
    wikidata: { usage: { llmInputAllowed: true, cacheAllowed: false }, lookup: async () => { calls += 1; await waiting; return { provider: 'wikidata', outcome: 'not_found', candidates: [] } } },
  } })
  const first = lookup(trackQuery)
  const second = lookup(trackQuery)
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(calls, 1)
  assert.equal(a.lookupId, b.lookupId)
})

test('invalidated cached facts are excluded on later reads', () => {
  const cache = createTrackInsightRepository()
  cache.setKnowledge('key', { facts: [{ id: 'fact-1' }, { id: 'fact-2' }] }, 1_000)
  cache.invalidateFacts(['fact-1'])
  assert.deepEqual(cache.getKnowledge('key').facts, [{ id: 'fact-2' }])
})
