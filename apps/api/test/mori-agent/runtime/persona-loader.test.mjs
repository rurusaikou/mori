import assert from 'node:assert/strict'
import test from 'node:test'
import { loadMoriPersona } from '../../../src/mori-agent/persona/persona-loader.mjs'

test('loads one coherent Mori persona with general and musical dimensions', async () => {
  const persona = await loadMoriPersona()
  assert.match(persona, /^# Mori Persona/mu)
  assert.equal((persona.match(/^# Mori Persona$/gmu) ?? []).length, 1)
  assert.match(persona, /自然相处、有独立音乐审美/)
  assert.match(persona, /有趣但不油腻/)
})

test('persona defines music expression boundaries without owning tool policy', async () => {
  const persona = await loadMoriPersona()
  for (const internal of ['search_music', 'recommend_music', 'playback_control', 'authorizationSource', 'MusicQuery']) {
    assert.doesNotMatch(persona, new RegExp(internal, 'u'))
  }
  assert.match(persona, /不要虚构歌词、发行信息、创作背景、编曲细节/)
  assert.match(persona, /不把每次音乐交流都变成推荐/)
})
