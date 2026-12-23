import { targetSchema, conditionsSchema, taskSchema, musicQuerySchema } from '../../music/catalog/music-request.mjs'

export const TOOL_PARAMETERS = {
  search_memory: {
    type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false,
  },
  search_music: {
    type: 'object', properties: { query: { type: 'string' }, excludeCurrentTrack: { type: 'boolean' }, target: targetSchema, task: taskSchema, musicQuery: musicQuerySchema },
    required: ['query'], additionalProperties: false,
  },
  recommend_music: {
    type: 'object', properties: { query: { type: 'string' }, excludeCurrentTrack: { type: 'boolean' }, continueSelection: { type: 'boolean' }, authorizationSource: { type: 'string', enum: ['CURRENT_TURN', 'ACCEPTED_PROPOSAL'] }, conditions: conditionsSchema, task: taskSchema, musicQuery: musicQuerySchema },
    required: ['query'], additionalProperties: false,
  },
  playback_control: {
    type: 'object', properties: {
      command: { type: 'string', enum: ['PAUSE', 'RESUME', 'NEXT', 'PREVIOUS'] },
    }, required: ['command'], additionalProperties: false,
  },
  record_music_feedback: { type: 'object', properties: { reference: { type: 'string', enum: ['CURRENT_TRACK','DISCUSSION_TRACK','LAST_RECOMMENDATION'] }, stance: { type: 'string', enum: ['LIKE','DISLIKE','SKIP'] }, scope: { type: 'string', enum: ['SESSION','LONG_TERM'] }, response: { type: 'string' } }, required: ['reference','stance','scope','response'], additionalProperties: false },
  propose_music: {
    type: 'object', properties: {
      query: { type: 'string' }, response: { type: 'string' }, conditions: conditionsSchema,
    }, required: ['query', 'response'], additionalProperties: false,
  },
}
export const COMPACT_MUSIC_TOOL_PARAMETERS = {
  search_music: {
    type: 'object', properties: { musicQuery: musicQuerySchema.anyOf[0] }, required: ['musicQuery'], additionalProperties: false,
  },
  recommend_music: {
    type: 'object', properties: {
      musicQuery: musicQuerySchema.anyOf[0],
      continueSelection: { type: 'boolean' },
      authorizationSource: { type: 'string', enum: ['CURRENT_TURN', 'ACCEPTED_PROPOSAL'] },
    }, required: ['musicQuery', 'continueSelection', 'authorizationSource'], additionalProperties: false,
  },
}
// Model-facing contract: optional user constraints, not internal query defaults.
export const PLAY_PARAMETERS = { type: 'object', properties: {
  title: { type: 'string' }, artist: { type: 'string' }, album: { type: 'string' }, version: { type: 'string' },
  playlistName: { type: 'string' }, libraryOnly: { type: 'boolean' },
  releaseFrom: { type: 'string' }, releaseTo: { type: 'string' }, latest: { type: 'boolean' },
  excludeVersion: { type: 'string', enum: ['LIVE','STUDIO','REMASTER'] },
  ...Object.fromEntries(['bpm','energy','danceability','valence','acousticness','instrumentalness'].map(key => [key, { type: 'number' }])),
  excludeCurrentTrack: { type: 'boolean' }, continueSelection: { type: 'boolean' }, acceptProposal: { type: 'boolean' },
}, additionalProperties: false }

export function adaptPlayMusic(args, state) {
  // 歌名证据门：title 必须出现在用户原话、历史或当前/讨论歌曲中。
  // 模型凭印象编造的歌名（如把“出新歌了”编成具体标题）直接丢弃，
  // 退化为按歌手选歌；提到新歌/最新时转为 latest 排序。
  const evidenceText = [state.userMessage, ...(state.conversationHistory ?? []).map((m) => m.content),
    state.currentTrack?.title, state.conversationFocus?.title].filter(Boolean).join('\n')
  const title = args.title?.trim()
  if (title && !evidenceText.includes(title)) {
    args = { ...args, title: undefined, latest: args.latest || /新歌|最新|最近出/u.test(state.userMessage) }
  }
  const entity = Object.fromEntries(['title','artist','album','version'].map(key => [key, args[key]?.trim() || null]))
  const name = entity.title && !args.acceptProposal && !args.continueSelection ? 'search_music' : 'recommend_music'
  const filters = []
  if (args.releaseFrom || args.releaseTo) filters.push({ field: 'RELEASE_DATE', operator: 'BETWEEN', value: [args.releaseFrom ?? '0001-01-01', args.releaseTo ?? '9999-12-31'] })
  if (args.excludeVersion) filters.push({ field: 'VERSION', operator: 'NEQ', value: args.excludeVersion })
  const preferences = Object.fromEntries(['bpm','energy','danceability','valence','acousticness','instrumentalness'].map(key => [key, args[key] ?? null]))
  const musicQuery = { entity, scope: { type: args.playlistName ? 'PLAYLIST' : args.libraryOnly ? 'USER_LIBRARY' : 'ALL_ACCESSIBLE', playlistId: null, playlistName: args.playlistName ?? null }, filters, preferences, sort: args.latest ? [{field:'RELEASE_DATE',direction:'DESC'}] : [], exclusions: {uris:[]}, limit: entity.title ? 1 : 5 } // 委托选歌一次产出队列（首播+续播），指定歌曲只放一首
  const query = Object.values(entity).filter(Boolean).join(' ') || state.userMessage.trim()
  const common = { query, excludeCurrentTrack: args.excludeCurrentTrack === true, task: null, musicQuery }
  return { name, arguments: name === 'search_music' ? {...common, target: entity} : {...common, conditions: {target: entity, features: preferences}, continueSelection: args.continueSelection === true, authorizationSource: args.acceptProposal ? 'ACCEPTED_PROPOSAL' : 'CURRENT_TURN', musicQuery: args.acceptProposal ? null : musicQuery} }
}

// Tool 名称白名单与 JSON Schema 是两种职责。get_track_insight 的 Schema 由实际
// Provider/Evidence 能力动态生成，因此只进入名称白名单，不再保留第二份静态 Schema。
export const KNOWN_TOOL_NAMES = new Set([...Object.keys(TOOL_PARAMETERS), 'get_track_insight', 'play_music'])

