import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConditions, normalizeTarget, recordFeedback, recommendationSignals } from '../../../src/mori-agent/shared/music-request.mjs'
import { validateMusicActionPolicy } from '../../../src/mori-agent/runtime/action-policy.mjs'
import { buildMoriContext } from '../../../src/mori-agent/context/context-builder.mjs'
import { createAgentState } from '../../../src/mori-agent/perception/state.mjs'
const track = { uri:'a', title:'歌曲甲', artist:'歌手甲' }
const other = { uri:'b', title:'歌曲乙', artist:'歌手乙' }
test('validates structured targets and feature ranges without semantic matching rules',()=>{
  assert.equal(normalizeTarget({artist:' 徐佳莹 '}).artist,'徐佳莹')
  assert.throws(()=>normalizeConditions({features:{energy:1.5}}),/range/)
  assert.throws(()=>normalizeTarget({invented:true}),/Invalid/)
  const state = {userMessage:'想听这个歌手',currentTrack:track}
  const result=validateMusicActionPolicy({name:'search_music',arguments:{query:'徐佳莹',target:{artist:'徐佳莹'},authorizationQuote:'想听这个歌手',excludeCurrentTrack:false}},state)
  assert.equal(result.parameters.target.artist,'徐佳莹')
})
test('accepted proposal preserves actual recommendation conditions',()=>{
  const state={userMessage:'好',conversationState:{pendingProposal:{type:'RECOMMEND',status:'AWAITING_CONFIRMATION',query:'安静一点',conditions:{features:{energy:.2}}}}}
  const result=validateMusicActionPolicy({name:'recommend_music',arguments:{query:'快速',authorizationQuote:'好',authorizationSource:'ACCEPTED_PROPOSAL',excludeCurrentTrack:false,conditions:{features:{energy:.9}}}},state)
  assert.equal(result.parameters.conditions.features.energy,.2)
})
test('feedback resolves track identity, validates evidence, and preserves durable like across a temporary skip',()=>{
  const state={userMessage:'先跳过',currentTrack:track,conversationFocus:other,conversationState:{musicFeedback:[{track,stance:'LIKE',scope:'LONG_TERM',evidence:'我一直喜欢',recordedAt:1}]}}
  const args={reference:'CURRENT_TRACK',stance:'SKIP',scope:'LONG_TERM',authorizationQuote:'先跳过'}
  assert.equal(recordFeedback({...args,authorizationQuote:'not present'},state),null)
  const feedback=recordFeedback(args,state)
  assert.equal(feedback.length,2)
  assert.equal(feedback.at(-1).scope,'SESSION')
  assert.deepEqual(recommendationSignals({...state,conversationState:{musicFeedback:feedback}}),{excluded:['a'],preferred:[]})
  const discussion=recordFeedback({...args,reference:'DISCUSSION_TRACK'},state)
  assert.equal(discussion.at(-1).track.uri,'b')
})
test('action facts remain separate from conversation text and support follow-up explanation',()=>{
  const state=createAgentState({userMessage:'为什么是这首',currentTrack:track,conversationHistory:[{role:'assistant',content:'找到啦',playbackTrack:track,musicAction:{actionId:'x',type:'music_request',intent:'RECOMMEND',outcome:'SUCCESS',selectedTrack:track,observedPlayback:{track,isPlaying:true,availability:'ready',observedAt:Date.parse('2026-11-29T00:00:00.000Z')},recommendationEvidence:{method:'LIBRARY_RANKING',source:'user_library',candidateCount:2,reasons:['来自个人曲库'],matchedFeatures:[],missingFeatures:['bpm']}}}]})
  const built=buildMoriContext({persona:'Mori',state,relevantMemory:{matches:[]}})
  assert.equal(built.messages[1].content,'找到啦')
  assert.match(built.system,/推荐实际依据：来自个人曲库/)
  assert.match(built.system,/未测量目标=bpm/)
  assert.match(built.system,/动作后的真实播放观察：playing/)
  assert.match(built.system,/发言时播放：歌曲甲/)
})
