import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConditions, normalizeMusicQuery, normalizeMusicTask, normalizeTarget, recordFeedback, recommendationSignals } from '../../../src/mori-agent/music/catalog/music-request.mjs'
import { validateMusicActionPolicy } from '../../../src/mori-agent/agent/policy/action-policy.mjs'
import { buildMoriContext } from '../../../src/mori-agent/agent/context/context-builder.mjs'
import { createAgentState } from '../../../src/mori-agent/agent/state/state.mjs'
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
test('music query accepts only finite composable fields and operators',()=>{
  const value=normalizeMusicQuery({entity:{artist:'徐佳莹'},scope:{type:'USER_LIBRARY',playlistId:null,playlistName:null},filters:[{field:'RELEASE_DATE',operator:'BETWEEN',value:['2022-01-01','2022-12-31']},{field:'VERSION',operator:'NEQ',value:'LIVE'}],preferences:null,sort:[{field:'RELEASE_DATE',direction:'DESC'}],exclusions:{uris:['spotify:track:a']},limit:1})
  assert.equal(value.filters.length,2)
  assert.throws(()=>normalizeMusicQuery({...value,filters:[{field:'MOOD',operator:'EQ',value:'sad'}]}),/filter/)
  assert.throws(()=>normalizeMusicQuery({...value,scope:{type:'PLAYLIST',playlistId:null,playlistName:null}}),/playlist scope/)
})
test('structured task result survives state normalization and enters the next-turn context',()=>{
  const musicQuery=normalizeMusicQuery({entity:{artist:'歌手甲'},scope:{type:'USER_LIBRARY',playlistId:null,playlistName:null},filters:[],preferences:null,sort:[{field:'RELEVANCE',direction:'DESC'}],exclusions:{uris:[]},limit:1})
  const lastResult={satisfaction:'SATISFIED',coverage:{sourcesSearched:['USER_LIBRARY'],completeness:'COMPLETE'},evidence:{matchedConditions:['artist=歌手甲'],unmetConditions:[],unverifiedConditions:[]},resultCount:1}
  const state=createAgentState({userMessage:'为什么选这首',currentTrack:track,conversationState:{activeMusicRequest:{taskId:'task-1',intent:'RECOMMEND',queryText:'歌手甲的歌',query:musicQuery,selectedUris:['a'],rejectedUris:[],lastResult,status:'SATISFIED',updatedAt:1}}})
  assert.equal(state.conversationState.activeMusicRequest.lastResult.satisfaction,'SATISFIED')
  assert.match(buildMoriContext({persona:'Mori',state,relevantMemory:{matches:[]}}).system,/目录验收=SATISFIED/)
  assert.match(buildMoriContext({persona:'Mori',state,relevantMemory:{matches:[]}}).system,/artist=歌手甲/)
})
test('music task preserves named playlist scope and latest-release ordering as executable constraints',()=>{
  const task=normalizeMusicTask({source:{type:'PLAYLIST',playlistId:null,playlistName:'夜晚'},selection:{strategy:'LATEST_RELEASE',limit:1}})
  assert.equal(task.source.playlistName,'夜晚')
  const state={userMessage:'从夜晚歌单找徐佳莹最新的歌',currentTrack:null,playbackState:{status:'none',availability:'ready',currentTrack:null}}
  const result=validateMusicActionPolicy({name:'search_music',arguments:{query:'徐佳莹',target:{artist:'徐佳莹'},task,excludeCurrentTrack:false}},state)
  assert.deepEqual(result.parameters.task,task)
  assert.throws(()=>normalizeMusicTask({source:{type:'PLAYLIST',playlistId:null,playlistName:null},selection:{strategy:'LATEST_RELEASE',limit:1}}),/playlist source/)
  assert.throws(()=>normalizeMusicTask({source:{type:'ALL_ACCESSIBLE',playlistId:null,playlistName:null},selection:{strategy:'LATEST_RELEASE',limit:5}}),/selection/)
})
test('accepted proposal preserves actual recommendation conditions',()=>{
  const state={userMessage:'好',conversationState:{pendingProposal:{type:'RECOMMEND',status:'AWAITING_CONFIRMATION',query:'安静一点',conditions:{features:{energy:.2}}}}}
  const result=validateMusicActionPolicy({name:'recommend_music',arguments:{query:'快速',authorizationQuote:'好',authorizationSource:'ACCEPTED_PROPOSAL',excludeCurrentTrack:false,conditions:{features:{energy:.9}}}},state)
  assert.equal(result.parameters.conditions.features.energy,.2)
})
test('feedback resolves track identity, validates evidence, and preserves durable like across a temporary skip',()=>{
  const state={userMessage:'先跳过',currentTrack:track,conversationFocus:other,conversationState:{musicFeedback:[{track,stance:'LIKE',scope:'LONG_TERM',evidence:'我一直喜欢',recordedAt:1}]}}
  const args={reference:'CURRENT_TRACK',stance:'SKIP',scope:'LONG_TERM',response:'好，先跳过'}
  assert.equal(recordFeedback(args,{...state,userMessage:''}).errorCode,'MISSING_SOURCE_MESSAGE')
  const feedback=recordFeedback(args,state).records
  assert.equal(feedback.length,2)
  assert.equal(feedback.at(-1).scope,'SESSION')
  assert.deepEqual(recommendationSignals({...state,conversationState:{musicFeedback:feedback}}),{excluded:['a'],preferred:[]})
  const discussion=recordFeedback({...args,reference:'DISCUSSION_TRACK'},state).records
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

test('late playback observation and persisted selection remain separate from the original timeout', () => {
  const state = createAgentState({ userMessage: '为什么选这首', currentTrack: track,
    playbackState: { status: 'playing', currentTrack: track, previousTrack: other },
    conversationHistory: [], conversationState: {
      activeMusicRequest: { intent: 'SEARCH', query: '歌手甲', target: { artist: '歌手甲' } },
      lastMusicSelection: { actionId: 'late', type: 'music_request', intent: 'SEARCH', query: '歌手甲', outcome: 'TIMEOUT', selectedTrack: track,
        observedPlayback: { track: other, isPlaying: false, observedAt: 1 },
        recommendationEvidence: { method: 'LIBRARY_RANKING', source: 'user_library', candidateCount: 2, reasons: ['按目录条件排序'], missingFeatures: [], matchedFeatures: [] } },
    } })
  const { system } = buildMoriContext({ persona: 'Mori', state, relevantMemory: { matches: [] } })
  assert.match(system, /播放状态：playing/)
  assert.match(system, /业务结果=TIMEOUT/)
  assert.match(system, /此前仅未及时确认/)
  assert.match(system, /推荐实际依据：按目录条件排序/)
  assert.match(system, /不是授权/)
  assert.equal(state.conversationState.lastMusicSelection.outcome, 'TIMEOUT')
})

test('an unverified work cannot leave dependent musical descriptions in the final reply', async () => {
  const { musicFactIssue, safeMusicFactResponse } = await import('../../../src/mori-agent/response/validation/response-quality.mjs')
  const state = createAgentState({ userMessage: '什么歌', currentTrack: track })
  const response = '给你换成《未核实歌曲》。这首歌的乐器和旋律很轻快。'
  const issue = musicFactIssue(response, state)
  assert.equal(issue.type, 'UNVERIFIED_MUSIC_ENTITY')
  assert.doesNotMatch(safeMusicFactResponse(response, issue, state), /换成|未核实歌曲|乐器|轻快/)
})

test('grounding distinguishes a release question and an attributed user premise from an asserted release fact', async () => {
  const { musicFactIssue } = await import('../../../src/mori-agent/response/validation/response-quality.mjs')
  const state = createAgentState({ userMessage: '她最近发新歌了', currentTrack: track })
  assert.equal(musicFactIssue('最近她发过什么新歌呀？', state), null)
  assert.equal(musicFactIssue('听你说她最近发新歌了，你想现在听听看吗？', state), null)
  assert.equal(musicFactIssue('她最近发布了一首新歌。', state)?.type, 'UNVERIFIED_RELEASE_CLAIM')
})

test('grounding accepts an attributed work name supplied by the user without book-title marks', async () => {
  const { musicFactIssue } = await import('../../../src/mori-agent/response/validation/response-quality.mjs')
  const state = createAgentState({ userMessage: '百年好合可以吗', currentTrack: track })

  assert.equal(musicFactIssue('你说的《百年好合》可以，我们就聊这首。', state), null)
  assert.equal(musicFactIssue('《百年好合》是她演唱的作品。', state)?.type, 'UNVERIFIED_MUSIC_ENTITY')
  assert.equal(musicFactIssue('你说的《百年好合加长版》可以。', state)?.type, 'UNVERIFIED_MUSIC_ENTITY')
})

test('user-provided album and track names remain attributed without allowing invented titles', async () => {
  const { musicFactIssue } = await import('../../../src/mori-agent/response/validation/response-quality.mjs')
  const state = createAgentState({ userMessage: '新专辑声音的隐喻里面的纯友谊', currentTrack: track })
  assert.equal(musicFactIssue('你说的《声音的隐喻》里的《纯友谊》啊！', state), null)
  assert.equal(musicFactIssue('你说的《新专计划》里的《纯友谊》啊！', state)?.type, 'UNVERIFIED_MUSIC_ENTITY')
})


test('multi-turn user titles survive a rejected response without speculative fragments or diagnostics', async () => {
  const { musicFactIssue, safeMusicFactResponse, stripLegacyMusicDisclaimer } = await import('../../../src/mori-agent/response/validation/response-quality.mjs')
  const state = createAgentState({ userMessage: '徐佳莹 新专辑声音的隐喻', conversationHistory: [
    { role: 'user', content: '新专辑声音的隐喻里面的纯友谊' },
    { role: 'assistant', content: '《虚构作品》' },
  ] })
  assert.equal(musicFactIssue('你说的《纯友谊》啊！', state), null)
  assert.equal(musicFactIssue('你说的《虚构作品》啊！', state)?.type, 'UNVERIFIED_MUSIC_ENTITY')
  const raw = '懂了，原来是《声音的隐喻》里的《纯友谊》呀！这歌的名字听着就很有戏，歌词讲的是暧昧。'
  const final = safeMusicFactResponse(raw, musicFactIssue(raw, state), state)
  assert.match(final, /声音的隐喻.*纯友谊/)
  assert.doesNotMatch(final, /暧昧|歌词|可靠依据/)
  assert.equal(musicFactIssue(final, state), null)
  assert.equal(stripLegacyMusicDisclaimer('继续聊。刚才涉及的具体作品没有可靠依据，我先不把它当成事实。'), '继续聊。')
})

test('legacy guard suffix is excluded from model history without changing stored user text', () => {
  const suffix = '刚才涉及的具体作品没有可靠依据，我先不把它当成事实。'
  const state = createAgentState({ userMessage: '继续聊', conversationHistory: [
    { role: 'user', content: suffix }, { role: 'assistant', content: `好。${suffix}` },
  ] })
  const context = buildMoriContext({ persona: 'Mori', state, relevantMemory: { matches: [] } })
  assert.equal(context.messages.find(m => m.role === 'assistant').content, '好。')
  assert.equal(context.messages.find(m => m.role === 'user').content, suffix)
  assert.equal(state.conversationHistory[1].content, `好。${suffix}`)
})

test('feedback binds original message and is idempotent for the same exchange', () => {
  const args = {reference:'CURRENT_TRACK', stance:'LIKE', scope:'SESSION', response:'这首确实值得多听一会儿。'}
  const state = {userMessage:'很喜欢这首歌', currentTrack:track, conversationState:{}}
  const first = recordFeedback(args,state,'exchange-1')
  assert.equal(first.status,'PREPARED')
  assert.equal(first.feedback.evidence,state.userMessage)
  assert.equal(first.feedback.exchangeId,'exchange-1')
  const replay = recordFeedback(args,{...state,conversationState:{musicFeedback:first.records}},'exchange-1')
  assert.deepEqual(replay.records,first.records)
  assert.equal(recordFeedback(args,{...state,currentTrack:null}).errorCode,'TRACK_NOT_FOUND')
})
