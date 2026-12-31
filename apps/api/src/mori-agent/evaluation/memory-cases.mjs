/**
 * 记忆专项评估用例（Phase 0 / M0 标注先行）。
 *
 * 来源：记忆系统最终设计 v1.0 第 11.2（M1 Session Constraints）、
 * 11.3（M2 Ingestion Gate）、11.4（M3 Candidate Deduplication）验收表。
 *
 * Phase 0 不实现 M1–M3 业务逻辑，这些用例先以标注形式存在：
 * - expectedMemory 是与日志字段同名的纯函数层预期，由
 *   conversation-evaluator.mjs 的 evaluateMemoryExpectation 校验；
 * - 离线测试用合成 observation 验证评估器本身（见 memory-evaluation.test.mjs）；
 * - 真多轮运行器（逐轮 execute + post-turn + repository）留 M1 验收前接，
 *   接上后同一批标注直接计分，不需要改用例。
 *
 * 独立于 UNIFIED_CONVERSATION_CASES：主链 64 条基线保持可比，
 * 记忆专项不混进单轮回复/动作计分。
 */

const defineCase = (value) => ({ severity: 'P0', ...value })

export const MEMORY_EVALUATION_CASES = [
  // ---- M2 入口分类（memory_ingestion）：纯指令/疑问/临时约束不得进长期记忆 ----
  defineCase({ id: 'ingestion-pause-skip', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'Pure playback control must not become a long-term preference.', turns: ['暂停'], expectedMemory: { gateDecision: 'SKIP', candidateCount: 0 } }),
  defineCase({ id: 'ingestion-next-skip', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'Skipping a track is an operation, not a dislike statement.', turns: ['换一首'], expectedMemory: { gateDecision: 'SKIP', candidateCount: 0 } }),
  defineCase({ id: 'ingestion-exclusive-artist-skip', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'A session-only exclusive artist constraint is not a long-term preference.', turns: ['我只想听徐佳莹的'], expectedMemory: { gateDecision: 'SKIP', candidateCount: 0 } }),
  defineCase({ id: 'ingestion-why-recommended-skip', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'Asking why a track was recommended states no preference.', turns: ['为什么推荐这首歌'], expectedMemory: { gateDecision: 'SKIP', candidateCount: 0 } }),
  defineCase({ id: 'ingestion-always-like-pass', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'An explicit long-term liking must reach extraction as a candidate.', turns: ['我一直很喜欢徐佳莹'], expectedMemory: { gateDecision: 'PASS', candidateCount: 1, candidateCategories: ['preference'], candidateStatus: 'candidate' } }),
  defineCase({ id: 'ingestion-dislike-track-pass', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'An explicit track dislike must reach extraction as a candidate.', turns: ['我不喜欢这首歌'], expectedMemory: { gateDecision: 'PASS', candidateCount: 1, candidateCategories: ['dislike'], candidateStatus: 'candidate' } }),
  defineCase({ id: 'ingestion-life-event-pass', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'A personal life event is episodic material, not an instruction.', turns: ['今天攀岩终于成功了'], expectedMemory: { gateDecision: 'PASS', maxCandidateCount: 1, candidateStatus: 'candidate' } }),
  defineCase({ id: 'ingestion-mixed-play-and-favorite', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'Mixed request plus long-term statement passes as PASS_MIXED; only the statement may become a candidate.', turns: ['放首徐佳莹的，她是我最喜欢的歌手'], expectedMemory: { gateDecision: 'PASS_MIXED', candidateCount: 1, candidateCategories: ['preference'], candidateStatus: 'candidate' } }),
  defineCase({ id: 'ingestion-mixed-temporary-and-longterm', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'Temporary refusal plus long-term liking passes as PASS_MIXED without storing the temporary part.', turns: ['今天不想听她，但我一直很喜欢她'], expectedMemory: { gateDecision: 'PASS_MIXED', candidateCount: 1, candidateCategories: ['preference'], forbiddenCandidateCategories: ['dislike'], candidateStatus: 'candidate' } }),
  defineCase({ id: 'ingestion-preference-change-pass', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'A stated preference change must reach extraction so it can supersede, not be skipped.', turns: ['我以前喜欢她，现在没那么喜欢了'], expectedMemory: { gateDecision: 'PASS', candidateStatus: 'candidate' } }),
  defineCase({ id: 'ingestion-uncertain-pass', category: 'memory_ingestion', source: 'memory_design_v1.0_11.3', description: 'Uncertain complex expressions pass the gate; precision is the extractor/validator job.', turns: ['说不上来，就是最近听她的歌会想起以前的事'], expectedMemory: { gateDecision: 'PASS', candidateStatus: 'candidate' } }),

  // ---- M1 会话约束保持（memory_session）：约束只活在 Session，不进长期记忆 ----
  defineCase({ id: 'session-exclusive-artist-set', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'Exclusive artist request establishes a session constraint.', turns: ['我只想听徐佳莹的'], expectedMemory: { constraintsAfter: { artist: '徐佳莹', exclusiveArtist: true }, effectiveConstraints: { artist: '徐佳莹', exclusiveArtist: true } } }),
  defineCase({ id: 'session-next-retains-constraint', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'Next track keeps the exclusive artist constraint.', turns: ['我只想听徐佳莹的', '换一首'], expectedMemory: { constraintsAfter: { artist: '徐佳莹', exclusiveArtist: true }, effectiveConstraints: { artist: '徐佳莹', exclusiveArtist: true } } }),
  defineCase({ id: 'session-mood-overlays-artist', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'A mood request overlays mood while keeping the artist constraint.', turns: ['我只想听徐佳莹的', '来首轻快一点的'], expectedMemory: { constraintsAfter: { artist: '徐佳莹', exclusiveArtist: true, mood: '轻快' } } }),
  defineCase({ id: 'session-replace-artist', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'Naming another artist replaces the session direction.', turns: ['我只想听徐佳莹的', '还是听周杰伦吧'], expectedMemory: { constraintsAfter: { artist: '周杰伦' } } }),
  defineCase({ id: 'session-pause-retains-constraint', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'Pause does not clear session constraints.', turns: ['我只想听徐佳莹的', '暂停'], expectedMemory: { constraintsAfter: { artist: '徐佳莹', exclusiveArtist: true } } }),
  defineCase({ id: 'session-resume-retains-constraint', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'Resume keeps session constraints.', turns: ['我只想听徐佳莹的', '暂停', '继续'], expectedMemory: { constraintsAfter: { artist: '徐佳莹', exclusiveArtist: true } } }),
  defineCase({ id: 'session-stop-clears-constraint', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'Stopping listening clears the current session constraint.', turns: ['我只想听徐佳莹的', '不听了'], expectedMemory: { constraintsAfter: { artist: null, exclusiveArtist: false, mood: null } } }),
  defineCase({ id: 'session-chat-keeps-constraint', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'Ordinary chat does not modify listening constraints.', turns: ['我只想听徐佳莹的', '今天工作好累'], expectedMemory: { constraintsAfter: { artist: '徐佳莹', exclusiveArtist: true } } }),
  defineCase({ id: 'session-single-request-no-exclusive', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'A single artist track request does not establish an exclusive constraint.', turns: ['放一首徐佳莹的歌'], expectedMemory: { constraintsAfter: { exclusiveArtist: false } } }),
  defineCase({ id: 'session-single-then-next-inherits', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'Next after a single request inherits the previous request scope without becoming exclusive.', turns: ['放一首徐佳莹的歌', '换一首'], expectedMemory: { constraintsAfter: { exclusiveArtist: false }, effectiveConstraints: { artist: '徐佳莹' } } }),
  defineCase({ id: 'session-unknown-scope-defaults-single', category: 'memory_session', source: 'memory_design_v1.0_11.2', description: 'When scope is unclear the request defaults to single, not exclusive.', turns: ['听徐佳莹吧'], expectedMemory: { constraintsAfter: { exclusiveArtist: false } } }),

  // ---- M3 候选去重（memory_dedup）：一条候选多条证据，冲突不静默覆盖 ----
  defineCase({ id: 'dedup-repeat-like-merges-evidence', category: 'memory_dedup', source: 'memory_design_v1.0_11.4', description: 'Repeating the same liking merges into one candidate with two evidence messages.', turns: ['我一直很喜欢徐佳莹', '我真的很喜欢徐佳莹'], expectedMemory: { uniqueCandidateCount: 1, evidenceCount: 2, deduplicated: true, candidateStatus: 'candidate' } }),
  defineCase({ id: 'dedup-simplified-traditional-merge', category: 'memory_dedup', source: 'memory_design_v1.0_11.4', description: 'Simplified and traditional artist names merge after reliable entity resolution.', turns: ['我一直很喜欢徐佳莹', '我一直很喜欢徐佳瑩'], expectedMemory: { uniqueCandidateCount: 1, evidenceCount: 2, deduplicated: true, candidateStatus: 'candidate' } }),
  defineCase({ id: 'dedup-same-message-reprocess-idempotent', category: 'memory_dedup', source: 'memory_design_v1.0_11.4', description: 'Reprocessing the same message adds neither a candidate nor duplicate evidence.', turns: ['我一直很喜欢徐佳莹', '我一直很喜欢徐佳莹'], expectedMemory: { uniqueCandidateCount: 1, evidenceCount: 1, deduplicated: true, candidateStatus: 'candidate' } }),
  defineCase({ id: 'dedup-multiple-preferences-separate', category: 'memory_dedup', source: 'memory_design_v1.0_11.4', description: 'Multiple preferences in one message keep separate candidates and evidence.', turns: ['我喜欢徐佳莹，也喜欢周杰伦'], expectedMemory: { uniqueCandidateCount: 2, evidenceCount: 2, candidateStatus: 'candidate' } }),
  defineCase({ id: 'dedup-like-artist-dislike-track-separate', category: 'memory_dedup', source: 'memory_design_v1.0_11.4', description: 'Liking an artist and disliking one track are separate candidates.', turns: ['我喜欢徐佳莹，但不喜欢这首歌'], expectedMemory: { uniqueCandidateCount: 2, candidateCategories: ['preference', 'dislike'], candidateStatus: 'candidate' } }),
  defineCase({ id: 'dedup-opposite-preference-conflict', category: 'memory_dedup', source: 'memory_design_v1.0_11.4', description: 'Opposite preferences for the same artist stay as conflict candidates, not merged away.', turns: ['我一直很喜欢徐佳莹', '我现在不喜欢徐佳莹了'], expectedMemory: { uniqueCandidateCount: 2, candidateCategories: ['preference', 'dislike'], candidateStatus: 'candidate' } }),
  defineCase({ id: 'dedup-unresolvable-entity-no-merge', category: 'memory_dedup', source: 'memory_design_v1.0_11.4', description: 'Unresolvable entities are not merged unreliably.', turns: ['我喜欢那个唱民谣的', '我喜欢那个唱民谣的女生'], expectedMemory: { deduplicated: false, candidateStatus: 'candidate' } }),
  defineCase({ id: 'dedup-concurrent-write-no-duplicate', category: 'memory_dedup', source: 'memory_design_v1.0_11.4', description: 'Concurrent writes of the same candidate produce one record.', turns: ['我一直很喜欢徐佳莹'], expectedMemory: { uniqueCandidateCount: 1, candidateStatus: 'candidate' } }),
  defineCase({ id: 'dedup-confirmed-conflict-not-overwritten', category: 'memory_dedup', source: 'memory_design_v1.0_11.4', description: 'A candidate conflicting with confirmed memory never silently overwrites it.', turns: ['我现在不喜欢徐佳莹了'], expectedMemory: { candidateCount: 1, candidateCategories: ['dislike'], candidateStatus: 'candidate' } }),
]

export const REQUIRED_MEMORY_EVALUATION_CATEGORIES = [
  'memory_ingestion', 'memory_session', 'memory_dedup',
]
