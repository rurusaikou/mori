import test from 'node:test'
import assert from 'node:assert/strict'
import { exactSearchMatches, musicQueryVariants } from '../../../../extension/src/music/catalog/music-search-ranking.mjs'
import { resolveSearchCandidates, rankRecommendations } from '../../../../extension/src/music/recommendation/music-recommendation-ranking.mjs'
const tracks = [
  { uri:'a', title:'身騎白馬', artist:'徐佳瑩', album:'首張創作專輯', isrc:'TWA000000001', catalogSource:'user_library' },
  { uri:'b', title:'失落沙洲', artist:'徐佳瑩', album:'首張創作專輯', isrc:'TWA000000002', catalogSource:'user_library' },
  { uri:'c', title:'身骑白马 - Live', artist:'徐佳莹', album:'演唱會', isrc:'TWA000000003', catalogSource:'user_library' },
  { uri:'d', title:'東京', artist:'王菲', album:'其他', isrc:'TWA000000004', catalogSource:'user_library' },
]
test('artist, title, album, combined entities, live versions and generic Han conversion', () => {
  assert.deepEqual(exactSearchMatches(tracks,'徐佳莹').map(t=>t.uri),['a','b','c'])
  assert.deepEqual(exactSearchMatches(tracks,'首张创作专辑').map(t=>t.uri),['a','b'])
  assert.deepEqual(exactSearchMatches(tracks,'东京').map(t=>t.uri),['d'])
  assert.deepEqual(exactSearchMatches(tracks,'身骑白马 徐佳莹',{title:'身骑白马',artist:'徐佳莹',album:null,version:'现场版'}).map(t=>t.uri),['c'])
  assert.ok(musicQueryVariants('张学友').includes('張學友'))
})
test('conservative fuzzy matching tolerates a small name typo without broad substring matches', () => {
  assert.deepEqual(exactSearchMatches(tracks,'身骑白吗').map(t=>t.uri),['a','c'])
  assert.deepEqual(exactSearchMatches(tracks,'徐佳瑛').map(t=>t.uri),['a','b','c'])
  assert.deepEqual(exactSearchMatches(tracks,'徐佳').map(t=>t.uri),[])
  assert.deepEqual(exactSearchMatches(tracks,'东京人寿').map(t=>t.uri),[])
})
test('exclude before choosing a library result; remote fallback only when needed', async () => {
  const remote = { ...tracks[0], uri:'remote' }
  let calls=0
  const args = { library:[tracks[0]], query:'身骑白马', excluded:['a'], search:async()=>{calls++;return [remote]} }
  assert.equal((await resolveSearchCandidates(args))[0].uri,'remote')
  assert.ok(calls>0)
  calls=0
  assert.equal((await resolveSearchCandidates({...args,excluded:[]}))[0].uri,'a')
  assert.equal(calls,0)
})
test('provider failure is distinct from genuine empty search result', async () => {
  await assert.rejects(resolveSearchCandidates({library:[],query:'徐佳莹',search:async()=>{throw Error('provider unavailable')}}), /provider unavailable/)
  assert.deepEqual(await resolveSearchCandidates({library:[],query:'徐佳莹',search:async()=>[]}),[])
})
test('recommendations use measured request targets before profile; filter refusals and duplicates', () => {
  const featuresByIsrc = { TWA000000001:{energy:.2}, TWA000000002:{energy:.9}, TWA000000003:{energy:.4} }
  const ranked = rankRecommendations({candidates:[...tracks,tracks[0]],library:tracks,featuresByIsrc,profile:{energy:.9},conditions:{features:{energy:.2}},excluded:['a']})
  assert.equal(ranked[0].track.uri,'c')
  assert.equal(ranked[0].evidence.candidateCount,3)
  assert.deepEqual(ranked[0].evidence.matchedFeatures,[{feature:'energy',actual:.4,target:.2,source:'REQUEST'}])
  assert.ok(ranked.find(r=>r.track.uri==='d').evidence.missingFeatures.includes('energy'))
  assert.equal(ranked.find(r=>r.track.uri==='d').evidence.matchedFeatures.length,0)
})
test('unmeasured music has no invented audio features; positive feedback affects selection', () => {
  const ranked = rankRecommendations({candidates:tracks,library:tracks,preferred:['d'],conditions:{features:{bpm:90}}})
  assert.equal(ranked[0].track.uri,'d')
  assert.deepEqual(ranked[0].evidence.matchedFeatures,[])
  assert.deepEqual(ranked[0].evidence.missingFeatures,['bpm'])
})
