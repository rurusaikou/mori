import assert from 'node:assert/strict'
import test from 'node:test'
import { createMusicKnowledgeLookup, knowledgeCacheKey, normalizeKnowledgeQuery } from '../../../../src/mori-agent/music/knowledge/music-knowledge-lookup.mjs'
import { createMusicKnowledgeProviders, musicKnowledgeProviderAvailability } from '../../../../src/mori-agent/music/providers/providers.mjs'
import { createTrackInsightRepository } from '../../../../src/mori-agent/music/knowledge/insight-repository.mjs'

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

test('uses Wikidata identity to admit matching Wikipedia background without trusting description text', async () => {
  const lookup = createMusicKnowledgeLookup({ providers: {
    wikipedia: {
      usage: { llmInputAllowed: true, cacheAllowed: false },
      lookup: async () => ({ provider: 'wikipedia', outcome: 'found', candidates: [{ id: 'wiki-1', name: '人间', content: '作品背景摘要', sourceUrl: 'https://example.test/wiki' }] }),
    },
    wikidata: {
      usage: { llmInputAllowed: true, cacheAllowed: false },
      lookup: async () => ({ provider: 'wikidata', outcome: 'found', candidates: [{ id: 'Q2', name: '人间', performers: ['徐佳莹'], wikipediaUrls: ['https://example.test/wiki'], facts: [], sourceUrl: 'https://example.test/Q2' }] }),
    },
  } })
  const result = await lookup({ ...trackQuery, aspect: 'background' })
  assert.equal(result.outcome, 'found')
  assert.equal(result.requestedFact.supported, true)
  assert.equal(result.content[0].text, '作品背景摘要')
  assert.deepEqual(result.entity.externalIds, { wikidata: 'Q2', wikipedia: 'wiki-1' })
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
  assert.match(result.responseConstraint, /Context 中已有的播放信息仍然有效/)
  assert.doesNotMatch(result.responseConstraint, /无法可靠确认.*《人间》/)
  assert.deepEqual(musicKnowledgeProviderAvailability(providers), {
    available: false, providers: [], supportedAspects: [], configuredProviders: ['wikidata'], reason: 'NO_ALLOWED_PROVIDER',
  })
})

test('does not expose latest when enabled providers cannot supply official release announcements', async () => {
  const lookup = createMusicKnowledgeLookup({ providers: {
    wikidata: {
      usage: { llmInputAllowed: true, cacheAllowed: false },
      lookup: async () => ({ provider: 'wikidata', outcome: 'found', candidates: [{
        id: 'Q2', name: '人间', performers: ['徐佳莹'], facts: [{ predicate: 'release_date', value: '2015-02-02' }], sourceUrl: 'https://www.wikidata.org/wiki/Q2',
      }] }),
    },
  } })
  const result = await lookup({ ...trackQuery, aspect: 'latest' })
  assert.equal(result.outcome, 'unavailable')
  assert.equal(result.unavailableReason, 'UNSUPPORTED_ASPECT')
  assert.equal(result.entityMatched, false)
  assert.equal(result.requestedFact.supported, false)
  assert.equal(result.requestedFact.factIds.length, 0)
  assert.match(result.responseConstraint, /不支持.*latest|不支持“latest”/)
})

test('reports no allowed provider when all four deployment flags are unset', () => {
  const providers = createMusicKnowledgeProviders({ env: {}, fetchImpl: async () => { throw new Error('must not call') } })
  assert.deepEqual(musicKnowledgeProviderAvailability(providers), {
    available: false, providers: [], supportedAspects: [], configuredProviders: [], reason: 'NO_ALLOWED_PROVIDER',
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

test('identity-only match does not establish requested facts and emits provider diagnostics', async () => {
  const logs = []
  const lookup = createMusicKnowledgeLookup({ logInfo: (...args) => logs.push(args), providers: {
    wikidata: { usage: { llmInputAllowed: true }, lookup: async () => ({ provider: 'wikidata', outcome: 'found', candidates: [{ id: 'Q2', name: '人间', performers: ['徐佳莹'], facts: [] }] }) },
  } })
  const result = await lookup(trackQuery)
  assert.equal(result.requestedFact.supported, false)
  assert.equal(logs.some(x => x[1] === 'provider_result' && x[2].matchedCount === 1), true)
})

test('background prefetch requires opt-in, cache rights and identity; context reads never fetch', async () => {
  let calls = 0
  const track = { title: '人间', artist: '徐佳莹' }
  const providers = {
    wikidata: { usage: { llmInputAllowed: true, cacheAllowed: true }, async lookup() {
      calls++
      return { provider: 'wikidata', outcome: 'found', candidates: [
        { id: 'Q2', name: track.title, performers: [track.artist], wikipediaUrls: ['https://example.test/wiki'] },
      ] }
    } },
    wikipedia: { usage: { llmInputAllowed: true, cacheAllowed: true }, async lookup() {
      calls++
      return { provider: 'wikipedia', outcome: 'found', candidates: [
        { id: 'wiki', name: track.title, sourceUrl: 'https://example.test/wiki', content: '已匹配的背景' },
      ] }
    } },
  }
  await createMusicKnowledgeLookup({ providers }).prefetchBackground(track)
  providers.wikipedia.usage.cacheAllowed = false
  await createMusicKnowledgeLookup({ providers, prefetch: true }).prefetchBackground(track)
  providers.wikipedia.usage.cacheAllowed = true
  const lookup = createMusicKnowledgeLookup({ providers, prefetch: true })
  assert.equal(lookup.cachedBackground(track), null)
  assert.equal(calls, 0)
  await Promise.all([lookup.prefetchBackground(track), lookup.prefetchBackground(track)])
  assert.equal(lookup.cachedBackground(track).content[0].text, '已匹配的背景')
  assert.equal(lookup.cachedBackground({ ...track, artist: '其他歌手' }), null)
  assert.equal(calls, 2)
})
