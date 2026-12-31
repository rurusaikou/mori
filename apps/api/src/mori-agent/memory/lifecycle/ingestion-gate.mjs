import { detectSessionScopeSignal } from '../../agent/state/session-constraints.mjs'

/**
 * Ingestion Gate（M2）：长期记忆抽取前的确定性入口过滤。
 *
 * 只在整句/分句结构明确是纯指令、纯疑问、纯临时约束时 SKIP；
 * 陈述、混合表达与无法确定的一律放行（PASS / PASS_MIXED），
 * 精确率归抽取器与验证层，不在 Gate 里堆语义规则猜偏好。
 * post-turn 与 consolidation 双通道共享本纯函数，堵一处漏一处等于没堵。
 * 显式反馈的确定性直写分支不经过 Gate（调用方负责）。
 */

export function ingestionGateEnabled(env = process.env) {
  const value = String(env?.MORI_INGESTION_GATE ?? '').trim().toLowerCase()
  return !['off', '0', 'false'].includes(value)
}

const PURE_CONTROL = /^(?:暂停|停一下|先停|停|停了吧|继续播放|继续|接着放|恢复播放|下一首|上一首|前一首|切歌|换一首|换歌|跳过|pause|stop|resume|play|next|previous|prev)$/iu
const TEMPORARY_REFUSAL = /^(?:今天|现在|暂时|这会儿|先)?(?:不想听|不要听|先不听|别放了?|不用放了?).{0,20}$/u
const QUERY = /^(?:为什么|怎么|什么|哪|谁|何时|多少|几)|(?:叫|是|有)什么|为什么|怎么(?:样|回事)|哪(?:首|位|个|里)|谁(?:唱|的歌)|吗$|呢$/u
const PLAY_REQUEST = /^(?:请)?(?:播放|放|来|推荐|搜|找)(?:一首|首|一下|一曲)?\s*(?:《[^》]{1,60}》|.{1,24}的(?:歌|音乐)?|.{1,24}吧)$|^(?:播放|放一首|来一首)\s*.{1,40}$|^(?:随便|随机)?(?:放|来|播)一首(?:歌)?$/u
// 明确偏好/经历动词只作保护：含这类陈述的分句不被疑问/指令结构误拦。
const STATEMENT_MARKER = /喜欢|讨厌|偏爱|爱听|想起|记得|一直|以前|最爱/u

function classifySegment(segment) {
  if (PURE_CONTROL.test(segment)) return { skip: 'pure_playback_control' }
  const scope = detectSessionScopeSignal(segment)
  const statement = STATEMENT_MARKER.test(segment)
  if (scope) {
    return statement
      ? { skip: 'session_constraint', statement: true }
      : { skip: scope.kind === 'clear' ? 'session_constraint_clear' : 'session_constraint' }
  }
  if (TEMPORARY_REFUSAL.test(segment) && !statement) return { skip: 'temporary_refusal' }
  if (QUERY.test(segment)) return statement ? { skip: 'pure_query', statement: true } : { skip: 'pure_query' }
  if (PLAY_REQUEST.test(segment)) {
    return statement ? { skip: 'pure_music_request', statement: true } : { skip: 'pure_music_request' }
  }
  return { statement: true }
}

/**
 * @returns {{ decision: 'SKIP'|'PASS'|'PASS_MIXED', reason: string }}
 */
export function evaluateIngestionGate(message, env = process.env) {
  if (!ingestionGateEnabled(env)) return { decision: 'PASS', reason: 'gate_disabled' }
  const text = String(message ?? '').trim()
  if (!text) return { decision: 'SKIP', reason: 'empty_message' }
  const segments = text
    .split(/[，,。;；!！?？\n]+|但是|不过|但/u)
    .map((segment) => segment.trim().replace(/[。！!？?]+$/u, ''))
    .filter(Boolean)
  if (!segments.length) return { decision: 'SKIP', reason: 'empty_message' }
  const classified = segments.map(classifySegment)
  const hasSkip = classified.some((item) => item.skip)
  const hasStatement = classified.some((item) => item.statement)
  if (hasSkip && hasStatement) return { decision: 'PASS_MIXED', reason: 'mixed_instruction_and_statement' }
  if (hasSkip) return { decision: 'SKIP', reason: classified[0].skip }
  return { decision: 'PASS', reason: 'statement_or_unknown' }
}
