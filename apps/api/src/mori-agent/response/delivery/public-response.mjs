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
  // 最后一个没有句号的片段通常仍在缓冲区。只补尾巴，避免清屏重播已读内容。
  const visible = chunks.join('')
  const append = text.startsWith(visible)
  if (!append) callback({ type: 'reset' })
  const remaining = append ? text.slice(visible.length) : text
  if (remaining) callback({ type: 'delta', text: remaining })
}
