/**
 * Durable Memory Jobs（M7）：Postgres 持久化任务 + 串行低优先级 worker。
 *
 * worker 串行执行，route 不等待抽取。同一模型服务仍可能与实时对话
 * 争用推理资源，让出事件循环只减少 Node 端阻塞。
 * 无 DB（repository 不可用或无 jobs 方法）时内存回退：同幂等/重试/
 * 死信语义，但进程重启丢失——此时记忆本身也不可用，只保行为不崩。
 * 用户确认/拒绝/修改/删除不经 jobs，立即生效（routes 直达 repository）。
 */

export function memoryJobsEnabled(env = process.env) {
  const value = String(env?.MORI_MEMORY_JOBS ?? '').trim().toLowerCase()
  return !['off', '0', 'false'].includes(value)
}

/** 组合触发判定：批次阈值 / 最大等待 / Session 结束信号，任一满足即 flush。 */
export function shouldFlushJobs({ pendingCount = 0, batchSize = 1, oldestAgeMs = 0, maxWaitMs = 60_000, sessionEnded = false } = {}) {
  if (sessionEnded && pendingCount > 0) return { flush: true, reason: 'session_end' }
  if (pendingCount >= Math.max(1, batchSize)) return { flush: true, reason: 'batch_threshold' }
  if (pendingCount > 0 && oldestAgeMs >= maxWaitMs) return { flush: true, reason: 'max_wait' }
  return { flush: false, reason: 'waiting' }
}

