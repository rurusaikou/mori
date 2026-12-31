/**
 * Phase 5 评估常态化（离线）：`pnpm eval:memory`。
 *
 * 不连模型、不连 DB，跑三层可离线判定的检查：
 * 1. 标注完整性：memory-cases id 唯一、类别齐全、expectedMemory 非空。
 * 2. 纯函数实测：Ingestion Gate 对 ingestion 用例逐条判定；
 *    Session 约束信号+reducer 折叠 session 用例多轮后与标注比对。
 * 3. 评估器自检：合成污染 observation 必须判失败、干净 observation
 *    必须判通过，防评估器本身退化成恒真。
 * dedup 用例依赖 repository 写入路径，离线只验标注，实测在
 * candidate-dedup.test.mjs（假 DB）与真机评估（eval:baseline）。
 * 任一失败 exit 1，输出 JSON 一行汇总 + 失败明细。
 */
import { MEMORY_EVALUATION_CASES, REQUIRED_MEMORY_EVALUATION_CATEGORIES } from './memory-cases.mjs'
import { evaluateMemoryExpectation } from './conversation-evaluator.mjs'
import { evaluateIngestionGate } from '../memory/lifecycle/ingestion-gate.mjs'
import {
  EMPTY_SESSION_CONSTRAINTS, constraintReducer, detectSessionScopeSignal, effectiveConstraints,
} from '../agent/state/session-constraints.mjs'

export function runMemoryEvaluation(cases = MEMORY_EVALUATION_CASES) {
  const failures = []
  const check = (id, passed, issues = []) => { if (!passed) failures.push({ id, issues }) }

  // 1. 标注完整性
  check('annotation:unique-ids', new Set(cases.map((item) => item.id)).size === cases.length)
  const categories = new Set(cases.map((item) => item.category))
  check('annotation:categories', REQUIRED_MEMORY_EVALUATION_CATEGORIES.every((name) => categories.has(name)),
    [`categories=${[...categories].join(',')}`])
  for (const item of cases) {
    check(`annotation:${item.id}`,
      Boolean(item.source && item.severity && item.description
        && Array.isArray(item.turns) && item.turns.length > 0
        && item.expectedMemory && Object.keys(item.expectedMemory).length > 0))
  }

  // 2. 纯函数实测
  let gateTotal = 0, gatePassed = 0, sessionTotal = 0, sessionPassed = 0
  for (const item of cases) {
    if (item.category === 'memory_ingestion' && item.expectedMemory.gateDecision) {
      gateTotal++
      const gate = evaluateIngestionGate(item.turns[0], {})
      const passed = gate.decision === item.expectedMemory.gateDecision
      if (passed) gatePassed++
      check(item.id, passed, [`gateDecision expected ${item.expectedMemory.gateDecision} got ${gate.decision} (${gate.reason})`])
    }
    if (item.category === 'memory_session') {
      sessionTotal++
      let constraints = { ...EMPTY_SESSION_CONSTRAINTS }
      let lastSingleArtist = null
      for (const turn of item.turns) {
        const signal = detectSessionScopeSignal(turn)
        if (signal?.kind === 'single') lastSingleArtist = signal.artist
        constraints = constraintReducer(constraints, signal)
      }
      const observed = {
        constraintsAfter: constraints,
        effectiveConstraints: effectiveConstraints(constraints,
          lastSingleArtist ? { query: { entity: { artist: lastSingleArtist } } } : null),
      }
      const result = evaluateMemoryExpectation(item.expectedMemory, observed)
      if (result.passed) sessionPassed++
      check(item.id, result.passed, result.issues)
    }
  }

  // 3. 评估器自检：污染必须失败、干净必须通过。
  const skipCase = cases.find((item) => item.id === 'ingestion-exclusive-artist-skip')
  if (skipCase) {
    check('evaluator:self-check-clean',
      evaluateMemoryExpectation(skipCase.expectedMemory, { gateDecision: 'SKIP', candidateRecords: [] }).passed)
    check('evaluator:self-check-polluted',
      !evaluateMemoryExpectation(skipCase.expectedMemory, {
        gateDecision: 'PASS',
        candidateRecords: [{ id: 'c1', category: 'preference', status: 'candidate', deduplicated: false, evidenceMessageIds: ['m1'] }],
      }).passed)
  }

  return {
    type: 'memory_evaluation_summary',
    caseCount: cases.length,
    categories: Object.fromEntries([...categories].map((name) => [name, cases.filter((item) => item.category === name).length])),
    gate: { total: gateTotal, passed: gatePassed },
    session: { total: sessionTotal, passed: sessionPassed },
    dedup: { total: cases.filter((item) => item.category === 'memory_dedup').length, offline: 'annotation-only' },
    failures,
    passed: failures.length === 0,
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const summary = runMemoryEvaluation()
  console.log(JSON.stringify(summary, null, 2))
  if (!summary.passed) process.exitCode = 1
}
