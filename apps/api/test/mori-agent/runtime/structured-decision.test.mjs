import test from 'node:test'
import assert from 'node:assert/strict'
import {structuredDecisionRequest,decodeStructuredDecision} from '../../../src/mori-agent/agent/decision/structured-decision.mjs'
import {createAgentLlm} from '../../../src/mori-agent/infrastructure/agent-llm.mjs'
const tools=[{name:'play_music',parameters:{type:'object',properties:{title:{type:'string'}}}}]
const decode = d => decodeStructuredDecision({content:JSON.stringify(d)},tools)
const decision={goal:'music_action',route:'execute',capability:'play_music',arguments:{title:'百年好合'},response:''}
test('semantic decision routes to existing playback capability',()=>assert.equal(decode(decision).toolCalls[0].arguments.title,'百年好合'))
test('action goal cannot terminate in a text reply',()=>assert.equal(decode({...decision,route:'respond',capability:'',arguments:{},response:'正在播放'}).decisionError,'UNFULFILLED_GOAL'))
test('unstructured output is rejected',()=>assert.equal(decodeStructuredDecision({content:'马上播！'},tools).decisionError,'INVALID_DECISION_JSON'))
test('execution cannot carry unverified public response',()=>assert.equal(decode({...decision,response:'已播放'}).toolCalls.length,0))
test('Ollama native request uses structured format without native tools',async()=>{let body;const llm=createAgentLlm({env:{MORI_LLM_API_STYLE:'ollama_native',MORI_LLM_ENDPOINT:'http://localhost:11434',MORI_LLM_MODEL:'qwen3.5:4b'},fetchImpl:async(url,init)=>{body=JSON.parse(init.body);return new Response(JSON.stringify({message:{content:JSON.stringify(decision)},done:true,done_reason:'stop'}))}});const req=structuredDecisionRequest({messages:[{role:'system',content:'test'},{role:'user',content:'你没播放啊？？'}],tools});const result=await llm(req);assert.ok(body.format);assert.equal(body.tools,undefined);assert.equal(decodeStructuredDecision(result,tools).toolCalls.length,1)})
