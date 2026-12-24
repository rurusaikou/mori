/** 构造返回给调试界面的运行 Trace；业务决策契约位于 decision-contract.mjs。 */

export function agentStep(runId, type, data) {
  return { id: `${runId}:${type.toLowerCase()}:${cryptoId()}`, type, timestamp: new Date().toISOString(), data }
}

function cryptoId() { return Math.random().toString(36).slice(2, 9) }
