import { logInfo as fileLog } from '../../../logging.mjs'
const logInfo = (category, event, data) => { console.log(`[track_material] ${event}`, JSON.stringify(data)); return fileLog(category, event, data) }
// 歌曲聊天素材预取：切歌后异步拉 LRCLIB 歌词摘录 + 中文维基背景，
// 缓存在进程内，下一轮对话注入 Context。查不到就没有素材，不编造。
const cache = new Map()
const pending = new Map()

export function getTrackMaterial(uri) { return uri ? cache.get(uri) ?? null : null }

export function prefetchTrackMaterial(track, { fetchImpl = fetch } = {}) {
  if (!track?.uri || !track.title) return Promise.resolve(null)
  if (cache.has(track.uri)) return Promise.resolve(cache.get(track.uri))
  if (pending.has(track.uri)) return pending.get(track.uri)
  logInfo('track_material', 'prefetch_started', { uri: track.uri, title: track.title, artist: track.artist ?? null })
  const task = (async () => {
    const records = []
    const entity = { type: 'track', name: track.title, ...(track.artist ? { artist: track.artist } : {}) }
    try {
      const q = new URLSearchParams({ track_name: track.title, artist_name: track.artist ?? '' })
      const res = await fetchImpl(`https://lrclib.net/api/get?${q}`, { signal: AbortSignal.timeout(4000) })
      if (res.ok) {
        const data = await res.json()
        const lines = String(data.plainLyrics ?? '').split('\n').map(s => s.trim()).filter(Boolean)
        if (lines.length) records.push({ lookupId: `material_${track.uri}`, entity, aspect: 'lyrics', facts: [], content: [{ type: 'lyrics_excerpt', text: lines.slice(0, 8).join(' / '), source: 'lrclib' }], providersChecked: ['lrclib'], retrievedAt: new Date().toISOString(), expiresAt: null })
      }
    } catch (error) { logInfo('track_material', 'lyrics_failed', { uri: track.uri, error: String(error?.message ?? error) }) }
    try {
      const q = new URLSearchParams({ q: [track.title, track.artist].filter(Boolean).join(' '), limit: '3' })
      const res = await fetchImpl(`https://zh.wikipedia.org/w/rest.php/v1/search/page?${q}`, { signal: AbortSignal.timeout(4000) })
      if (res.ok) {
        const data = await res.json()
        const page = (data.pages ?? []).find(p => p.title?.includes(track.title) || p.excerpt?.includes(track.title))
        const text = String(page?.excerpt ?? '').replace(/<[^>]+>/g, '').trim()
        if (text) records.push({ lookupId: `material_bg_${track.uri}`, entity, aspect: 'background', facts: [], content: [{ type: 'background', text: text.slice(0, 360), source: 'wikipedia' }], providersChecked: ['wikipedia'], retrievedAt: new Date().toISOString(), expiresAt: null })
      }
    } catch (error) { logInfo('track_material', 'background_failed', { uri: track.uri, error: String(error?.message ?? error) }) }
    logInfo('track_material', 'prefetch_completed', { uri: track.uri, title: track.title, recordCount: records.length, records: records.map(r => ({ aspect: r.aspect, source: r.content[0]?.source, text: r.content[0]?.text })) })
    if (records.length) cache.set(track.uri, records)
    pending.delete(track.uri)
    return records.length ? records : null
  })()
  pending.set(track.uri, task)
  return task
}
