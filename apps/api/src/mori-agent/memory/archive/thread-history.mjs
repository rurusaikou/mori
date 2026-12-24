import { Annotation, END, MemorySaver, START, StateGraph } from '@langchain/langgraph'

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
  })
  const graph = new StateGraph(channels)
    .addNode('commit', () => ({})).addEdge(START, 'commit').addEdge('commit', END)
    .compile({ checkpointer })
  const writes = new Map()
  const config = key => ({ configurable: { thread_id: key }, durability: 'sync' })
  return {
    async read(key) {
      await writes.get(key)
      return (await graph.getState(config(key))).values.history
    },
    async save(key, user, reply, at, seed = []) {
      // 同一进程内按完成顺序串行提交，避免两次追加从同一个旧快照分叉。
      const next = (writes.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
        // 初次迁移只接收历史文本，不允许客户端把动作、身份或回调写进快照。
        const initial = seed.length && !(await graph.getState(config(key))).values.history
          ? seed.slice(-12).map(({ role, content }) => ({ role, content, at: null })) : []
        await graph.invoke({ history: [
          ...initial,
          { role: 'user', content: user, at },
          { role: 'assistant', content: reply, at: new Date().toISOString() },
        ] }, config(key))
        // 归档层保存原文，工作记忆不需要保留每个中间 checkpoint。
        await checkpointer.prune?.([key], { strategy: 'keep_latest' })
      })
      writes.set(key, next)
      try { await next } finally { if (writes.get(key) === next) writes.delete(key) }
    },
  }
}
