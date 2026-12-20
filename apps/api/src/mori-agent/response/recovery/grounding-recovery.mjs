import { musicFactIssue } from '../validation/response-quality.mjs'
import { deterministicKnowledgeResponse } from './knowledge-response.mjs'

// Only recover an entity explicitly supplied by the user or observed player.
// Never search a title invented by the rejected response, or replay an action.
export async function recoverMusicGrounding({ issue, state, lookup, onLookup = () => {} }) {
  if (!issue || typeof lookup !== 'function' || lookup.availability?.available === false) return null
  const title = [...String(state.userMessage ?? '').matchAll(/《([^》]+)》/gu)].map(m => m[1])
  const current = state.playbackState?.currentTrack
  const name = title.length === 1 ? title[0] : title.length === 0 && current?.title && String(state.userMessage).includes(current.title) ? current.title : null
  if (!name || (issue.titles?.length && !issue.titles.includes(name))) return null
  const entity = { type: 'track', name, ...(current?.title === name && current.artist ? { artist: current.artist } : {}) }
  try {
    onLookup()
    const knowledge = await lookup({ entity, aspect: 'facts' })
    if (!knowledge.requestedFact?.supported) return deterministicKnowledgeResponse(knowledge, null)
    // Render only typed facts from the retrieved entity; do not reuse rejected prose.
    const facts = (knowledge.facts ?? []).filter(f => ['performed_by', 'release_date', 'composed_by', 'lyrics_by'].includes(f.predicate))
    const labels = { performed_by: '演唱者', release_date: '发行时间', composed_by: '作曲', lyrics_by: '作词' }
    if (!facts.length) return null
    const response = `我查到《${knowledge.entity.name}》的资料：${facts.map(f => `${labels[f.predicate]}：${f.value}`).join('；')}。`
    const evidenceState = { ...state, toolResult: { observations: [{ observation: { result: { knowledge } } }] } }
    return musicFactIssue(response, evidenceState) ? null : response
  } catch { return null }
}
