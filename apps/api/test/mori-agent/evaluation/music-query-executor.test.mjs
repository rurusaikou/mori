import assert from 'node:assert/strict'
import test from 'node:test'
import { executeMusicQuery, planMusicQuery } from '../../../../extension/src/music/catalog/music-query-executor.mjs'

const tracks = [
  { uri: 'old', title: '旧歌', artist: '歌手甲', releaseDate: '2021-05-01', isPlayable: true },
  { uri: 'live', title: '新歌 Live', artist: '歌手甲', releaseDate: '2022-10-01', isPlayable: true },
  { uri: 'studio', title: '新歌', artist: '歌手甲', releaseDate: '2022-12-01', isPlayable: true },
]
const query = (overrides = {}) => ({ entity: { artist: '歌手甲' }, scope: { type: 'USER_LIBRARY', playlistId: null, playlistName: null }, filters: [], preferences: null, sort: [{ field: 'RELEVANCE', direction: 'DESC' }], exclusions: { uris: [] }, limit: 1, ...overrides })

test('composes date, version, exclusion and sorting operations without scenario-specific strategy names', () => {
  const result = executeMusicQuery({ candidates: tracks, sourcesSearched: ['USER_LIBRARY'], completeness: 'COMPLETE', query: query({
    filters: [
      { field: 'RELEASE_DATE', operator: 'BETWEEN', value: ['2022-01-01', '2022-12-31'] },
      { field: 'VERSION', operator: 'NEQ', value: 'LIVE' },
    ],
    sort: [{ field: 'RELEASE_DATE', direction: 'DESC' }], exclusions: { uris: ['old'] },
  }) })
  assert.equal(result.tracks[0].uri, 'studio')
  assert.equal(result.result.satisfaction, 'SATISFIED')
  assert.deepEqual(result.result.evidence.unmetConditions, [])
})

test('missing metadata is unverifiable and partial catalog coverage cannot prove latest release', () => {
  const missing = executeMusicQuery({ candidates: [{ uri: 'x', title: 'X', artist: '歌手甲' }], sourcesSearched: ['USER_LIBRARY'], completeness: 'COMPLETE', query: query({ filters: [{ field: 'RELEASE_DATE', operator: 'BETWEEN', value: ['2022-01-01','2022-12-31'] }] }) })
  assert.equal(missing.result.satisfaction, 'UNVERIFIABLE')
  const partial = executeMusicQuery({ candidates: tracks, sourcesSearched: ['SPOTIFY_CATALOG'], completeness: 'PARTIAL', query: query({ scope: { type: 'ALL_ACCESSIBLE', playlistId: null, playlistName: null }, sort: [{ field: 'RELEASE_DATE', direction: 'DESC' }] }) })
  assert.equal(partial.result.satisfaction, 'PARTIALLY_SATISFIED')
})

test('hard constraints never fall back to a plausible but wrong track', () => {
  const result = executeMusicQuery({ candidates: tracks, sourcesSearched: ['USER_LIBRARY'], completeness: 'COMPLETE', query: query({ filters: [{ field: 'RELEASE_DATE', operator: 'BETWEEN', value: ['2024-01-01','2024-12-31'] }] }) })
  assert.equal(result.tracks.length, 0)
  assert.equal(result.result.satisfaction, 'UNSATISFIED')
})

test('planner exposes required metadata and coverage needs before execution', () => {
  const plan = planMusicQuery(query({ filters: [{ field: 'VERSION', operator: 'NEQ', value: 'LIVE' }], sort: [{ field: 'RELEASE_DATE', direction: 'ASC' }] }))
  assert.deepEqual(plan.operations, ['EXCLUDE', 'FILTER', 'STABLE_SORT', 'LIMIT', 'VALIDATE'])
  assert.ok(plan.requiredFields.includes('releaseDate'))
  assert.equal(plan.requiresCompleteCoverage, true)
})
