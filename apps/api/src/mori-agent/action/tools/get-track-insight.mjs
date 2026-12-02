/**
 * 读取型音乐 Tool：显式实体查询走确定性的 Music Knowledge Lookup；没有查询参数时继续
 * 兼容现有 targetTrack Song Understanding。Lookup 内部不调用 LLM，主链最多两次模型调用。
 */
export function createGetTrackInsightTool(context, songUnderstandingAgent, musicKnowledgeLookup, { readSongEvidence = false } = {}) {
  return {
    name: 'get_track_insight',
    description: '查询明确歌手、歌曲或专辑的事实与背景；用户质疑既有音乐事实时设置 refresh=true 重新核实。没有明确实体参数时只分析本轮已解析歌曲。只能使用 Tool 返回的事实和内容，不得凭模型记忆补充歌名、专辑、年份、歌词或创作故事',
    async execute(args = {}) {
      if (args.entity) {
        if (!musicKnowledgeLookup) return { available: false, reason: '音乐知识查询尚未配置' }
        return { available: true, knowledge: await musicKnowledgeLookup(args) }
      }
      if (!context?.targetTrack) return { available: false, reason: '没有解析到目标歌曲', resolution: context?.trackResolution ?? null }
      if (!songUnderstandingAgent) return { available: false, reason: '歌曲理解能力尚未配置', resolution: context?.trackResolution ?? null }
      if (readSongEvidence) {
        if (!songUnderstandingAgent.readEvidence) return { available: false, reason: '没有可直接读取的歌曲证据', track: context.targetTrack }
        const evidence = await songUnderstandingAgent.readEvidence(context.targetTrack)
        if (![evidence.soundEvidence, evidence.licensedLyricsInsight, evidence.creditsEvidence, evidence.receptionEvidence].some(Boolean)) return { available: false, reason: '没有可用的歌曲分析证据', track: context.targetTrack }
        return { available: true, track: context.targetTrack, evidence, resolution: context.trackResolution }
      }
      return { available: true, track: context.targetTrack, insight: await songUnderstandingAgent.analyze(context.targetTrack), resolution: context.trackResolution }
    },
  }
}
