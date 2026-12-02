import assert from 'node:assert/strict'
import test from 'node:test'
import { createSongUnderstandingAgent } from '../../../../src/mori-agent/perception/song-understanding/song-understanding-agent.mjs'
import { createTrackInsightRepository } from '../../../../src/mori-agent/perception/song-understanding/insight-repository.mjs'
import { createMusicKnowledgeProviders, createSongEvidenceProviders } from '../../../../src/mori-agent/perception/song-understanding/providers.mjs'
import { validateSongInsight } from '../../../../src/mori-agent/perception/song-understanding/song-understanding.types.mjs'

const layer = (extra = {}) => ({ available: false, summary: '', confidence: 0, sources: [], ...extra })
const completeInsight = {
  sound: { available: true, summary: '声音有推进感但律动克制。', confidence: 0.9, sources: [{ provider: 'melodata', label: 'Audio Features', url: '' }], observations: ['123 BPM', '能量偏高'] },
  lyrics: layer({ themes: [], perspective: '', imagery: [], emotionalArc: '' }),
  creation: layer({ lyricists: [], composers: [], relationships: [], background: '' }),
  reception: layer({ listenerTags: [], commonInterpretations: [], disagreements: [], culturalContext: '' }),
  integratedInsight: '目前只能确认它在声音上有推进感，歌词、创作和听众理解仍缺少可靠资料。',
  missingLayers: ['lyrics', 'creation', 'reception'],
}

test('builds a four-layer insight and caches it by ISRC', async () => {
  let calls = 0
  const repository = createTrackInsightRepository()
  const agent = createSongUnderstandingAgent({
    llm: async ({ input }) => { calls += 1; assert.equal(input.soundEvidence.bpm, 123); return { data: completeInsight, model: 'test-model' } },
    resolveFeatures: () => ({ bpm: 123, energy: 0.72, danceability: 0.39 }),
    repository,
  })
  const track = { uri: 'spotify:track:1', isrc: 'tw-test-1', title: '测试歌', artist: '测试歌手' }
  const first = await agent.analyze(track)
  const second = await agent.analyze(track)
  assert.equal(first.sound.available, true)
  assert.deepEqual(second, first)
  assert.equal(calls, 1)
})

test('never invents missing semantic layers when the LLM fails', async () => {
  const agent = createSongUnderstandingAgent({
    llm: async () => { throw new Error('offline') },
    resolveFeatures: () => ({ bpm: 80, energy: 0.2, danceability: 0.3 }),
  })
  const result = await agent.analyze({ title: '测试歌', artist: '测试歌手', isrc: 'TEST' })
  assert.equal(result.sound.available, true)
  assert.equal(result.lyrics.available, false)
  assert.deepEqual(result.missingLayers, ['lyrics', 'creation', 'reception'])
  assert.match(result.integratedInsight, /只能从声音层判断/)
})

test('keeps external providers disabled until explicitly configured', () => {
  assert.deepEqual(createSongEvidenceProviders({ env: {}, fetchImpl: async () => { throw new Error('must not call') } }), { lyrics: null, credits: null, reception: null })
  assert.deepEqual(createMusicKnowledgeProviders({ env: {}, fetchImpl: async () => { throw new Error('must not call') } }), { wikidata: null, wikipedia: null })
})

test('Wikidata provider keeps access and AI usage permissions separate', async () => {
  const responses = [
    { search: [{ id: 'Q1' }] },
    { entities: { Q1: { id: 'Q1', labels: { zh: { value: '人间' } }, descriptions: { zh: { value: '徐佳莹演唱的歌曲' } }, aliases: {}, claims: {
      P175: [{ mainsnak: { datavalue: { value: { id: 'Q2' } } } }],
      P577: [{ mainsnak: { datavalue: { value: { time: '+2026-01-01T00:00:00Z' } } } }],
    } } } },
    { entities: { Q2: { id: 'Q2', labels: { zh: { value: '徐佳莹' } } } } },
  ]
  const urls = []
  const providers = createMusicKnowledgeProviders({
    env: { MORI_WIKIDATA_ENABLED: 'true', MORI_WIKIMEDIA_LLM_INPUT_ALLOWED: 'true', MORI_WIKIMEDIA_CACHE_ALLOWED: 'false' },
    fetchImpl: async (url) => { urls.push(String(url)); return { ok: true, json: async () => responses.shift() } },
  })
  const result = await providers.wikidata.lookup({ entity: { type: 'track', name: '人间', artist: '徐佳莹' }, aspect: 'facts' })
  assert.equal(providers.wikidata.usage.llmInputAllowed, true)
  assert.equal(providers.wikidata.usage.cacheAllowed, false)
  assert.equal(result.candidates[0].performers[0], '徐佳莹')
  assert.equal(result.candidates[0].facts.find((fact) => fact.predicate === 'release_date').value, '2026-01-01')
  assert.equal(urls.length, 3)
})

test('Wikipedia provider returns only a bounded search excerpt with attribution', async () => {
  const providers = createMusicKnowledgeProviders({
    env: { MORI_WIKIPEDIA_ENABLED: 'true', MORI_WIKIMEDIA_LLM_INPUT_ALLOWED: 'true', MORI_WIKIMEDIA_CACHE_ALLOWED: 'true' },
    fetchImpl: async () => ({ ok: true, json: async () => ({ pages: [{ id: 7, key: '再见二丁目', title: '再见二丁目', description: '杨千嬅歌曲', excerpt: '<span>歌曲背景摘要</span>' }] }) }),
  })
  const result = await providers.wikipedia.lookup({ entity: { type: 'track', name: '再见二丁目', artist: '杨千嬅' }, aspect: 'background' })
  assert.equal(result.candidates[0].content, '歌曲背景摘要')
  assert.match(result.candidates[0].sourceUrl, /wiki/)
})

test('lyrics provider sends track identity and keeps only the provider result', async () => {
  let request
  const providers = createSongEvidenceProviders({
    env: { MORI_LYRICS_INSIGHT_ENDPOINT: 'http://127.0.0.1:3220/track-insight', MORI_LYRICS_INSIGHT_API_KEY: 'secret' },
    fetchImpl: async (url, options) => { request = { url, options }; return { ok: true, json: async () => ({ themes: ['克制表达'], sourceLabel: 'Licensed provider', sourceUrl: 'https://example.test/source' }) } },
  })
  const result = await providers.lyrics.get({ isrc: 'TEST', title: '测试歌', artist: '测试歌手' })
  assert.deepEqual(JSON.parse(request.options.body), { isrc: 'TEST', title: '测试歌', artist: '测试歌手' })
  assert.equal(result.source.provider, 'lyrics_insight')
  assert.equal(result.themes[0], '克制表达')
})

test('rejects contradictory availability and missingLayers', () => {
  assert.throws(() => validateSongInsight({ ...completeInsight, missingLayers: ['sound', 'lyrics', 'creation', 'reception'] }), /矛盾/)
})

test('unified evidence read supplies observed data without calling the song-analysis model', async () => {
  const agent = createSongUnderstandingAgent({ llm: async () => { throw new Error('must not call LLM') }, resolveFeatures: () => ({ bpm: 123 }), providers: { credits: { async get(track, options) { assert.equal(options.timeoutMs, 3000); return { recordingTitle: track.title } } } } })
  const result = await agent.readEvidence({ title: '歌曲', artist: '歌手', isrc: 'TEST' })
  assert.equal(result.soundEvidence.bpm, 123)
  assert.equal(result.creditsEvidence.recordingTitle, '歌曲')
  assert.equal(result.licensedLyricsInsight, null)
})
