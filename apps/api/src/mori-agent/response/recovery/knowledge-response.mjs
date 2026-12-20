export function deterministicKnowledgeResponse(knowledge, playbackState) {
  const current = playbackState?.currentTrack
  const playbackFact = current?.title
    ? `当前播放器显示的是${current.artist ? `${current.artist}的` : ''}《${current.title}》。`
    : ''
  if (typeof knowledge?.responseConstraint === 'string' && knowledge.responseConstraint.trim()) {
    return [playbackFact, knowledge.responseConstraint.trim()].filter(Boolean).join('')
  }
  if (knowledge?.outcome === 'ambiguous') return `${playbackFact}我查到多个可能对应的扩展资料，现在还不能唯一确定。`
  if (knowledge?.outcome === 'not_found') return `${playbackFact}我在当前可用资料里没有查到对应扩展信息，但这不能证明它不存在。`
  return `${playbackFact}这部分扩展音乐资料目前不可用，我先不凭印象补充。`
}

