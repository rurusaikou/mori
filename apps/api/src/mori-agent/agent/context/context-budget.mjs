export const DEFAULT_CONTEXT_BUDGET = Object.freeze({
  personaChars: 4_000,
  runtimeChars: 1_600,
  // Phase 4 分段预算：外部知识从 runtime 拆出独立限额，当前事实
  // 不被知识文本挤掉；总量与拆分前同量级。
  knowledgeChars: 1_200,
  memoryChars: 3_200,
  instructionsChars: 900,
  historyChars: 7_200,
  historyBytes: 7_200,
  perMessageChars: 1_200,
  latestMessageChars: 4_000,
})

/** Phase 4：Requirement 分段预算覆盖。persona/instructions 是系统
 * 规则层，永不因任务收紧（冲突优先级最高）；只收紧记忆/知识/历史。 */
export function budgetForRequirement(requirement, base = DEFAULT_CONTEXT_BUDGET) {
  if (!requirement?.budget) return base
  return {
    ...base,
    ...(Number.isFinite(requirement.budget.memoryChars) ? { memoryChars: requirement.budget.memoryChars } : {}),
    ...(Number.isFinite(requirement.budget.knowledgeChars) ? { knowledgeChars: requirement.budget.knowledgeChars } : {}),
    ...(Number.isFinite(requirement.budget.historyChars)
      ? { historyChars: requirement.budget.historyChars, historyBytes: requirement.budget.historyChars } : {}),
  }
}

export function clipContextText(value, maxChars, suffix = '\n…（上下文预算截断）') {
  const text = String(value ?? '')
  if (text.length <= maxChars) return text
  const ending = maxChars <= suffix.length ? '' : suffix
  let end = maxChars - ending.length
  // 截断位置不能拆开 emoji 等 UTF-16 代理对。
  if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
  return text.slice(0, end) + ending
}

export function fitHistoryToBudget(messages, budget = DEFAULT_CONTEXT_BUDGET) {
  const selected = []
  let remaining = budget.historyChars
  let bytes = budget.historyBytes ?? DEFAULT_CONTEXT_BUDGET.historyBytes
  for (const message of [...messages].slice(-12).reverse()) {
    if (remaining <= 0) break
    const allowance = Math.min(budget.perMessageChars, remaining)
    // 对字节级分词器，UTF-8 字节数给出正文 token 的保守上界，不含模型消息模板。
    const content = clipContextText(message.content, allowance)
    if (Buffer.byteLength(content) > bytes) {
      let end = 0
      for (const char of content) {
        if (Buffer.byteLength(char) > bytes) break
        bytes -= Buffer.byteLength(char)
        end += char.length
      }
      if (end) selected.push({ ...message, content: content.slice(0, end) })
      break
    }
    bytes -= Buffer.byteLength(content)
    selected.push({ ...message, content })
    remaining -= content.length
  }
  return selected.reverse()
}

export function measureContext(messages) {
  const systemChars = messages.find((message) => message.role === 'system')?.content.length ?? 0
  const historyMessages = messages.filter((message) => message.role !== 'system')
  return {
    systemChars,
    historyChars: historyMessages.slice(0, -1).reduce((sum, message) => sum + message.content.length, 0),
    latestMessageChars: historyMessages.at(-1)?.content.length ?? 0,
    messageCount: messages.length,
  }
}
