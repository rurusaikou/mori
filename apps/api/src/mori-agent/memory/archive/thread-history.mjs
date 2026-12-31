import { Annotation, END, MemorySaver, START, StateGraph } from '@langchain/langgraph'
import { normalizeSessionConstraints } from '../../agent/state/session-constraints.mjs'

// 只给已完成的交流做 checkpoint。执行图含工具参数、回调和待执行动作，恢复它会重放副作用。
function append(previous, turns) {
  const history = [...previous.history, ...turns]
  if (history.length <= 40) return { ...previous, history }
  // 只摘录用户原话，避免把助手猜测压成长期事实。
  const excerpts = history.splice(0, history.length - 24)
    .filter(turn => turn.role === 'user').map(turn => turn.content.slice(0, 80))
  return { history, summary: [previous.summary, ...excerpts].filter(Boolean).join(' / ').slice(-600) }
}

export function createThreadHistory(checkpointer = new MemorySaver()) {
  const channels = Annotation.Root({
    history: Annotation({ reducer: append, default: () => ({ history: [], summary: '' }) }),
    lastPlayback: Annotation(),
    pendingProposal: Annotation(),
    sessionConstraints: Annotation(),
  })
  const graph = new StateGraph(channels)
    .addNode('commit', () => ({})).addEdge(START, 'commit').addEdge('commit', END)
    .compile({ checkpointer })
  const writes = new Map()
  const config = key => ({ configurable: { thread_id: key }, durability: 'sync' })
  // 对同一 thread 的提议消费与终态追加排队，防止从同一份旧快照各写一次。
  async function enqueue(key, update) {
    const next = (writes.get(key) ?? Promise.resolve()).catch(() => {}).then(update)
    writes.set(key, next)
    try { return await next } finally { if (writes.get(key) === next) writes.delete(key) }
  }
  return {
    async read(key) {
      await writes.get(key)
      const snapshot = await graph.getState(config(key))
      const { history, lastPlayback, pendingProposal, sessionConstraints } = snapshot.values
      return history && { ...history, lastPlayback, pendingProposal, sessionConstraints,
        ...(pendingProposal ? { proposalVersion: snapshot.config.configurable.checkpoint_id } : {}) }
    },
    consumeProposal(key, version) {
      return enqueue(key, async () => {
        const current = await graph.getState(config(key))
        if (!current.values.pendingProposal || current.config.configurable.checkpoint_id !== version) return false
        // 先消费提议，避免等待播放器回写时被再次确认。此处绝不写入计划文案。
        await graph.invoke({ pendingProposal: null }, config(key))
        return true
      })
    },
    save(key, user, reply, at, seed = [], playback = null, pendingProposal = null, musicAction = null, sessionConstraints = undefined) {
      return enqueue(key, async () => {
        // 初次迁移只接收历史文本，不允许客户端把动作、身份或回调写进快照。
        const previous = seed.length || musicAction ? (await graph.getState(config(key))).values.history : null
        // 离线补报只归档。较老的动作不能挤到新对话末尾或撤销更新的待确认提议。
        if (musicAction && previous?.history.findLast(turn => turn.role === 'user')?.at > at) return
        const initial = seed.length && !previous
          ? seed.slice(-12).map(({ role, content }) => ({ role, content, at: null })) : []
        // 旧观察只用于解释当时的发言，不能替代下一轮的实时播放器状态。
        const track = playback?.currentTrack ?? playback?.track
        const lastPlayback = playback ? {
          status: playback.status ?? (playback.isPlaying ? 'playing' : track ? 'paused' : 'none'),
          track: track ? { uri: track.uri, title: track.title, artist: track.artist } : null,
        } : null
        // sessionConstraints 三态：undefined 保持旧值（不进 update）、null 清除、
        // 对象更新。缺省写 null 会像 pendingProposal 旧坑一样误清持续约束。
        await graph.invoke({ lastPlayback, pendingProposal,
          ...(sessionConstraints === undefined ? {} : { sessionConstraints: sessionConstraints === null ? null : normalizeSessionConstraints(sessionConstraints) }),
          history: [
          ...initial,
          { role: 'user', content: user, at },
          { role: 'assistant', content: reply, at: new Date().toISOString(), ...(musicAction ? { musicAction } : {}) },
        ] }, config(key))
        // 归档层保存原文，工作记忆不需要保留每个中间 checkpoint。
        await checkpointer.prune?.([key], { strategy: 'keep_latest' })
      })
    },
  }
}
