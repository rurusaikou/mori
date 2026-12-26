/**
 * Router 规则直达（迁移第 5 步，已拍板三类全做）：
 * 播放控制、明确搜歌、待确认提议答复——高置信短句零 LLM 直接生成计划。
 * 防误命中写死：带心情/场景/年代/风格等条件词、疑问、否定、长句一律不命中，
 * 落回 companion 由模型理解。每条规则有正反例测试（router-rules.test.mjs）。
 */

const CONDITION_WORDS = /适合|心情|下雨|雨天|晴天|夜晚|深夜|早上|年代|风格|轻快|安静|吵|随便|推荐|类似|像|感觉|氛围|工作|学习|运动|睡|开车|难过|开心|累|烦/u
const CONTROL_RULES = [
  ['PAUSE', /^(暂停|停一下|先停|停|停了吧|不想听了|不听了|别放了|关掉|pause|stop)[。！!？?]?$/iu],
  ['RESUME', /^(继续播放|继续|接着放|恢复播放|播放|resume|play)[。！!？?]?$/iu],
  ['NEXT', /^(下一首|切歌|换一首|next)[。！!？?]?$/iu],
  ['PREVIOUS', /^(上一首|前一首|previous|prev)[。！!？?]?$/iu],
]
const PROPOSAL_YES = /^(好|好的|嗯|嗯嗯|可以|行|就这个|就它了|放吧|来吧|听这个|ok|yes)[。！!？?]?$/iu
const PROPOSAL_NO = /^(不用|不要|算了|先不|不听了|no)[。！!？?]?$/iu

export function routeByRules(input) {
  const message = String(input?.userMessage ?? '').trim()
  if (!message || message.length > 40) return null
  const pendingProposal = input?.conversationState?.pendingProposal ?? null

  if (pendingProposal && PROPOSAL_YES.test(message)) {
    return {
      kind: 'proposal_accept',
      action: {
        type: 'music_request', intent: 'RECOMMEND', query: pendingProposal.query ?? '',
        excludeUris: [], ...(pendingProposal.conditions ? { conditions: pendingProposal.conditions } : {}),
      },
      finalResponse: '好，就放这个。',
      clearProposal: true,
    }
  }
  if (pendingProposal && PROPOSAL_NO.test(message)) {
    return { kind: 'proposal_reject', action: null, finalResponse: '好，那先不放。', clearProposal: true }
  }

  for (const [command, pattern] of CONTROL_RULES) {
    if (pattern.test(message)) {
      // 没有当前曲目时控制无意义，落回 companion 解释。
      if (!input?.currentTrack && !input?.playbackState?.currentTrack) return null
      return {
        kind: 'playback_control',
        action: { type: 'playback_control', command },
        finalResponse: {
          PAUSE: '好，我先试着暂停，等播放器确认一下。',
          RESUME: '好，我先试着继续播放，等播放器确认一下。',
          NEXT: '好，我先试着切到下一首，等播放器确认一下。',
          PREVIOUS: '好，我先试着回到上一首，等播放器确认一下。',
        }[command],
      }
    }
  }

  const search = explicitSearchQuery(message)
  if (search) {
    return {
      kind: 'explicit_search',
      action: { type: 'music_request', intent: 'SEARCH', query: search, excludeUris: [] },
      finalResponse: '我先把这个选歌请求交给播放器，等实际找到后再告诉你具体是哪一首。',
    }
  }
  return null
}

// 只有复核丢失的点播时才有已知歌名可供比对。普通路由仍要求明确的书名号。
export function explicitSearchQuery(message, knownTitle = null) {
  if (/[?？]$/u.test(message)) return null
  // 《歌名》和“歌手 的 歌名”是明确指定，条件词检查只用于无标题的模糊请求，
  // 避免《晴天》这类标题本身含场景词被误杀。
  const candidate = knownTitle && message.endsWith(knownTitle)
    ? message.slice(0, -knownTitle.length) + '《' + knownTitle + '》'
    : message
  const titled = candidate.match(/^(?:播放|放|听|来一首|放一首|我想听|我要听)\s*《([^》]{1,60})》[。！!]?$/u)
  if (titled) return titled[1].trim()
  const byArtist = message.match(/^(?:播放|放|听|我想听|我要听)\s*(.{1,30}?)\s*的\s*(.{1,40}?)[。！!]?$/u)
  if (byArtist && !/歌|音乐|曲子$/u.test(byArtist[2])) return `${byArtist[1].trim()} ${byArtist[2].trim()}`
  const plain = message.match(/^(?:播放|放一首|来一首)\s+(.{2,40}?)[。！!]?$/u)
  if (plain && !CONDITION_WORDS.test(plain[1])) return plain[1].trim()
  return null
}
