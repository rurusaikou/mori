/** Playback-controller regression: run the real TypeScript implementation with
 * in-memory provider/storage mocks; no Spotify account or network is required.
 * Uses the project devDependency typescript to transpile without a build step.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
let typescript
try { typescript = require('typescript') } catch { /* dependencies may not be installed in the offline audit */ }
const source = fileURLToPath(new URL('../../../../extension/src/music/playback/music-controller.ts', import.meta.url))

function controllerHarness() {
  const snapshot = (uri = null, isPlaying = false) => ({ status: uri ? 'playing' : 'none', track: uri ? { uri, title: uri, artist: 'artist' } : null, isPlaying, availability: 'ready', previousTrack: null })
  const callbacks = []
  let remote = snapshot()
  const storage = { setNavigationQueue: async () => {}, setPlayback: async () => {}, getPlayback: async () => null, getToken: async () => 'token', getNavigationQueue: async () => [] }
  const mockModules = {
    '../../providers/spotify/spotify-provider': { SpotifyMusicProvider: class {} },
    '@mori/domain': { INITIAL_PLAYBACK_STATE: snapshot() },
    '../../shared/tab-messaging': { broadcastTabMessage: async () => {} },
    '../../storage/extension-storage': { extensionStorage: storage },
    '../../background/logger': { logInfo: () => {} },
  }
  const compiled = typescript.transpileModule(readFileSync(source, 'utf8'), { compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 } }).outputText
  const module = { exports: {} }
  const evaluate = new Function('require', 'module', 'exports', 'setTimeout', compiled)
  evaluate((name) => { if (!mockModules[name]) throw Error(`Unexpected module ${name}`); return mockModules[name] }, module, module.exports, (fn, delay) => { if (delay <= 400) return globalThis.setTimeout(fn, 0); callbacks.push(fn); return 0 })
  const controller = new module.exports.MusicController()
  controller.provider = {
    playUri: async (uri) => { remote = snapshot(uri, true) },
    getPlaybackState: async () => remote,
  }
  return { controller, callbacks, snapshot, setRemote: (next) => { remote = next }, getRemote: () => remote }
}

test('new request does not accept earlier track observation as its confirmation', { skip: !typescript && 'TypeScript dev dependency unavailable' }, async () => {
  const { controller, snapshot } = controllerHarness()
  await controller.playUri('spotify:track:a', undefined, snapshot('spotify:track:a').track)
  await controller.handleHostEvent({ type: 'state', track: { uri: 'spotify:track:a', name: 'A', artists: [{ name: 'Singer' }] }, paused: false, duration: 100, position: 10 })
  assert.equal((await controller.confirmPlaybackObservation('spotify:track:a', 1))?.track?.uri, 'spotify:track:a')
  await controller.playUri('spotify:track:b', undefined, snapshot('spotify:track:b').track)
  const superseded = await controller.confirmPlaybackObservation('spotify:track:a', 1)
  assert.notEqual(superseded?.track?.uri, 'spotify:track:a')
  await controller.handleHostEvent({ type: 'state', track: { uri: 'spotify:track:a', name: 'A', artists: [{ name: 'Singer' }] }, paused: false, duration: 100, position: 10 })
  assert.equal(controller.state.track.uri, 'spotify:track:b')
})

test('in-flight provider refresh from an earlier request cannot replace newer playback target', { skip: !typescript && 'TypeScript dev dependency unavailable' }, async () => {
  const { controller, callbacks, snapshot } = controllerHarness()
  await controller.playUri('spotify:track:a', undefined, snapshot('spotify:track:a').track)
  const refreshA = callbacks.shift()
  let releaseRead
  const deferred = new Promise((resolve) => { releaseRead = resolve })
  controller.provider.getPlaybackState = () => deferred
  const oldRefresh = refreshA()
  await controller.playUri('spotify:track:b', undefined, snapshot('spotify:track:b').track)
  releaseRead(snapshot('spotify:track:a', true))
  await oldRefresh
  assert.equal(controller.state.track?.uri, 'spotify:track:b')
})
