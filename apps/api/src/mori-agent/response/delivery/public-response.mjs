import { stripLegacyMusicDisclaimer } from '../validation/response-quality.mjs'
import { containsProtocolOutput } from '../validation/public-protocol.mjs'
export function safePublicReply(text) {
  text = stripLegacyMusicDisclaimer(text)
  if (containsProtocolOutput(text)) return '刚才没能完成你的请求。'
  if (['[音乐上下文快照', '【历史音乐事实】', '【当前运行环境】', '【相关记忆', '【动作执行事实】'].some((marker) => text.includes(marker))) return '刚才的回复没有整理好。我们继续聊音乐吧。'
  return text
}

export function emitVerifiedText(callback, chunks, text) {
  if (!callback) return
  if (chunks.length && chunks.join('') === text) return
  if (chunks.length) callback({ type: 'reset' })
  if (text) callback({ type: 'delta', text })
}