export function createMemoryJobRunner({
  repository, userId, handlers = {}, logInfo = () => {}, logError = () => {},
  maxAttempts = 3, baseRetryMs = 30_000, batchSize = 1, maxWaitMs = 60_000,
  now = () => Date.now(), yieldControl = () => new Promise((resolve) => setImmediate(resolve)),
} = {}) {
  const durable = Boolean(repository?.available && typeof repository.enqueueMemoryJob === 'function')
  const memoryJobs = new Map() // idempotencyKey -> job（内存回退）
  let pendingSince = null
  let pendingCount = 0
  let running = null
  let flushTimer = null
  let retryTimer = null
  let retryAt = Infinity

  async function enqueue({ jobType, sourceRefs = {}, idempotencyKey }) {
    if (!userId || !idempotencyKey || !handlers[jobType]) return { enqueued: false, reason: 'invalid_job' }
    let job
    if (durable) {
      job = await repository.enqueueMemoryJob({ userId, jobType, sourceRefs, idempotencyKey })
      if (!job) return { enqueued: false, reason: 'enqueue_failed' }
    } else {
      job = memoryJobs.get(idempotencyKey)
      if (job) job = { ...job, deduplicated: true }
      else {
        job = { id: `memory-job:${idempotencyKey}`, jobType, sourceRefs, status: 'pending', attempts: 0, idempotencyKey, nextRetryAt: null }
        memoryJobs.set(idempotencyKey, job)
      }
    }
    if (!job.deduplicated && job.status === 'pending') {
      pendingCount++
      pendingSince ??= now()
      scheduleMaxWait()
    }
    logInfo('memory', 'memory_job_enqueued', { userId, jobId: job.id, jobType, idempotencyKey, deduplicated: Boolean(job.deduplicated), durable })
    return { enqueued: true, job }
  }

  function reportFailure(error) {
    logError('memory', 'memory_job_dispatch_failed', error, { userId })
  }

  function scheduleMaxWait() {
    if (flushTimer || maxWaitMs <= 0) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      void runDue().catch(reportFailure)
    }, maxWaitMs)
    flushTimer.unref?.()
  }

  // next_retry_at 只决定 SQL 能否认领。它不会唤醒 Node，尤其在用户
  // 离开对话后。整条队列只维护最早一次唤醒，最终仍由 claim 校验到期时间。
  function wakeAt(at) {
    if (!Number.isFinite(at) || at >= retryAt) return
    clearTimeout(retryTimer)
    retryAt = at
    retryTimer = setTimeout(async () => {
      retryAt = Infinity
      try {
        if (running) await running
        await runDue()
      } catch (error) { reportFailure(error) }
    }, Math.max(1, at - now()))
    retryTimer.unref?.()
  }

  async function maybeFlush(trigger = 'manual') {
    const decision = shouldFlushJobs({
      pendingCount, batchSize, maxWaitMs,
      oldestAgeMs: pendingSince == null ? 0 : now() - pendingSince,
      sessionEnded: trigger === 'session_end',
    })
    if (!decision.flush && trigger !== 'manual' && trigger !== 'startup') return { ran: false, reason: decision.reason }
    return runDue()
  }

  async function runDue({ limit = 20 } = {}) {
    if (running) return running
    running = (async () => {
      let completed = 0, failed = 0, retried = 0
      for (let round = 0; round < limit; round++) {
        const claimed = durable
          ? await repository.claimMemoryJobs({ userId, limit: 1, now: new Date(now()).toISOString() })
          : claimMemoryJob()
        const job = claimed[0]
        if (!job) break
        try {
          await handlers[job.jobType](job.sourceRefs ?? {}, job)
          if (durable) await repository.completeMemoryJob({ userId, id: job.id })
          else { const stored = memoryJobs.get(job.idempotencyKey); if (stored) { stored.status = 'completed'; stored.sourceRefs = {} } }
          completed++
          logInfo('memory', 'memory_job_completed', { userId, jobId: job.id, jobType: job.jobType, attempts: job.attempts })
        } catch (error) {
          const dead = job.attempts >= maxAttempts
          const nextRetryAt = dead ? null : new Date(now() + baseRetryMs * 2 ** Math.max(0, job.attempts - 1)).toISOString()
          if (durable) await repository.failMemoryJob({ userId, id: job.id, error: error?.message ?? String(error), nextRetryAt, dead })
          else {
            const stored = memoryJobs.get(job.idempotencyKey)
            if (stored) { stored.status = dead ? 'failed' : 'pending'; stored.nextRetryAt = nextRetryAt; stored.lastError = error?.message ?? String(error) }
          }
          if (dead) failed++
          else {
            retried++
            wakeAt(Date.parse(nextRetryAt))
          }
          logError('memory', 'memory_job_failed', error, { userId, jobId: job.id, jobType: job.jobType, attempts: job.attempts, dead, nextRetryAt })
        }
        pendingCount = Math.max(0, pendingCount - 1)
        if (pendingCount === 0) {
          pendingSince = null
          clearTimeout(flushTimer)
          flushTimer = null
        }
        await yieldControl() // 低优先级：任务间让出，不阻塞主链事件循环
      }
      // 启动时存在尚未到期的任务，或一批超过 limit 时，进程内计数并不
      // 代表库中剩余的任务。重读最近到期时间，防止重启或批次边界丢失唤醒。
      if (durable && repository.nextPendingJobAt) {
        const next = await repository.nextPendingJobAt({ userId })
        if (next != null) wakeAt(new Date(next).getTime())
      } else if (!durable) {
        for (const job of memoryJobs.values()) {
          if (job.status === 'pending') wakeAt(job.nextRetryAt ? Date.parse(job.nextRetryAt) : now())
        }
      }
      return { ran: true, completed, failed, retried }
    })()
    try { return await running } finally { running = null }
  }

  function claimMemoryJob() {
    for (const job of memoryJobs.values()) {
      if (job.status !== 'pending') continue
      if (job.nextRetryAt && Date.parse(job.nextRetryAt) > now()) continue
      job.status = 'running'; job.attempts++
      return [{ ...job }]
    }
    return []
  }

  /** 启动恢复：崩溃遗留的 running 任务回到 pending 并立即尝试执行。 */
  async function recover({ staleMs = 0 } = {}) {
    let recovered = 0
    if (durable) {
      recovered = await repository.recoverStaleMemoryJobs({
        userId, staleBefore: new Date(now() - staleMs).toISOString(),
      })
    } else {
      for (const job of memoryJobs.values()) if (job.status === 'running') { job.status = 'pending'; recovered++ }
    }
    if (recovered) {
      pendingCount += recovered
      pendingSince ??= now()
      logInfo('memory', 'memory_jobs_recovered', { userId, recovered })
    }
    return { recovered }
  }

  return { enqueue, maybeFlush, runDue, recover, durable, pendingCount: () => pendingCount }
}

/**
 * post-turn 持久化门面：入队后按组合触发执行；抽取失败抛错进重试，
 * Gate 跳过/会话反馈等终态不重试。jobs 关闭时直通原 processor。
 */
export function createDurablePostTurnProcessor({ processor, runner, enabled = true }) {
  if (!enabled || !runner) return processor
  return {
    async process(payload) {
      const idempotencyKey = `post_turn:${payload.userMessage.id}`
      const { enqueued, job } = await runner.enqueue({
        jobType: 'post_turn_extraction', sourceRefs: payload, idempotencyKey,
      })
      if (!enqueued) return processor.process(payload)
      if (job.deduplicated && job.status === 'completed') return { processed: false, reason: 'already_processed' }
      // 显式反馈立即执行；普通抽取按批次/最大等待组合触发。
      await runner.maybeFlush(payload.feedback ? 'manual' : 'batch')
      return { processed: true, queued: true, jobId: job.id }
    },
  }
}

/** post-turn handler：可重试失败抛错，其余终态正常完成。 */
export function postTurnJobHandler(processor) {
  return async (payload) => {
    const result = await processor.process(payload)
    if (result?.reason === 'extraction_failed' || result?.reason === 'processing_failed') {
      throw new Error(`post-turn ${result.reason}`)
    }
    return result
  }
}
