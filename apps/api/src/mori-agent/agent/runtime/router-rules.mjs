// 快捷路径只选择动作候选。权限、提议有效性、排除项和客户端参数由公共 Tool 节点处理。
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
  // 只给已有控制与确认短句折叠重复强调。点歌、上下文和授权证据仍使用原文。
  const shortMessage = message.replace(/[！!]{2,}$/u, '！')
  const pendingProposal = input?.conversationState?.pendingProposal ?? null

  if (pendingProposal && PROPOSAL_YES.test(shortMessage)) {
    return {
      kind: 'proposal_accept', matchedRule: 'proposal_yes',
      action: { type: 'music_request', intent: 'RECOMMEND', query: pendingProposal.query ?? '' },
    }
  }
  if (pendingProposal && PROPOSAL_NO.test(shortMessage)) {
    return { kind: 'proposal_reject', matchedRule: 'proposal_no', action: null, finalResponse: '好，那先不放。' }
  }

  for (const [command, pattern] of CONTROL_RULES) {
    if (pattern.test(shortMessage)) {
      // 没有当前曲目时控制无意义，落回 companion 解释。
      if (!input?.currentTrack && !input?.playbackState?.currentTrack) return null
      return {
        kind: 'playback_control', matchedRule: `playback_control_${command.toLowerCase()}`,
        action: { type: 'playback_control', command },
      }
    }
  }

  const search = explicitSearchTarget(message)
  if (search) {
    // matchedRule 只供日志归因，不能混进下发给客户端的 action 参数。
    const { matchedRule, ...searchAction } = search
    return {
      kind: 'explicit_search', matchedRule,
      action: { type: 'music_request', intent: 'SEARCH', ...searchAction },
    }
  }
  return null
}

// 复核丢失的点播只需要文本；快捷路径还要把已有的歌手和歌名分别交给目录匹配。
export function explicitSearchQuery(message, knownTitle = null) {
  return explicitSearchTarget(message, knownTitle)?.query ?? null
}

function explicitSearchTarget(message, knownTitle = null) {
  if (/[?？]$/u.test(message)) return null
  // 《歌名》和“歌手 的 歌名”是明确指定，条件词检查只用于无标题的模糊请求，
  // 避免《晴天》这类标题本身含场景词被误杀。
  const candidate = knownTitle && message.endsWith(knownTitle)
    ? message.slice(0, -knownTitle.length) + '《' + knownTitle + '》'
    : message
  const titled = candidate.match(/^(?:播放|放|听|来一首|放一首|我想听|我要听)\s*《([^》]{1,60})》[。！!]?$/u)
  if (titled) return { query: titled[1].trim(), target: { title: titled[1].trim() }, matchedRule: 'explicit_search_titled' }
  const byArtist = message.match(/^(?:播放|放|听|我想听|我要听)\s*(.{1,30}?)\s*的\s*(.{1,40}?)[。！!]?$/u)
  if (byArtist && !/歌|音乐|曲子$/u.test(byArtist[2])) {
    const artist = byArtist[1].trim()
    const work = byArtist[2].trim()
    const title = work.startsWith('《') && work.endsWith('》') ? work.slice(1, -1).trim() : work
    return { query: `${artist} ${work}`, target: { artist, title }, matchedRule: 'explicit_search_artist_title' }
  }
  const plain = message.match(/^(?:播放|放一首|来一首)\s+(.{2,40}?)[。！!]?$/u)
  if (plain && !CONDITION_WORDS.test(plain[1])) return { query: plain[1].trim(), matchedRule: 'explicit_search_plain' }
  return null
}

// M1 scope 信号实现在 session-constraints（memory Gate 也要复用同一纯函数，
// 而 memory 不能 import agent/runtime）；router 层转导出保持调用点不变。
export { detectSessionScopeSignal } from '../state/session-constraints.mjs'
