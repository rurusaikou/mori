/**
 * 只根据 Extension 已确认的执行事实生成完成文案。这里故意不调用 LLM：
 * 客户端动作结果必须与用户看到的文案一致，不能再让模型改写播放事实。
 */
export function completedActionResponse(action, track, execution = /** @type {any} */ (null)) {
  if (action.type === 'music_request') {
    if (!track && execution?.queryResult?.satisfaction === 'UNVERIFIABLE') return '找到了可能相关的歌曲，但现有目录缺少必要资料，暂时不能确认它满足你的条件，所以没有播放。'
    if (!track && execution?.queryResult?.satisfaction === 'PARTIALLY_SATISFIED') return '当前候选只满足了部分条件，我先不擅自播放。'
    if (!track) return action.intent === 'SEARCH'
      ? '这次没有找到你想听的歌曲。'
      : '这次没有找到合适且可播放的歌曲。'
    return action.intent === 'RECOMMEND'
      ? `给你选了《${track.title}》— ${track.artist}，现在开始播放。`
      : `找到了《${track.title}》— ${track.artist}，现在开始播放。`
  }
  if (action.command === 'PAUSE') return '好，先停在这里。'
  if (action.command === 'RESUME') return track ? `好，继续听《${track.title}》。` : '好，继续听。'
  if (action.command === 'NEXT') return track ? `切好了，现在是《${track.title}》— ${track.artist}。` : '切到下一首了。'
  if (action.command === 'PREVIOUS') return track ? `回到《${track.title}》— ${track.artist}了。` : '回到上一首了。'
  return '这次播放操作已经完成。'
}

/** Natural wording stays bounded by terminal facts; it never upgrades failure into success. */
export function failedActionResponse(action, execution) {
  if (execution.outcome === 'CANCELLED') return '好，这次先不动播放器。'
  if (execution.outcome === 'TIMEOUT') {
    if (action.type === 'playback_control') return '播放器这次没有及时确认，我先不说它已经完成了。'
    return execution.selectedTrack ? `找到了《${execution.selectedTrack.title}》— ${execution.selectedTrack.artist}，但播放器还没有确认开始播放。` : '这次没有等到播放器确认，先以你现在看到的播放状态为准。'
  }
  if (action.type === 'music_request') {
    if (execution.failedStage === 'LIBRARY_ACCESS') return '这次没能读取你的音乐库，所以还没有开始找歌。'
    if (execution.failedStage === 'CATALOG_SEARCH') return '你的音乐库里没有匹配到，继续查询 Spotify 时出了问题。'
    if (execution.failedStage === 'TRACK_SELECTION') return '找到了候选范围，但这次没能确定一首符合条件的歌。'
    if (execution.failedStage === 'PLAYBACK_REQUEST' && execution.selectedTrack) return `找到了《${execution.selectedTrack.title}》— ${execution.selectedTrack.artist}，但播放请求没有成功。`
    if (execution.failedStage === 'PLAYBACK_CONFIRMATION' && execution.selectedTrack) return `已经选中《${execution.selectedTrack.title}》— ${execution.selectedTrack.artist}，但播放器没有确认开始播放。`
    return action.intent === 'SEARCH'
      ? '这次没能完成搜索和播放，先不把播放器里的歌曲算作搜索结果。'
      : '这次没能把推荐真正播放出来，先以播放器现在的状态为准。'
  }
  return '这次播放器没有完成操作，先以它现在的状态为准。'
}
