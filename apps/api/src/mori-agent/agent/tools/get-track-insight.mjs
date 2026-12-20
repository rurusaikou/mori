/**
 * 读取型音乐 Tool：显式实体查询走确定性的 Music Knowledge Lookup；没有查询参数时继续
 * 兼容现有 targetTrack Song Understanding。Lookup 内部不调用 LLM，主链最多两次模型调用。
 */
export function createGetTrackInsightTool(context, songUnderstandingAgent, musicKnowledgeLookup, { trackInsightMode = 'legacy', entityLookupAvailable = typeof musicKnowledgeLookup === 'function' && musicKnowledgeLookup?.availability?.available !== false } = {}) {
  const supportedAspects = musicKnowledgeLookup?.availability?.supportedAspects ?? ['facts', 'background']
  return {
    name: 'get_track_insight',
    description: entityLookupAvailable
      ? `获取 Context 尚未提供的扩展音乐知识。当前已支持：${supportedAspects.join('、')}。仅询问当前/上一首的歌名、歌手或播放状态时不要调用；不得请求未支持的知识范围或凭模型记忆补充。`
      : '读取当前目标歌曲已经取得的证据层；不进行外部实体检索，不补造缺失信息。',
    supportsEntityLookup: entityLookupAvailable,
    supportedAspects,
    parameters: entityLookupAvailable ? entityLookupParameters(supportedAspects) : { type: 'object', properties: {}, additionalProperties: false },
    async execute(args = {}) {
      if (args.entity) {
        if (!entityLookupAvailable || !musicKnowledgeLookup) return { available: false, reason: '外部音乐知识查询当前不可用' }
        // available 表示 Tool 能正常提供 Knowledge Result，不表示查询已找到证据；
        // 业务结果必须读取 knowledge.outcome/requestedFact，避免把 unavailable 当成功。
        return { available: true, knowledge: await musicKnowledgeLookup(args) }
      }
      if (!context?.targetTrack) return { available: false, reason: '没有解析到目标歌曲', resolution: context?.trackResolution ?? null }
      if (!songUnderstandingAgent) return { available: false, reason: '歌曲理解能力尚未配置', resolution: context?.trackResolution ?? null }
      if (trackInsightMode === 'evidence') {
        if (!songUnderstandingAgent.readEvidence) return { available: false, reason: '没有可直接读取的歌曲证据', track: context.targetTrack }
        const evidence = await songUnderstandingAgent.readEvidence(context.targetTrack)
        if (![evidence.soundEvidence, evidence.licensedLyricsInsight, evidence.creditsEvidence, evidence.receptionEvidence].some(Boolean)) return { available: false, reason: '没有可用的歌曲分析证据', track: context.targetTrack }
        return { available: true, track: context.targetTrack, evidence, resolution: context.trackResolution }
      }
      return { available: true, track: context.targetTrack, insight: await songUnderstandingAgent.analyze(context.targetTrack), resolution: context.trackResolution }
    },
  }
}

function entityLookupParameters(supportedAspects) {
  return {
    type: 'object',
    properties: {
      entity: {
        type: 'object', properties: {
          type: { type: 'string', enum: ['artist', 'track', 'album'] }, name: { type: 'string' },
          artist: { type: 'string' }, version: { type: 'string' },
        }, required: ['type', 'name'], additionalProperties: false,
      },
      aspect: { type: 'string', enum: supportedAspects }, refresh: { type: 'boolean' },
    },
    required: ['entity', 'aspect'], additionalProperties: false,
  }
}
