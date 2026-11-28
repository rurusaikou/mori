import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createCachedMusicFeaturesRoute } from '../../src/routes/music-profile.mjs'
async function call(route, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]); req.headers = {}
  const res = { writeHead(status) { this.status = status; return this }, end(body) { this.body = JSON.parse(body); return this } }
  await route(req,res); return res
}
test('feature cache serves only actual cached measurements and omits unknown ISRCs',async()=>{
  const known={isrc:'TWA000000001',energy:.2,bpm:null}
  const route=createCachedMusicFeaturesRoute({get:(id)=>id===known.isrc?known:undefined})
  const result=await call(route,{isrcs:[known.isrc,'TWA000000002',known.isrc]})
  assert.equal(result.status,200)
  assert.deepEqual(result.body.features,{[known.isrc]:known})
  assert.equal((await call(route,{isrcs:['not-isrc']})).status,400)
})
