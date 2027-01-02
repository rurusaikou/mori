/**
 * 作用：使用 PostgreSQL + pgvector 持久化 Mori Memory，并提供带用户隔离的混合检索与初始 Graph 写入。
 * 输入：认证 userId、对话/播放/Moment 事件及 Memory 查询。
 * 输出：可追溯的持久化结果；所有写入幂等，Agent 不直接接触 SQL。
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import { consolidateTasteProfile } from '../profile/taste-profile.mjs'
import { classifyBehavior, BEHAVIOR_KINDS } from '../profile/behavior-signals.mjs'
import { candidateDedupEnabled, musicFactKey, musicFactLockKey, normalizeFactKeyPart, oppositeMusicFactKey } from './fact-key.mjs'
import { memoryScene, memoryScope, normalizeSceneName, sceneTag } from '../retrieval/scene-signal.mjs'

const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url))

export async function createPostgresMemoryRepository({ connectionString, embeddingProvider = null, logInfo = () => {}, logError = () => {}, pool: injectedPool, initializeSchema = true } = {}) {
  if (!connectionString && !injectedPool) return createUnavailableMemoryRepository('MORI_MEMORY_DATABASE_URL 未配置')
  const dimensions = embeddingProvider?.dimensions ?? 768
  if (!Number.isInteger(dimensions) || dimensions < 1) throw new Error('Memory Embedding 维度无效')
  const pool = injectedPool ?? new pg.Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 })
  // 只有 API 初始化负责迁移。统计命令应能诊断旧库，不能用默认向量维度
  // 建表或在读指标时重建生产约束。
  if (initializeSchema) {
    const schema = (await readFile(schemaPath, 'utf8')).replaceAll('__EMBEDDING_DIMENSIONS__', String(dimensions))
    await pool.query(schema)
  }
  logInfo('memory', 'repository_ready', { backend: 'postgres_pgvector', embeddingModel: embeddingProvider?.model ?? null, dimensions })

  return {
    available: true,
    backend: 'postgres_pgvector',
    async createThreadSaver() {
      const saver = new PostgresSaver(pool, undefined, { schema: 'mori_threads' })
      await saver.setup()
      return saver
    },
    async appendConversationMessage(input) {
      const value = conversationInput(input)
      // Phase 3 对话检索向量：只给 completed 消息算 embedding
      // （pending/failed 不是可召回的原始对话）；归档不阻塞回复，
      // embedding 失败降级为关键词检索，不阻断落库。
      const vector = value.status === 'completed'
        ? await optionalEmbedding(embeddingProvider, value.content, logError) : null
      const stored = await pool.query(`
        INSERT INTO conversation_messages
          (id, user_id, local_date, time_zone, exchange_id, role, content, status, track_uri, track_title, track_artist, created_at, embedding, embedding_model)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::vector,$14)
        ON CONFLICT (user_id, exchange_id, role) DO UPDATE SET
          content = EXCLUDED.content, status = EXCLUDED.status,
          track_uri = EXCLUDED.track_uri, track_title = EXCLUDED.track_title,
          track_artist = EXCLUDED.track_artist,
          embedding = COALESCE(EXCLUDED.embedding, conversation_messages.embedding),
          embedding_model = COALESCE(EXCLUDED.embedding_model, conversation_messages.embedding_model)
        RETURNING id
      `, [value.id, value.userId, value.localDate, value.timeZone, value.exchangeId, value.role, value.content, value.status,
        value.track?.uri ?? null, value.track?.title ?? null, value.track?.artist ?? null, value.createdAt,
        vector ? vectorLiteral(vector) : null, vector ? embeddingProvider.model : null])
      await markDayDirty(pool, value.userId, value.localDate, value.timeZone)
      logInfo('memory', 'conversation_stored', { userId: value.userId, localDate: value.localDate, exchangeId: value.exchangeId, role: value.role, status: value.status })
      // pending → completed 的 upsert 沿用首条记录的主键，Evidence 必须引用实际落库 ID。
      return { ...value, id: stored.rows[0].id }
    },
    async appendListeningEvent(input) {
      const value = listeningInput(input)
      // Phase 2：behavior_kind 在写入时由确定性分类定死（classifyBehavior），
      // 聚合层不再二次猜测来源；idempotency_key 防 action-result 重试重复记。
      const inserted = await pool.query(`
        INSERT INTO listening_events
          (event_id, user_id, local_date, time_zone, track_uri, track_isrc, track_title, track_artist, event_type, position_ms, duration_ms, source, occurred_at, recommendation_id, behavior_kind, action_id, idempotency_key)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        ON CONFLICT DO NOTHING
        RETURNING event_id
      `, [value.eventId, value.userId, value.localDate, value.timeZone, value.track.uri, value.track.isrc ?? null, value.track.title,
        value.track.artist, value.type, value.positionMs, value.durationMs, value.source, value.occurredAt,
        value.recommendationId, value.behaviorKind, value.actionId, value.idempotencyKey])
      if (inserted.rowCount === 0) return { ...value, stored: false, duplicate: true }
      await markDayDirty(pool, value.userId, value.localDate, value.timeZone)
      // 只有完整听完才增加“经常听”的证据，progress/paused/skipped 不能被误算为一次有效播放。
      // Graph 是可重建的派生索引；刷新失败只记录错误，不回滚已经落库的原始听歌事实。
      if (value.type === 'completed') await refreshFrequentTrackGraph(pool, value.userId, value.track)
        .catch((error) => logError('memory', 'listening_graph_refresh_failed', error, { userId: value.userId, trackUri: value.track.uri }))
      logInfo('memory', 'listening_event_stored', { userId: value.userId, localDate: value.localDate, eventId: value.eventId, type: value.type, trackUri: value.track.uri, behaviorKind: value.behaviorKind, recommendationId: value.recommendationId })
      return { ...value, stored: true }
    },
    // Phase 2 推荐决策记录：(user_id, recommendation_id) 唯一，重复
    // action-result 在路由层已幂等短路，这里再兜底一层不重复记。
    async recordRecommendationEvent(input) {
      const value = recommendationEventInput(input)
      const inserted = await pool.query(`
        INSERT INTO recommendation_events
          (recommendation_id, user_id, action_id, exchange_id, session_id, intent, query, effective_constraints, profile_version, candidate_count, scoring_details, selected_track, execution_result, occurred_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (user_id, recommendation_id) DO NOTHING
        RETURNING recommendation_id
      `, [value.recommendationId, value.userId, value.actionId, value.exchangeId, value.sessionId, value.intent, value.query,
        value.effectiveConstraints ? JSON.stringify(value.effectiveConstraints) : null, value.profileVersion, value.candidateCount,
        JSON.stringify(value.scoringDetails), value.selectedTrack ? JSON.stringify(value.selectedTrack) : null,
        JSON.stringify(value.executionResult), value.occurredAt])
      const stored = inserted.rowCount !== 0
      logInfo('memory', 'recommendation_event_recorded', { userId: value.userId, recommendationId: value.recommendationId, intent: value.intent, outcome: value.executionResult.outcome ?? null, candidateCount: value.candidateCount, profileVersion: value.profileVersion, stored })
      return { ...value, stored, duplicate: !stored }
    },
    async getLatestRecommendationEvent({ userId, trackUri = null } = {}) {
      required(userId, 'userId')
      const result = await pool.query(`
        SELECT recommendation_id, action_id, exchange_id, session_id, intent, query, effective_constraints,
          profile_version, candidate_count, scoring_details, selected_track, execution_result, occurred_at
        FROM recommendation_events
        WHERE user_id=$1 AND ($2::text IS NULL OR selected_track->>'uri'=$2)
        ORDER BY occurred_at DESC LIMIT 1
      `, [userId, trackUri])
      return result.rows[0] ? recommendationEventRow(result.rows[0]) : null
    },
    async listListeningEvents({ userId, since = null, limit = 500 } = {}) {
      required(userId, 'userId')
      const result = await pool.query(`
        SELECT event_id, track_uri, track_isrc, track_title, track_artist, event_type, position_ms, duration_ms,
          source, recommendation_id, behavior_kind, action_id, occurred_at
        FROM listening_events
        WHERE user_id=$1 AND ($2::timestamptz IS NULL OR occurred_at >= $2)
        ORDER BY occurred_at DESC LIMIT $3
      `, [userId, since ? iso(since, 'since') : null, Math.max(1, Math.min(Number(limit) || 500, 2000))])
      return result.rows.map(listeningEventRow)
    },
    // profile_version 递增规则：输入指纹变化才 +1，指纹不变返回现版本，
    // 保证同一批数据下发的 Recommendation Context 版本稳定可对账。
    async getOrUpdateProfileSnapshot({ userId, fingerprint, profile }) {
      required(userId, 'userId'); required(fingerprint, 'fingerprint')
      const result = await pool.query(`
        INSERT INTO profile_snapshots (user_id, version, fingerprint, profile, updated_at)
        VALUES ($1, 1, $2, $3, now())
        ON CONFLICT (user_id) DO UPDATE SET
          version = CASE WHEN profile_snapshots.fingerprint = EXCLUDED.fingerprint
            THEN profile_snapshots.version ELSE profile_snapshots.version + 1 END,
          fingerprint = EXCLUDED.fingerprint,
          profile = EXCLUDED.profile,
          updated_at = now()
        RETURNING version
      `, [userId, fingerprint, JSON.stringify(profile ?? {})])
      return { version: Number(result.rows[0]?.version) || 1 }
    },
    async createMoment(input) {
      const value = momentInput(input)
      const vector = await optionalEmbedding(embeddingProvider, value.content, logError)
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`
          INSERT INTO agent_memories
            (id, user_id, kind, content, status, confidence, source, track_uri, track_title, track_artist, mood, tags, embedding, embedding_model, created_at, updated_at)
          VALUES ($1,$2,'moment',$3,'confirmed',1,'user_moment',$4,$5,$6,$7,$8,$9::vector,$10,$11,$11)
          ON CONFLICT (id) DO NOTHING
        `, [value.id, value.userId, value.content, value.track?.uri ?? null, value.track?.title ?? null, value.track?.artist ?? null,
          value.mood, value.tags, vector ? vectorLiteral(vector) : null, vector ? embeddingProvider.model : null, value.createdAt])
        // 同一 Moment ID 分别绑定 uuid 外键和 text 来源。客户端重发时必须
        // 取回已落库的证据 ID，否则后续图边会引用一个从未插入的随机 ID。
        const evidenceId = await insertEvidence(client, {
          id: value.evidenceId, userId: value.userId, memoryId: value.id, type: 'moment',
          sourceId: value.id, content: value.content, occurredAt: value.createdAt,
        })
        const userNode = await upsertNode(client, value.userId, 'USER', value.userId, 'Mori 用户', {})
        const momentNode = await upsertNode(client, value.userId, 'MOMENT', value.id, value.content, { mood: value.mood })
        await connect(client, value.userId, userNode, 'SAVED_MOMENT', momentNode, evidenceId, 1, {})
        if (value.track) {
          const trackNode = await upsertNode(client, value.userId, 'CATALOG_TRACK', value.track.uri, value.track.title, { artist: value.track.artist, isrc: value.track.isrc ?? null })
          await connect(client, value.userId, momentNode, 'ABOUT_TRACK', trackNode, evidenceId, 1, {})
        }
        const moodNode = await upsertNode(client, value.userId, 'MOOD', value.mood, value.mood, {})
        await connect(client, value.userId, momentNode, 'FELT', moodNode, evidenceId, 1, {})
        // Phase 3 Association：用户主动保存 Moment 并绑定歌曲，是明确
        // 表达的歌曲-经历联系，与 Moment 同为 confirmed；无歌曲不建。
        const association = value.track ? await insertAssociationRecord(client, {
          userId: value.userId, momentId: value.id, momentContent: value.content,
          track: value.track, status: 'confirmed', source: 'user_moment',
          evidenceContent: value.content, evidenceSourceId: value.id, occurredAt: value.createdAt,
        }, embeddingProvider, logError) : null
        await client.query('COMMIT')
        logInfo('memory', 'moment_persisted', { userId: value.userId, memoryId: value.id, mood: value.mood, trackUri: value.track?.uri ?? null })
        return { ...value, evidenceId, associationId: association?.id ?? null }
      } catch (error) {
        await client.query('ROLLBACK')
        logError('memory', 'moment_persist_failed', error, { userId: value.userId, memoryId: value.id })
        throw error
      } finally { client.release() }
    },
    async upsertMusicFact(input) {
      const value = musicFactInput(input)
      const vector = await optionalEmbedding(embeddingProvider, value.content, logError)
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        // M3 并发去重：SELECT-then-INSERT 前按用户+去重键取事务级 advisory
        // lock（零 schema 变更），同键并发写入串行化，后到者必然看到先到者
        // 的候选并合并证据；不同键互不阻塞。锁随事务提交/回滚自动释放。
        const factKey = musicFactKey(value)
        if (candidateDedupEnabled()) {
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [musicFactLockKey(value)])
        }
        // M6 tombstone：用户删除/拒绝过的事实，抽取与巩固不得重新生成。
        // 显式反馈是用户当下主动表达（bypassTombstone），改主意应重新成候选。
        const tombstoneKey = factTombstoneKey(value, factKey)
        if (!value.bypassTombstone && await isTombstoned(client, value.userId, tombstoneKey)) {
          await client.query('COMMIT')
          logInfo('memory', 'memory_tombstone_blocked', { userId: value.userId, factKey, exchangeId: value.exchangeId, sourceMessageId: value.sourceMessageId })
          return { id: null, ...value, status: 'deleted', tombstoned: true, deduplicated: false, dedupDecision: 'tombstone_blocked', evidenceCount: 0 }
        }
        if (value.supersedesId && value.confirmed) {
          const superseded = await client.query(`UPDATE agent_memories SET status='superseded',updated_at=now() WHERE user_id=$1 AND id=$2 AND status IN ('candidate','confirmed') RETURNING id`, [value.userId, value.supersedesId])
          if (!superseded.rowCount) throw new Error('需要修正的 Music Fact 不存在')
        } else {
          // Phase 4：同内容不同场景不是同一条记录。content 命中也必须
          // 场景一致（全局只并全局、情境只并同场景），否则通勤偏好会
          // 被睡前偏好静默吞掉。fact_key 已含场景段，这里补 content 路径。
          const duplicate = await client.query(`
            SELECT id,status,confidence,content FROM agent_memories
            WHERE user_id=$1 AND kind=$6 AND status IN ('candidate','confirmed')
              AND source='user_statement' AND track_uri IS NOT DISTINCT FROM $3
              AND $5=ANY(tags)
              AND (lower(content)=lower($2) OR ($4::text IS NOT NULL AND $4=ANY(tags)))
              AND (($7::text IS NULL AND NOT EXISTS (SELECT 1 FROM unnest(tags) AS tag WHERE tag LIKE 'scene:%'))
                OR $7=ANY(tags))
            ORDER BY updated_at DESC LIMIT 1
          `, [value.userId, value.content, value.track?.uri ?? null, factKey, value.category, value.kind, sceneTag(value.scene)])
          if (duplicate.rows[0]) {
            const existing = duplicate.rows[0]
            // Phase 3 Profile 同 key 内容变化：已确认旧值不被新证据静默
            // 覆盖，落新 candidate 并 supersedes 旧记录待用户确认；
            // candidate 阶段则以最新表达更新内容（尚未生效）。
            if (value.category === 'profile_fact' && normalizeFactKeyPart(existing.content) !== normalizeFactKeyPart(value.content)) {
              if (existing.status === 'confirmed' && !value.confirmed) {
                value.supersedesId = existing.id
              } else {
                await client.query(`UPDATE agent_memories SET content=$3,confidence=GREATEST(confidence,$4),
                    status=CASE WHEN $5 THEN 'confirmed' ELSE status END,updated_at=now()
                  WHERE user_id=$1 AND id=$2`,
                  [value.userId, existing.id, value.content, value.confidence, value.confirmed])
                await insertEvidence(client, { userId: value.userId, memoryId: existing.id, type: 'message', sourceId: value.sourceMessageId, content: value.evidence, occurredAt: value.createdAt })
                const evidenceCount = await countEvidence(client, value.userId, existing.id)
                await client.query('COMMIT')
                logInfo('memory', 'music_fact_upserted', { userId: value.userId, memoryId: existing.id, factCategory: value.category, scope: value.scope, scene: value.scene, status: value.confirmed ? 'confirmed' : existing.status, supersedesId: value.supersedesId, exchangeId: value.exchangeId, deduplicated: true, dedupDecision: 'profile_value_updated', factKey, evidenceCount, sourceMessageId: value.sourceMessageId })
                return { id: existing.id, ...value, status: value.confirmed ? 'confirmed' : existing.status, deduplicated: true, dedupDecision: 'profile_value_updated', evidenceCount }
              }
            }
            if (!(value.category === 'profile_fact' && value.supersedesId === existing.id && existing.status === 'confirmed' && !value.confirmed)) {
            // 巩固可能先于逐轮抽取完成。后到的修正关系可以补入候选，但不能修改已确认偏好的权重。
            if (existing.status === 'candidate' || value.confirmed) await client.query(`
              UPDATE agent_memories SET confidence=GREATEST(confidence,$3),
                status=CASE WHEN $4 THEN 'confirmed' ELSE status END,
                supersedes_id=COALESCE(NULLIF($5::uuid,id),supersedes_id),updated_at=now()
              WHERE user_id=$1 AND id=$2 AND (status='candidate' OR $4)
            `, [value.userId, existing.id, value.confidence, value.confirmed, value.supersedesId])
            await insertEvidence(client, { userId: value.userId, memoryId: existing.id, type: 'message', sourceId: value.sourceMessageId, content: value.evidence, occurredAt: value.createdAt })
            const evidenceCount = await countEvidence(client, value.userId, existing.id)
            await client.query('COMMIT')
            logInfo('memory', 'music_fact_upserted', { userId: value.userId, memoryId: existing.id, factCategory: value.category, scope: value.scope, scene: value.scene, status: value.confirmed ? 'confirmed' : existing.status, supersedesId: value.supersedesId, exchangeId: value.exchangeId, deduplicated: true, dedupDecision: 'merged_existing', factKey, evidenceCount, sourceMessageId: value.sourceMessageId })
            return { id: existing.id, ...value, status: value.confirmed ? 'confirmed' : existing.status, deduplicated: true, dedupDecision: 'merged_existing', evidenceCount }
            }
          }
        }
        // 相反偏好保留为冲突候选：不合并、不静默覆盖已确认记录，决策进日志。
        const oppositeKey = oppositeMusicFactKey(value)
        const conflict = oppositeKey ? await client.query(`
          SELECT id FROM agent_memories
          WHERE user_id=$1 AND kind='preference' AND status IN ('candidate','confirmed')
            AND source='user_statement' AND $2=ANY(tags) LIMIT 1
        `, [value.userId, oppositeKey]) : { rows: [] }
        const dedupDecision = conflict.rows[0] ? 'conflict_retained' : 'inserted_new'
        const id = randomUUID()
        await client.query(`
          INSERT INTO agent_memories
            (id,user_id,kind,content,status,confidence,source,track_uri,track_title,track_artist,tags,embedding,embedding_model,supersedes_id,created_at,updated_at)
          VALUES ($1,$2,$14,$3,$4,$5,'user_statement',$6,$7,$8,$9,$10::vector,$11,$12,$13,$13)
        `, [id, value.userId, value.content, value.confirmed ? 'confirmed' : 'candidate', value.confidence,
          value.track?.uri ?? null, value.track?.title ?? null, value.track?.artist ?? null,
          [value.category, ...(value.dimension ? [`dimension:${value.dimension}`] : []), ...(value.attribute ? [`attribute:${value.attribute}`] : []), ...(sceneTag(value.scene) ? [sceneTag(value.scene)] : []), ...(factKey ? [factKey] : [])], vector ? vectorLiteral(vector) : null,
          vector ? embeddingProvider.model : null, value.supersedesId, value.createdAt, value.kind])
        const evidenceId = await insertEvidence(client, { userId: value.userId, memoryId: id, type: 'message', sourceId: value.sourceMessageId, content: value.evidence, occurredAt: value.createdAt })
        // Profile 不建图关联、不绑歌曲：默认不参与推荐（设计 4.1），
        // 只经相关性召回进 Context。
        if (value.category !== 'profile_fact') await indexMemoryAssociations(client, {
          userId: value.userId, memoryId: id, kind: 'FACT', label: value.content, track: value.track,
          dimension: value.dimension, evidenceId,
        })
        await client.query('COMMIT')
        logInfo('memory', 'music_fact_upserted', { userId: value.userId, memoryId: id, factCategory: value.category, scope: value.scope, scene: value.scene, status: value.confirmed ? 'confirmed' : 'candidate', supersedesId: value.supersedesId, exchangeId: value.exchangeId, deduplicated: false, dedupDecision, factKey, evidenceCount: 1, sourceMessageId: value.sourceMessageId })
        return { id, ...value, status: value.confirmed ? 'confirmed' : 'candidate', deduplicated: false, dedupDecision, evidenceCount: 1 }
      } catch (error) {
        await client.query('ROLLBACK'); throw error
      } finally { client.release() }
    },
    async createMusicMoment(input) {
      const value = musicMomentInput(input)
      const content = [value.summary, value.userReflection].filter(Boolean).join('；')
      const vector = await optionalEmbedding(embeddingProvider, content, logError)
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        // M6 tombstone：自动 Moment 以来源消息为键，删除后巩固不得复活。
        if (await isTombstoned(client, value.userId, `moment:${value.id}`)) {
          await client.query('COMMIT')
          logInfo('memory', 'memory_tombstone_blocked', { userId: value.userId, factKey: `moment:${value.id}` })
          return { ...value, content, status: 'deleted', tombstoned: true }
        }
        await client.query(`
          INSERT INTO agent_memories
            (id,user_id,kind,content,status,confidence,source,track_uri,track_title,track_artist,tags,embedding,embedding_model,created_at,updated_at)
          VALUES ($1,$2,'moment',$3,$4,1,'user_moment',$5,$6,$7,$8,$9::vector,$10,$11,$11)
          ON CONFLICT (id) DO NOTHING
        `, [value.id, value.userId, content, value.confirmed ? 'confirmed' : 'candidate', value.track?.uri ?? null,
          value.track?.title ?? null, value.track?.artist ?? null, ['music_moment'], vector ? vectorLiteral(vector) : null,
          vector ? embeddingProvider.model : null, value.occurredAt])
        let associationEvidenceId = null
        for (const sourceId of value.sourceMessageIds) associationEvidenceId = await insertEvidence(client, { userId: value.userId, memoryId: value.id, type: 'message', sourceId, content, occurredAt: value.occurredAt })
        await indexMemoryAssociations(client, {
          userId: value.userId, memoryId: value.id, kind: 'MOMENT', label: content, track: value.track,
          evidenceId: associationEvidenceId,
        })
        // Phase 3 Association 只随已校验 Moment 建立：抽取校验已要求
        // evidence 逐字可定位且有 currentTrack（用户明确把经历与这首
        // 歌联系起来）；播放共现/行为统计永不建关联。状态与 Moment
        // 同步 candidate，确认前双向召回均隔离。
        const association = value.track ? await insertAssociationRecord(client, {
          userId: value.userId, momentId: value.id, momentContent: content,
          track: value.track, status: value.confirmed ? 'confirmed' : 'candidate', source: 'user_moment',
          evidenceContent: content, evidenceSourceId: value.sourceMessageIds[0], occurredAt: value.occurredAt,
        }, embeddingProvider, logError) : null
        await client.query('COMMIT')
        logInfo('memory', 'music_moment_persisted', { userId: value.userId, memoryId: value.id, trackUri: value.track?.uri ?? null, sourceCount: value.sourceMessageIds.length, associationId: association?.id ?? null, associationStatus: association?.status ?? null })
        return { ...value, content, status: value.confirmed ? 'confirmed' : 'candidate', associationId: association?.id ?? null }
      } catch (error) {
        await client.query('ROLLBACK'); throw error
      } finally { client.release() }
    },
    async retrieveRelevant({ userId, query, trackUri = null, trackTitle = null, trackArtist = null, limit = 20, includeCandidates = false }) {
      required(userId, 'userId'); required(query, 'query')
      const boundedLimit = Math.max(1, Math.min(Number(limit) || 20, 50))
      // 混合召回：Embedding 语义分与关键词/曲目身份分融合排序。
      // candidate 默认隔离（不进对话 Context），仅抽取去重等内部路径显式包含。
      const vector = await optionalEmbedding(embeddingProvider, query, logError)
      const result = await pool.query(`
        SELECT m.id,m.kind,m.content,m.status,m.confidence,m.source,m.track_uri,m.track_title,m.track_artist,m.mood,m.tags,m.created_at,m.last_mentioned_at,
          CASE WHEN m.track_uri=$2 THEN 1
            WHEN ($3::text IS NOT NULL AND lower(m.track_title)=lower($3)) OR ($4::text IS NOT NULL AND lower(m.track_artist)=lower($4)) THEN 0.9
            ELSE similarity(m.content,$5) END AS keyword_score,
          CASE WHEN m.track_uri=$2 THEN 'TRACK_URI'
            WHEN ($3::text IS NOT NULL AND lower(m.track_title)=lower($3)) OR ($4::text IS NOT NULL AND lower(m.track_artist)=lower($4)) THEN 'TRACK_IDENTITY'
            ELSE 'KEYWORD' END AS match_reason,
          CASE WHEN $7::vector IS NULL OR m.embedding IS NULL THEN 0
            ELSE GREATEST(0, 1 - (m.embedding <=> $7::vector)) END AS semantic_score,
          -- 没有可比向量时，唯一可用的关键词通道占全部权重。向量实际
          -- 相似度为零仍是有效观测，保留 60/40 混合分。衰减和置信度照常生效。
          (CASE WHEN $7::vector IS NULL OR m.embedding IS NULL THEN similarity(m.content,$5)
            ELSE 0.6 * GREATEST(0, 1 - (m.embedding <=> $7::vector)) + 0.4 * similarity(m.content,$5) END)
           * power(0.5, GREATEST(0, EXTRACT(EPOCH FROM (now()-m.updated_at))) / (180 * 86400.0))
           * m.confidence AS recall_score,
          evidence.items AS evidence
        FROM agent_memories m
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object('id',e.id,'type',e.evidence_type,'content',e.content,'occurredAt',e.occurred_at) ORDER BY e.occurred_at) AS items
          FROM memory_evidence e WHERE e.user_id=m.user_id AND e.memory_id=m.id
        ) evidence ON true
        WHERE m.user_id=$1 AND m.source <> 'derived_profile' AND m.kind <> 'summary' AND (m.status='confirmed' OR ($8 AND m.status='candidate'))
          AND (($2::text IS NOT NULL AND m.track_uri=$2)
            OR ($3::text IS NOT NULL AND lower(m.track_title)=lower($3))
            OR ($4::text IS NOT NULL AND lower(m.track_artist)=lower($4))
            OR m.content % $5 OR m.content ILIKE '%' || $5 || '%'
            OR ($7::vector IS NOT NULL AND m.embedding IS NOT NULL AND (1 - (m.embedding <=> $7::vector)) > 0.35))
        ORDER BY CASE WHEN m.track_uri=$2 THEN 0
          WHEN ($3::text IS NOT NULL AND lower(m.track_title)=lower($3)) OR ($4::text IS NOT NULL AND lower(m.track_artist)=lower($4)) THEN 1
          ELSE 2 END,
          -- Composer 复用同一分数，避免二次排序丢失 180 天半衰和置信度。
          recall_score DESC, m.updated_at DESC
        LIMIT $6
      `, [userId, trackUri, trackTitle, trackArtist, query, boundedLimit, vector ? vectorLiteral(vector) : null, includeCandidates])
      return result.rows.map(memoryRow)
    },
    async listActiveMusicFacts({ userId, trackUri = null, limit = 20 }) {
      required(userId, 'userId')
      const result = await pool.query(`
        SELECT id,kind,content,status,confidence,source,track_uri,track_title,track_artist,tags,created_at,
          0::double precision AS semantic_score,0::double precision AS keyword_score,'[]'::jsonb AS evidence
        FROM agent_memories
        WHERE user_id=$1 AND kind='preference' AND source='user_statement' AND status IN ('candidate','confirmed')
        ORDER BY CASE WHEN $2::text IS NOT NULL AND track_uri=$2 THEN 0 ELSE 1 END,updated_at DESC
        LIMIT $3
      `, [userId, trackUri, Math.max(1, Math.min(Number(limit) || 20, 50))])
      return result.rows.map(memoryRow)
    },
    async refreshTasteProfile({ userId, updatedAt = new Date().toISOString() }) {
      required(userId, 'userId')
      const factRows = await pool.query(`
        SELECT id,content,status,confidence,tags,created_at
        FROM agent_memories
        WHERE user_id=$1 AND kind='preference' AND source='user_statement' AND status='confirmed'
          -- Phase 4：情境偏好不进全局 Taste 画像，否则场景限定会被
          -- 摘要成无条件偏好在所有场景注入（设计 4.1 不提升为全局）。
          AND NOT EXISTS (SELECT 1 FROM unnest(tags) AS tag WHERE tag LIKE 'scene:%')
        ORDER BY updated_at DESC
      `, [userId])
      const profile = consolidateTasteProfile(factRows.rows, iso(updatedAt, 'updatedAt'))
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const activeProfiles = await client.query(`
          SELECT id,content,confidence,tags FROM agent_memories
          WHERE user_id=$1 AND kind='preference' AND source='derived_profile' AND status='confirmed'
        `, [userId])
        const profilesByDimension = new Map(activeProfiles.rows.map((row) => [profileIdentity(row.tags), row]))
        for (const dimension of profile) {
          const identity = profileIdentity([`dimension:${dimension.dimension}`, ...(dimension.attribute ? [`attribute:${dimension.attribute}`] : [])])
          const existing = profilesByDimension.get(identity)
          const content = `${dimension.stance}:${dimension.summary}`
          if (existing?.content === content && Number(existing?.confidence) === dimension.confidence) {
            dimension.id = existing.id
            profilesByDimension.delete(identity)
            continue
          }
          if (existing) await client.query(`UPDATE agent_memories SET status='superseded',updated_at=$3 WHERE user_id=$1 AND id=$2`, [userId, existing.id, dimension.updatedAt])
          const id = randomUUID()
          await client.query(`
            INSERT INTO agent_memories (id,user_id,kind,content,status,confidence,source,tags,created_at,updated_at)
            VALUES ($1,$2,'preference',$3,'confirmed',$4,'derived_profile',$5,$6,$6)
          `, [id, userId, content, dimension.confidence, ['taste_profile', `dimension:${dimension.dimension}`, ...(dimension.attribute ? [`attribute:${dimension.attribute}`] : []), `stance:${dimension.stance}`], dimension.updatedAt])
          for (const factId of dimension.evidenceIds) await insertEvidence(client, {
            userId, memoryId: id, type: 'profile', sourceId: factId,
            content: `Taste Profile 由 Music Fact ${factId} 支持`, occurredAt: dimension.updatedAt,
          })
          dimension.id = id
          profilesByDimension.delete(identity)
        }
        // 删除或修正最后一条支撑 Fact 后，旧画像不能继续留在正式 Context。
        for (const stale of profilesByDimension.values()) await client.query(`UPDATE agent_memories SET status='superseded',updated_at=$3 WHERE user_id=$1 AND id=$2`, [userId, stale.id, iso(updatedAt, 'updatedAt')])
        await client.query('COMMIT')
        logInfo('memory', 'taste_profile_refreshed', { userId, dimensionCount: profile.length })
        return profile
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally { client.release() }
    },
    async listTasteProfile({ userId, limit = 3 }) {
      required(userId, 'userId')
      const result = await pool.query(`
        SELECT id,content,confidence,tags,updated_at,
          COALESCE((SELECT jsonb_agg(e.source_id ORDER BY e.occurred_at) FROM memory_evidence e
            WHERE e.user_id=m.user_id AND e.memory_id=m.id AND e.evidence_type='profile'),'[]'::jsonb) AS evidence_ids
        FROM agent_memories m
        WHERE user_id=$1 AND kind='preference' AND source='derived_profile' AND status='confirmed'
        ORDER BY confidence DESC,updated_at DESC LIMIT $2
      `, [userId, Math.max(1, Math.min(Number(limit) || 3, 10))])
      return result.rows.map(profileRow)
    },
    /**
     * Phase 4 跨会话长期摘要（设计 4.3 Summaries）：只由已确认记录
     * 抽取式生成（不加 LLM 调用、不创造新事实），保留原始证据引用；
     * 情境偏好不入摘要（防场景限定被推广）；内容指纹不变不重写。
     * 用户删除摘要本身留 tombstone，巩固不得重新生成；删除/拒绝/
     * 修改任一来源记录时摘要失效（archived），下次巩固重生成。
     */
    async refreshLongTermSummary({ userId, limit = 12, updatedAt = new Date().toISOString() } = {}) {
      required(userId, 'userId')
      const at = iso(updatedAt, 'updatedAt')
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        if (await isTombstoned(client, userId, 'summary:long_term')) {
          await client.query('COMMIT')
          return null
        }
        const sources = await client.query(`
          SELECT m.id,m.kind,m.content,m.updated_at, evidence.items AS evidence
          FROM agent_memories m
          LEFT JOIN LATERAL (
            SELECT jsonb_agg(jsonb_build_object('type',e.evidence_type,'sourceId',e.source_id,'content',e.content,'occurredAt',e.occurred_at) ORDER BY e.occurred_at) AS items
            FROM memory_evidence e WHERE e.user_id=m.user_id AND e.memory_id=m.id
          ) evidence ON true
          WHERE m.user_id=$1 AND m.status='confirmed'
            AND m.kind IN ('preference','profile_fact','moment','association')
            AND m.source <> 'derived_profile'
            AND NOT EXISTS (SELECT 1 FROM unnest(m.tags) AS tag WHERE tag LIKE 'scene:%')
          ORDER BY m.updated_at DESC LIMIT $2
        `, [userId, Math.max(1, Math.min(Number(limit) || 12, 30))])
        const existing = await client.query(`
          SELECT id,content,tags FROM agent_memories
          WHERE user_id=$1 AND kind='summary' AND status='confirmed'
          ORDER BY updated_at DESC LIMIT 1
        `, [userId])
        if (!sources.rows.length) {
          // 来源全部消失：旧摘要一并失效，不留无证据摘要。
          if (existing.rows[0]) await invalidateSummaries(client, userId)
          await client.query('COMMIT')
          return null
        }
        const lines = []
        let chars = 0
        for (const row of sources.rows) {
          const line = `- [${row.kind}] ${String(row.content).replace(/\s+/gu, ' ').trim().slice(0, 160)}`
          if (chars + line.length > 1200) break
          lines.push(line); chars += line.length + 1
        }
        const content = lines.join('\n')
        const hash = createHash('sha256').update(content).digest('hex')
        const evidenceRefs = []
        const seenEvidence = new Set()
        for (const row of sources.rows) {
          for (const item of row.evidence ?? []) {
            const key = `${item.type}\u0000${item.sourceId}`
            if (seenEvidence.has(key) || evidenceRefs.length >= 24) continue
            seenEvidence.add(key)
            evidenceRefs.push(item)
          }
        }
        if (existing.rows[0]?.tags?.includes(`summary_hash:${hash}`)) {
          await client.query('COMMIT')
          return { id: existing.rows[0].id, kind: 'summary', content, status: 'confirmed', regenerated: false, evidenceRefs: evidenceRefs.map((item) => item.sourceId) }
        }
        if (existing.rows[0]) {
          await client.query(`UPDATE agent_memories SET status='superseded',updated_at=$3 WHERE user_id=$1 AND id=$2`, [userId, existing.rows[0].id, at])
        }
        const id = randomUUID()
        const vector = await optionalEmbedding(embeddingProvider, content, logError)
        await client.query(`
          INSERT INTO agent_memories
            (id,user_id,kind,content,status,confidence,source,tags,embedding,embedding_model,created_at,updated_at)
          VALUES ($1,$2,'summary',$3,'confirmed',1,'derived_summary',$4,$5::vector,$6,$7,$7)
        `, [id, userId, content, ['summary', 'summary_key:long_term', `summary_hash:${hash}`],
          vector ? vectorLiteral(vector) : null, vector ? embeddingProvider.model : null, at])
        for (const item of evidenceRefs) {
          await insertEvidence(client, {
            userId, memoryId: id, type: item.type === 'profile' ? 'profile' : 'message',
            sourceId: item.sourceId, content: String(item.content ?? '').slice(0, 300),
            occurredAt: item.occurredAt ?? at,
          })
        }
        await client.query('COMMIT')
        logInfo('memory', 'long_term_summary_refreshed', { userId, memoryId: id, sourceCount: sources.rows.length, evidenceRefCount: evidenceRefs.length })
        return { id, kind: 'summary', content, status: 'confirmed', regenerated: true, evidenceRefs: evidenceRefs.map((item) => item.sourceId) }
      } catch (error) {
        await client.query('ROLLBACK'); throw error
      } finally { client.release() }
    },
    async getLongTermSummary({ userId } = {}) {
      required(userId, 'userId')
      const result = await pool.query(`
        SELECT m.id,m.kind,m.content,m.status,m.updated_at, evidence.items AS evidence
        FROM agent_memories m
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object('id',e.id,'type',e.evidence_type,'sourceId',e.source_id,'content',e.content,'occurredAt',e.occurred_at) ORDER BY e.occurred_at) AS items
          FROM memory_evidence e WHERE e.user_id=m.user_id AND e.memory_id=m.id
        ) evidence ON true
        WHERE m.user_id=$1 AND m.kind='summary' AND m.status='confirmed'
        ORDER BY m.updated_at DESC LIMIT 1
      `, [userId])
      const row = result.rows[0]
      if (!row) return null
      const evidence = row.evidence ?? []
      return {
        id: row.id, kind: 'summary', content: row.content, status: row.status,
        evidence, evidenceRefs: evidence.map((item) => item.sourceId), updatedAt: row.updated_at,
      }
    },
    async retrieveAssociations({ userId, trackUri = null, memoryId = null, limit = 10 }) {
      required(userId, 'userId')
      if (!trackUri && !memoryId) return []
      // Phase 3 双向召回：放歌（trackUri 种子）召回经历，聊经历
      // （memoryId 种子，来自已召回的 confirmed Moment）召回歌曲。
      // 只返回明确关联边 ABOUT_TRACK 且源端是 MOMENT/ASSOCIATION
      // 记录；HAS_FACT/SAVED_MOMENT/LISTENS_OFTEN 等索引/行为边
      // 不是用户明确表达的联系，不进陪伴上下文。两端记忆均须
      // confirmed，candidate 关联隔离；证据随行返回供溯源注入。
      const result = await pool.query(`
        WITH seed AS (
          SELECT id FROM memory_nodes
          WHERE user_id=$1 AND status='active'
            AND (($2::text IS NOT NULL AND node_type='CATALOG_TRACK' AND entity_key=$2)
              OR ($3::text IS NOT NULL AND node_type IN ('MOMENT','ASSOCIATION') AND entity_key=$3))
        )
        SELECT e.relation,e.weight,e.properties,
          source.node_type AS source_type,source.entity_key AS source_key,source.label AS source_label,
          target.node_type AS target_type,target.entity_key AS target_key,target.label AS target_label,
          memory.id AS memory_id,memory.kind AS memory_kind,memory.status AS memory_status,
          memory.source AS memory_source,memory.content AS memory_content,memory.tags AS memory_tags,
          evidence.id AS evidence_id,evidence.content AS evidence_content,evidence.occurred_at AS evidence_occurred_at
        FROM memory_edges e
        JOIN memory_nodes source ON source.id=e.from_node_id AND source.status='active'
        JOIN memory_nodes target ON target.id=e.to_node_id AND target.status='active'
        JOIN agent_memories memory ON memory.user_id=$1 AND memory.id::text=source.entity_key
          AND memory.kind IN ('moment','association') AND memory.status='confirmed'
        LEFT JOIN memory_evidence evidence ON evidence.id=e.evidence_id AND evidence.user_id=$1
        WHERE e.user_id=$1 AND e.status='active' AND e.relation='ABOUT_TRACK'
          AND source.node_type IN ('MOMENT','ASSOCIATION')
          AND (e.from_node_id IN (SELECT id FROM seed) OR e.to_node_id IN (SELECT id FROM seed))
        ORDER BY e.weight DESC,e.updated_at DESC LIMIT $4
      `, [userId, trackUri, memoryId, Math.max(1, Math.min(Number(limit) || 10, 25))])
      // Moment 本体边与 Association 记录边指向同一歌曲时只保留
      // Association 记录（带明确关联语义与证据），避免重复注入。
      const byPair = new Map()
      for (const row of result.rows) {
        const momentKey = row.memory_kind === 'association'
          ? (row.memory_tags ?? []).find((tag) => tag.startsWith('moment:'))?.slice('moment:'.length) ?? row.memory_id
          : row.memory_id
        const pair = `${momentKey}\u0000${row.target_key}`
        const existing = byPair.get(pair)
        if (!existing || (existing.memory_kind !== 'association' && row.memory_kind === 'association')) byPair.set(pair, row)
      }
      return [...byPair.values()].slice(0, Math.max(1, Math.min(Number(limit) || 10, 25)))
        .map((row) => associationRow(row, { trackUri, memoryId }))
    },
    async rebuildAssociations({ userId }) {
      required(userId, 'userId')
      const memories = await pool.query(`
        SELECT id,kind,content,track_uri,track_title,track_artist,tags
        FROM agent_memories
        WHERE user_id=$1 AND status IN ('candidate','confirmed') AND source IN ('user_statement','user_moment')
      `, [userId])
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        for (const memory of memories.rows) {
          // Profile 不建图关联（默认不参与推荐/关联召回）。
          if (memory.kind === 'profile_fact') continue
          await indexMemoryAssociations(client, {
          userId, memoryId: memory.id, kind: memory.kind === 'moment' ? 'MOMENT' : memory.kind === 'association' ? 'ASSOCIATION' : 'FACT', label: memory.content,
          track: memory.track_uri ? { uri: memory.track_uri, title: memory.track_title, artist: memory.track_artist } : null,
          dimension: memory.tags?.find((tag) => tag.startsWith('dimension:'))?.slice('dimension:'.length) ?? null,
          evidenceId: null,
          })
        }
        await client.query('COMMIT')
        logInfo('memory', 'associations_rebuilt', { userId, memoryCount: memories.rows.length })
        return { indexed: memories.rows.length }
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally { client.release() }
    },
    async search({ userId, query, limit = 5 }) {
      required(userId, 'userId'); required(query, 'query')
      const boundedLimit = Math.max(1, Math.min(Number(limit) || 5, 10))
      const vector = await optionalEmbedding(embeddingProvider, query, logError)
      const result = vector
        ? await pool.query(`
            SELECT m.id, m.kind, m.content, m.status, m.confidence, m.source, m.track_uri, m.track_title, m.track_artist, m.mood, m.tags, m.created_at,
              GREATEST(0, 1 - (m.embedding <=> $2::vector)) AS semantic_score,
              similarity(m.content, $3) AS keyword_score, evidence.items AS evidence
            FROM agent_memories m
            LEFT JOIN LATERAL (
              SELECT jsonb_agg(jsonb_build_object('id',e.id,'type',e.evidence_type,'content',e.content,'occurredAt',e.occurred_at) ORDER BY e.occurred_at) AS items
              FROM memory_evidence e WHERE e.user_id=m.user_id AND e.memory_id=m.id
            ) evidence ON true
            WHERE m.user_id = $1 AND m.status = 'confirmed'
            ORDER BY (0.75 * CASE WHEN m.embedding IS NULL THEN 0 ELSE GREATEST(0, 1 - (m.embedding <=> $2::vector)) END + 0.25 * similarity(m.content, $3)) DESC, m.updated_at DESC
            LIMIT $4
          `, [userId, vectorLiteral(vector), query, boundedLimit])
        : await pool.query(`
            SELECT m.id, m.kind, m.content, m.status, m.confidence, m.source, m.track_uri, m.track_title, m.track_artist, m.mood, m.tags, m.created_at,
              0::double precision AS semantic_score, similarity(m.content, $2) AS keyword_score, evidence.items AS evidence
            FROM agent_memories m
            LEFT JOIN LATERAL (
              SELECT jsonb_agg(jsonb_build_object('id',e.id,'type',e.evidence_type,'content',e.content,'occurredAt',e.occurred_at) ORDER BY e.occurred_at) AS items
              FROM memory_evidence e WHERE e.user_id=m.user_id AND e.memory_id=m.id
            ) evidence ON true
            WHERE m.user_id = $1 AND m.status = 'confirmed'
              AND (m.content % $2 OR m.content ILIKE '%' || $2 || '%')
            ORDER BY similarity(m.content, $2) DESC, m.updated_at DESC
            LIMIT $3
          `, [userId, query, boundedLimit])
      const matches = result.rows.map(memoryRow)
      if (matches.length) await pool.query('UPDATE agent_memories SET last_accessed_at = now() WHERE user_id = $1 AND id = ANY($2::uuid[])', [userId, matches.map((item) => item.id)])
      logInfo('memory', 'search_completed', { userId, query, matchCount: matches.length, mode: vector ? 'hybrid' : 'keyword' })
      return matches
    },
    // Phase 3 历史对话混合检索（设计 5.6 Keyword+Vector）：只查
    // completed 原始对话，带日期/角色/歌曲溯源；无 embedding（未
    // 配置或生成失败）时关键词降级。注入与否由 Context Gate 侧的
    // 相关性阈值/预算裁决，本层只负责召回与模式留痕。
    async searchConversations({ userId, query, limit = 5 }) {
      required(userId, 'userId'); required(query, 'query')
      const boundedLimit = Math.max(1, Math.min(Number(limit) || 5, 10))
      const vector = await optionalEmbedding(embeddingProvider, query, logError)
      const result = vector
        ? await pool.query(`
            SELECT id,role,content,local_date::text AS local_date,exchange_id,track_uri,track_title,track_artist,created_at,
              embedding IS NOT NULL AS has_vector,
              CASE WHEN embedding IS NULL THEN 0 ELSE GREATEST(0, 1 - (embedding <=> $2::vector)) END AS semantic_score,
              similarity(content,$3) AS keyword_score
            FROM conversation_messages
            WHERE user_id=$1 AND status='completed'
              AND ((embedding IS NOT NULL AND (1 - (embedding <=> $2::vector)) > 0.35)
                OR content % $3 OR content ILIKE '%' || $3 || '%')
            ORDER BY CASE WHEN embedding IS NULL THEN similarity(content,$3)
              ELSE 0.6 * GREATEST(0, 1 - (embedding <=> $2::vector)) + 0.4 * similarity(content,$3) END DESC, created_at DESC
            LIMIT $4
          `, [userId, vectorLiteral(vector), query, boundedLimit])
        : await pool.query(`
            SELECT id,role,content,local_date::text AS local_date,exchange_id,track_uri,track_title,track_artist,created_at,
              0::double precision AS semantic_score, similarity(content,$2) AS keyword_score
            FROM conversation_messages
            WHERE user_id=$1 AND status='completed'
              AND (content % $2 OR content ILIKE '%' || $2 || '%')
            ORDER BY similarity(content,$2) DESC, created_at DESC
            LIMIT $3
          `, [userId, query, boundedLimit])
      // 回填期间一页内可能同时出现两种记录，交给 Context Gate 的分数须与 SQL 排序一致。
      const matches = result.rows.map((row) => conversationRow(row, vector && row.has_vector !== false ? 'hybrid' : 'keyword'))
      logInfo('memory', 'conversation_search_completed', {
        userId, queryLength: query.length, matchCount: matches.length,
        mode: vector ? 'hybrid' : 'keyword', limit: boundedLimit,
        matchIds: matches.map((item) => item.id),
      })
      return matches
    },
    async backfillConversationEmbeddings({ userId, limit = 50 } = {}) {
      if (!embeddingProvider) return { scanned: 0, filled: 0 }
      required(userId, 'userId')
      const rows = (await pool.query(
        `SELECT id,content FROM conversation_messages WHERE user_id=$2 AND embedding IS NULL AND status='completed' ORDER BY created_at LIMIT $1`,
        [Math.max(1, Math.min(limit, 200)), userId])).rows
      let filled = 0
      for (const row of rows) {
        const vector = await optionalEmbedding(embeddingProvider, row.content, logError)
        if (!vector) continue
        const updated = await pool.query(`UPDATE conversation_messages SET embedding=$2::vector,embedding_model=$3
          WHERE id=$1 AND user_id=$4 AND embedding IS NULL AND status='completed'`,
          [row.id, vectorLiteral(vector), embeddingProvider.model, userId])
        filled += updated.rowCount
      }
      if (filled) logInfo('memory', 'conversation_embedding_backfilled', { userId, scanned: rows.length, filled })
      return { scanned: rows.length, filled }
    },
    async list({ userId, limit = 50 }) {
      required(userId, 'userId')
      const boundedLimit = Math.max(1, Math.min(Number(limit) || 50, 200))
      const result = await pool.query(`
        SELECT id,kind,content,status,confidence,source,track_uri,track_title,track_artist,mood,tags,created_at,
          0::double precision semantic_score, 0::double precision keyword_score, '[]'::jsonb evidence
        FROM agent_memories WHERE user_id=$1 AND status IN ('candidate','confirmed')
        -- 设置页在此分页结果中筛候选。定时重算的画像不能把待确认记录挤出第一页。
        ORDER BY (status='candidate') DESC, updated_at DESC, id LIMIT $2
      `, [userId, boundedLimit])
      return result.rows.map(memoryRow)
    },
    async softDelete({ userId, id }) {
      required(userId, 'userId'); required(id, 'id')
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const existing = await client.query(
          `SELECT id,kind,content,tags FROM agent_memories WHERE user_id=$1 AND id=$2 AND status<>'deleted' FOR UPDATE`, [userId, id])
        const memory = existing.rows[0]
        if (!memory) { await client.query('COMMIT'); logInfo('memory', 'memory_deleted', { userId, memoryId: id, deleted: false }); return false }
        // 删除传播：本体+向量、证据原文、关联节点/边、派生画像证据引用、
        // 阶段摘要一并失效；只留最小化 tombstone 键防后台重新生成。
        // 派生画像本体由调用方 refreshTasteProfile 重算后 supersede 旧画像。
        // Phase 5：删除不保留完整内容（设计 §5.7 最小化删除标记）：
        // 本体 content/mood/曲目绑定一并擦除，只留状态行 + tombstone 键。
        await client.query(`UPDATE agent_memories SET status='deleted',content='',mood=NULL,track_uri=NULL,track_title=NULL,track_artist=NULL,embedding=NULL,embedding_model=NULL,updated_at=now() WHERE user_id=$1 AND id=$2`, [userId, id])
        await client.query(`DELETE FROM memory_evidence WHERE user_id=$1 AND (memory_id=$2 OR (evidence_type='profile' AND source_id=$2::text))`, [userId, id])
        // Phase 5：派生画像快照可能含被删事实的聚合结果，立即失效
        // （保留 version 行防版本号复用，profile 清空待维护任务重算）。
        await invalidateProfileSnapshot(client, userId)
        await client.query(`UPDATE memory_edges SET status='deleted',updated_at=now() WHERE user_id=$1 AND (from_node_id IN (SELECT id FROM memory_nodes WHERE user_id=$1 AND entity_key=$2) OR to_node_id IN (SELECT id FROM memory_nodes WHERE user_id=$1 AND entity_key=$2))`, [userId, id])
        await client.query(`UPDATE memory_nodes SET status='deleted',updated_at=now() WHERE user_id=$1 AND entity_key=$2`, [userId, id])
        await client.query(`UPDATE daily_analyses SET summary=NULL,analysis=NULL,analysis_status='dirty',updated_at=now() WHERE user_id=$1 AND (summary IS NOT NULL OR analysis IS NOT NULL)`, [userId])
        // Phase 4 删除传播：长期摘要可能含被删内容，立即失效待重生成。
        if (memory.kind !== 'summary') await invalidateSummaries(client, userId)
        // 删除 Moment 传播到其关联记录（本体/证据/节点/边），并留
        // 关联 tombstone 防巩固重建；删除关联本身同理留 assoc 键。
        if (memory.kind === 'moment') await deleteLinkedAssociations(client, userId, memory.id, 'deleted')
        await insertTombstone(client, userId, memoryTombstoneKey(memory), 'deleted')
        await client.query('COMMIT')
        logInfo('memory', 'memory_deleted', { userId, memoryId: id, deleted: true })
        return true
      } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    },
    async rejectMemory({ userId, id }) {
      required(userId, 'userId'); required(id, 'id')
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const existing = await client.query(
          `SELECT id,kind,source,content,tags FROM agent_memories WHERE user_id=$1 AND id=$2 AND status='candidate' FOR UPDATE`, [userId, id])
        const memory = existing.rows[0]
        if (!memory) { await client.query('COMMIT'); return null }
        await client.query(`UPDATE agent_memories SET status='rejected',content='',mood=NULL,track_uri=NULL,track_title=NULL,track_artist=NULL,embedding=NULL,embedding_model=NULL,updated_at=now() WHERE user_id=$1 AND id=$2`, [userId, id])
        await client.query(`UPDATE memory_edges SET status='deleted',updated_at=now() WHERE user_id=$1 AND (from_node_id IN (SELECT id FROM memory_nodes WHERE user_id=$1 AND entity_key=$2) OR to_node_id IN (SELECT id FROM memory_nodes WHERE user_id=$1 AND entity_key=$2))`, [userId, id])
        await client.query(`UPDATE memory_nodes SET status='deleted',updated_at=now() WHERE user_id=$1 AND entity_key=$2`, [userId, id])
        if (memory.kind === 'moment') await deleteLinkedAssociations(client, userId, memory.id, 'rejected')
        await invalidateSummaries(client, userId)
        // 拒绝即不再询问：同键候选不再由抽取/巩固重新生成。
        await insertTombstone(client, userId, memoryTombstoneKey(memory), 'rejected')
        await client.query('COMMIT')
        logInfo('memory', 'memory_rejected', { userId, memoryId: id, kind: memory.kind })
        return { id: memory.id, kind: memory.kind, source: memory.source, status: 'rejected' }
      } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    },
    async updateMemory({ userId, id, content }) {
      required(userId, 'userId'); required(id, 'id')
      const nextContent = required(content, 'content')
      const vector = await optionalEmbedding(embeddingProvider, nextContent, logError)
      const result = await pool.query(`
        UPDATE agent_memories SET content=$3,embedding=$4::vector,embedding_model=$5,updated_at=now()
        WHERE user_id=$1 AND id=$2 AND status IN ('candidate','confirmed')
        RETURNING id,kind,source,status,content
      `, [userId, id, nextContent, vector ? vectorLiteral(vector) : null, vector ? embeddingProvider.model : null])
      const updated = result.rows[0] ?? null
      if (updated) await pool.query(`UPDATE memory_nodes SET label=$3,updated_at=now() WHERE user_id=$1 AND entity_key=$2`, [userId, id, nextContent])
      // 修改来源记录后旧摘要可能失真，失效待巩固重生成。
      if (updated && updated.kind !== 'summary') await invalidateSummaries(pool, userId)
      // Phase 5：派生画像快照同步失效；Moment 改文案时其关联记录
      // 内嵌的经历文本一并更新（向量清空待 backfill），防旧文案残留召回。
      if (updated) await invalidateProfileSnapshot(pool, userId)
      if (updated?.kind === 'moment') {
        const linked = await pool.query(`
          SELECT id,track_title,track_artist FROM agent_memories
          WHERE user_id=$1 AND kind='association' AND status IN ('candidate','confirmed') AND $2=ANY(tags)`, [userId, `moment:${id}`])
        for (const row of linked.rows) {
          const associationContent = `《${row.track_title}》— ${row.track_artist} 与经历关联：${nextContent}`
          await pool.query(`UPDATE agent_memories SET content=$3,embedding=NULL,embedding_model=NULL,updated_at=now() WHERE user_id=$1 AND id=$2`, [userId, row.id, associationContent])
          await pool.query(`UPDATE memory_nodes SET label=$3,updated_at=now() WHERE user_id=$1 AND entity_key=$2`, [userId, row.id, associationContent])
        }
      }
      logInfo('memory', 'memory_updated', { userId, memoryId: id, updated: Boolean(updated) })
      return updated
    },
    async confirmMemory({ userId, id }) {
      required(userId, 'userId'); required(id, 'id')
      // 确认 Moment 同时确认其歌曲-经历关联候选（同一明确表达，
      // 不让用户在设置页确认两次）；单独确认关联本身也走下方主查询。
      await pool.query(`
        UPDATE agent_memories SET status='confirmed',updated_at=now()
        WHERE user_id=$1 AND kind='association' AND status='candidate'
          AND $2=ANY(tags)
          AND EXISTS (SELECT 1 FROM agent_memories moment
            WHERE moment.user_id=$1 AND moment.id::text=$3 AND moment.kind='moment')
      `, [userId, `moment:${id}`, id])
      const result = await pool.query(`
        WITH accepted AS (
          UPDATE agent_memories SET status='confirmed',updated_at=now()
          WHERE user_id=$1 AND id=$2 AND status='candidate'
          RETURNING id,kind,source,supersedes_id
        ), retired AS (
          UPDATE agent_memories SET status='superseded',updated_at=now()
          WHERE user_id=$1 AND id IN (SELECT supersedes_id FROM accepted)
            AND status IN ('candidate','confirmed')
        )
        SELECT id,kind,source FROM accepted
      `, [userId, id])
      const confirmed = result.rows[0] ?? null
      // Phase 5：新确认（及被 supersede 的旧记录）改变摘要/画像
      // 来源集，旧派生结果立即失效，维护任务/巩固再重生成。
      if (confirmed) {
        await invalidateSummaries(pool, userId)
        await invalidateProfileSnapshot(pool, userId)
      }
      logInfo('memory', 'memory_confirmed', { userId, memoryId: id, confirmed: Boolean(confirmed) })
      return confirmed
    },
    // Phase 3 提及冷却落 DB：只记真正注入 Context 的 Moment/Profile
    // （调用方在 Context Gate 选定后调用），跨重启持久；进程内记录
    // 仅作 DB 写失败时的同进程兜底。失败不阻断回复（调用方 catch）。
    async markMemoriesMentioned({ userId, ids, mentionedAt = new Date().toISOString() }) {
      required(userId, 'userId')
      const unique = [...new Set((ids ?? []).filter((id) => typeof id === 'string' && id))]
      if (!unique.length) return 0
      const result = await pool.query(`
        UPDATE agent_memories SET last_mentioned_at=$3
        WHERE user_id=$1 AND id = ANY($2::uuid[]) AND status='confirmed'
          AND kind IN ('moment','profile_fact')
      `, [userId, unique, iso(mentionedAt, 'mentionedAt')])
      logInfo('memory', 'memories_mentioned', { userId, memoryIds: unique, updated: result.rowCount })
      return result.rowCount
    },
    async backfillEmbeddings({ userId, limit = 50 } = {}) {
      if (!embeddingProvider) return { scanned: 0, filled: 0 }
      required(userId, 'userId')
      const rows = (await pool.query(
        `SELECT id,content FROM agent_memories WHERE user_id=$2 AND embedding IS NULL AND status IN ('candidate','confirmed') ORDER BY created_at LIMIT $1`,
        [Math.max(1, Math.min(limit, 200)), userId])).rows
      let filled = 0
      for (const row of rows) {
        const vector = await optionalEmbedding(embeddingProvider, row.content, logError)
        if (!vector) continue
        const updated = await pool.query(`UPDATE agent_memories SET embedding=$2::vector,embedding_model=$3
          WHERE id=$1 AND user_id=$4 AND embedding IS NULL AND status IN ('candidate','confirmed')`,
          [row.id, vectorLiteral(vector), embeddingProvider.model, userId])
        filled += updated.rowCount
      }
      if (filled) logInfo('memory', 'embedding_backfilled', { scanned: rows.length, filled })
      return { scanned: rows.length, filled }
    },
    async listDirtyDays({ userId, limit = 7 }) {
      const result = await pool.query(
        `SELECT local_date::text,time_zone,updated_at::text AS revision FROM daily_analyses WHERE user_id=$1 AND analysis_status='dirty' ORDER BY local_date LIMIT $2`,
        [userId, limit])
      return result.rows.map((row) => ({ localDate: row.local_date, timeZone: row.time_zone, revision: row.revision }))
    },
    async listDayMessages({ userId, localDate }) {
      const result = await pool.query(
        `SELECT id,role,content,track_uri,track_title,track_artist,created_at,exchange_id FROM conversation_messages
         WHERE user_id=$1 AND local_date=$2 AND role='user' AND status='completed' ORDER BY created_at,id`, [userId, localDate])
      return result.rows
    },
    async markDayAnalyzed({ userId, localDate, revision }) {
      // 抽取期间的新消息会再次标脏，不能被本次完成标志覆盖。
      return (await pool.query(`UPDATE daily_analyses SET analysis_status='completed',updated_at=now()
        WHERE user_id=$1 AND local_date=$2 AND analysis_status='dirty' AND updated_at=$3`, [userId, localDate, revision])).rowCount === 1
    },
    async expireCandidates({ userId, days }) {
      required(userId, 'userId')
      if (!Number.isSafeInteger(days) || days < 1) throw new Error('Invalid candidate TTL')
      // Candidate 超期归档（非删除）：不写 tombstone，用户日后重提可再成候选。
      // Phase 5 归档完整流转：本体 archived + 向量清空 + 图节点/边
      // superseded（图状态机无 archived）+ Moment 的关联候选同批
      // 归档，防关联单独被确认后复活已归档经历。confirmed/moment/
      // association 已确认记录永不被 TTL 触碰（status='candidate' 限定）。
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const expired = await client.query(`
          UPDATE agent_memories SET status='archived',embedding=NULL,embedding_model=NULL,updated_at=now()
          WHERE user_id=$1 AND status='candidate' AND updated_at < now()-make_interval(days => $2)
          RETURNING id,kind`, [userId, days])
        const ids = expired.rows.map((row) => row.id)
        let linkedArchived = 0
        for (const row of expired.rows) {
          if (row.kind !== 'moment') continue
          linkedArchived += (await client.query(`
            UPDATE agent_memories SET status='archived',embedding=NULL,embedding_model=NULL,updated_at=now()
            WHERE user_id=$1 AND kind='association' AND status='candidate' AND $2=ANY(tags)`,
            [userId, `moment:${row.id}`])).rowCount
        }
        if (ids.length) {
          await client.query(`
            UPDATE memory_edges SET status='superseded',updated_at=now()
            WHERE user_id=$1 AND status='active' AND (from_node_id IN (SELECT id FROM memory_nodes WHERE user_id=$1 AND entity_key = ANY($2::text[]))
              OR to_node_id IN (SELECT id FROM memory_nodes WHERE user_id=$1 AND entity_key = ANY($2::text[])))`, [userId, ids])
          await client.query(`
            UPDATE memory_nodes SET status='superseded',updated_at=now()
            WHERE user_id=$1 AND status='active' AND entity_key = ANY($2::text[])`, [userId, ids])
        }
        await client.query('COMMIT')
        if (ids.length) logInfo('memory', 'candidates_archived', { userId, archived: ids.length, linkedAssociationsArchived: linkedArchived, ttlDays: days })
        return ids.length
      } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    },
    async deleteAllForUser({ userId }) {
      required(userId, 'userId')
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        if ((await client.query("SELECT to_regclass('mori_threads.checkpoints') AS checkpoints")).rows[0]?.checkpoints) {
          for (const table of ['checkpoint_writes', 'checkpoint_blobs', 'checkpoints']) {
            await client.query(`DELETE FROM mori_threads.${table} WHERE starts_with(thread_id,$1)`, [`[${JSON.stringify(userId)},`])
          }
        }
        for (const table of ['memory_evidence', 'memory_edges', 'memory_nodes', 'agent_memories', 'memory_tombstones', 'memory_jobs', 'conversation_messages', 'listening_events', 'recommendation_events', 'profile_snapshots', 'daily_analyses']) {
          await client.query(`DELETE FROM ${table} WHERE user_id=$1`, [userId])
        }
        await client.query('COMMIT')
      } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
      logInfo('memory', 'all_deleted', { userId })
      return { deleted: true }
    },
    async enqueueMemoryJob({ userId, jobType, sourceRefs = {}, idempotencyKey }) {
      required(userId, 'userId'); required(idempotencyKey, 'idempotencyKey')
      const type = oneOf(jobType, ['post_turn_extraction', 'consolidation', 'memory_maintenance'], 'jobType')
      const result = await pool.query(`
        INSERT INTO memory_jobs (id,user_id,job_type,source_refs,idempotency_key)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (user_id,idempotency_key) DO NOTHING
        RETURNING id,job_type,status,attempts,idempotency_key
      `, [randomUUID(), userId, type, JSON.stringify(sourceRefs ?? {}), idempotencyKey])
      if (result.rows[0]) return jobRow(result.rows[0])
      const existing = await pool.query(
        'SELECT id,job_type,status,attempts,idempotency_key FROM memory_jobs WHERE user_id=$1 AND idempotency_key=$2',
        [userId, idempotencyKey])
      return existing.rows[0] ? { ...jobRow(existing.rows[0]), deduplicated: true } : null
    },
    async nextPendingJobAt({ userId }) {
      required(userId, 'userId')
      const result = await pool.query(`
        SELECT min(COALESCE(next_retry_at, created_at)) AS due_at
        FROM memory_jobs WHERE user_id=$1 AND status='pending'
      `, [userId])
      return result.rows[0]?.due_at ?? null
    },
    async claimMemoryJobs({ userId, limit = 5, now = new Date().toISOString() }) {
      required(userId, 'userId')
      const result = await pool.query(`
        UPDATE memory_jobs SET status='running',attempts=attempts+1,updated_at=now()
        WHERE id IN (
          SELECT id FROM memory_jobs
          WHERE user_id=$1 AND status='pending' AND (next_retry_at IS NULL OR next_retry_at <= $2)
          ORDER BY created_at LIMIT $3 FOR UPDATE SKIP LOCKED
        )
        RETURNING id,job_type,source_refs,status,attempts,idempotency_key
      `, [userId, iso(now, 'now'), Math.max(1, Math.min(Number(limit) || 5, 50))])
      return result.rows.map(jobRow)
    },
    async completeMemoryJob({ userId, id }) {
      required(userId, 'userId'); required(id, 'id')
      // 完成即清空 payload，不在 jobs 表长期复制对话内容。
      return (await pool.query(`UPDATE memory_jobs SET status='completed',source_refs='{}',last_error=NULL,next_retry_at=NULL,updated_at=now()
        WHERE user_id=$1 AND id=$2 AND status='running'`, [userId, id])).rowCount === 1
    },
    async failMemoryJob({ userId, id, error, nextRetryAt = null, dead = false }) {
      required(userId, 'userId'); required(id, 'id')
      return (await pool.query(`UPDATE memory_jobs SET status=$3,last_error=$4,next_retry_at=$5,updated_at=now()
        WHERE user_id=$1 AND id=$2 AND status='running'`,
        [userId, id, dead ? 'failed' : 'pending', String(error ?? 'unknown').slice(0, 500), nextRetryAt ? iso(nextRetryAt, 'nextRetryAt') : null])).rowCount === 1
    },
    async recoverStaleMemoryJobs({ userId, staleBefore }) {
      required(userId, 'userId')
      // 启动恢复：进程崩溃时 running 任务回到 pending，幂等写入保证重跑安全。
      return (await pool.query(`UPDATE memory_jobs SET status='pending',next_retry_at=NULL,updated_at=now()
        WHERE user_id=$1 AND status='running' AND updated_at < $2`, [userId, iso(staleBefore, 'staleBefore')])).rowCount
    },
    /** Phase 5 可观测性：DB 侧记忆指标原始计数（比率口径见
     * memory-stats.summarizeMemoryStats，日志侧 gate/召回/缓存
     * 计数由调用方按日志汇总后并入）。 */
    async memoryStats({ userId } = {}) {
      required(userId, 'userId')
      const [status, kind, jobs, misc] = await Promise.all([
        pool.query('SELECT status,count(*)::integer AS count FROM agent_memories WHERE user_id=$1 GROUP BY status', [userId]),
        pool.query('SELECT kind,count(*)::integer AS count FROM agent_memories WHERE user_id=$1 GROUP BY kind', [userId]),
        pool.query('SELECT status,count(*)::integer AS count FROM memory_jobs WHERE user_id=$1 GROUP BY status', [userId]),
        pool.query(`SELECT
          (SELECT count(*)::integer FROM memory_tombstones WHERE user_id=$1) AS tombstones,
          (SELECT version FROM profile_snapshots WHERE user_id=$1) AS profile_version,
          (SELECT count(*)::integer FROM conversation_messages WHERE user_id=$1) AS conversations,
          (SELECT count(*)::integer FROM listening_events WHERE user_id=$1) AS listening_events,
          (SELECT count(*)::integer FROM recommendation_events WHERE user_id=$1) AS recommendation_events`, [userId]),
      ])
      const toMap = (rows, key) => Object.fromEntries(rows.map((row) => [row[key], Number(row.count) || 0]))
      const row = misc.rows[0] ?? {}
      return {
        statusCounts: toMap(status.rows, 'status'),
        kindCounts: toMap(kind.rows, 'kind'),
        jobCounts: toMap(jobs.rows, 'status'),
        tombstoneCount: Number(row.tombstones) || 0,
        profileVersion: row.profile_version == null ? null : Number(row.profile_version),
        conversationCount: Number(row.conversations) || 0,
        listeningEventCount: Number(row.listening_events) || 0,
        recommendationEventCount: Number(row.recommendation_events) || 0,
      }
    },
    async health() {
      const result = await pool.query('SELECT current_database() AS database, extversion FROM pg_extension WHERE extname = $1', ['vector'])
      return { available: true, backend: 'postgres_pgvector', database: result.rows[0]?.database ?? null, pgvectorVersion: result.rows[0]?.extversion ?? null, embeddingModel: embeddingProvider?.model ?? null }
    },
    close: () => injectedPool ? Promise.resolve() : pool.end(),
  }
}

export function createUnavailableMemoryRepository(reason) {
  return {
    available: false,
    backend: 'unavailable',
    reason,
    appendConversationMessage: async () => ({ stored: false, reason }),
    appendListeningEvent: async () => ({ stored: false, reason }),
    recordRecommendationEvent: async () => ({ stored: false, reason }),
    getLatestRecommendationEvent: async () => null,
    listListeningEvents: async () => [],
    getOrUpdateProfileSnapshot: async () => ({ version: 0 }),
    createMoment: async () => ({ stored: false, reason }),
    upsertMusicFact: async () => ({ stored: false, reason }),
    createMusicMoment: async () => ({ stored: false, reason }),
    retrieveRelevant: async () => [],
    listActiveMusicFacts: async () => [],
    refreshTasteProfile: async () => [],
    listTasteProfile: async () => [],
    refreshLongTermSummary: async () => null,
    getLongTermSummary: async () => null,
    retrieveAssociations: async () => [],
    markMemoriesMentioned: async () => 0,
    rebuildAssociations: async () => ({ indexed: 0 }),
    search: async () => [],
    searchConversations: async () => [],
    backfillConversationEmbeddings: async () => ({ scanned: 0, filled: 0 }),
    list: async () => [],
    softDelete: async () => false,
    rejectMemory: async () => null,
    updateMemory: async () => null,
    expireCandidates: async () => 0,
    enqueueMemoryJob: async () => null,
    claimMemoryJobs: async () => [],
    completeMemoryJob: async () => false,
    failMemoryJob: async () => false,
    recoverStaleMemoryJobs: async () => 0,
    confirmMemory: async () => null,
    backfillEmbeddings: async () => ({ scanned: 0, filled: 0 }),
    listDirtyDays: async () => [], listDayMessages: async () => [], markDayAnalyzed: async () => {},
    deleteAllForUser: async () => ({ deleted: false }),
    memoryStats: async () => null,
    health: async () => ({ available: false, backend: 'unavailable', reason }),
    close: async () => {},
  }
}

function factTombstoneKey(value, factKey) {
  return factKey ?? `content:${normalizeFactKeyPart(value.category)}:${normalizeFactKeyPart(value.content)}`
}
function memoryTombstoneKey(memory) {
  if (memory.kind === 'summary') return 'summary:long_term'
  if (memory.kind === 'moment') return `moment:${memory.id}`
  if (memory.kind === 'association') {
    return (memory.tags ?? []).find((tag) => tag.startsWith('assoc_key:')) ?? `association:${memory.id}`
  }
  const factKey = (memory.tags ?? []).find((tag) => tag.startsWith('fact_key:'))
  if (factKey) return factKey
  const category = (memory.tags ?? []).find((tag) => ['preference', 'dislike', 'music_fact', 'profile_fact'].includes(tag)) ?? 'preference'
  return `content:${normalizeFactKeyPart(category)}:${normalizeFactKeyPart(memory.content)}`
}
async function isTombstoned(client, userId, tombstoneKey) {
  if (!tombstoneKey) return false
  const result = await client.query(
    'SELECT 1 FROM memory_tombstones WHERE user_id=$1 AND tombstone_key=$2 LIMIT 1', [userId, tombstoneKey])
  return Boolean(result.rows?.[0])
}
async function insertTombstone(client, userId, tombstoneKey, reason) {
  await client.query(`
    INSERT INTO memory_tombstones (id,user_id,tombstone_key,reason) VALUES ($1,$2,$3,$4)
    ON CONFLICT (user_id,tombstone_key) DO UPDATE SET reason=EXCLUDED.reason
  `, [randomUUID(), userId, tombstoneKey, reason])
}

/** 长期摘要失效（删除传播）：archived 非 deleted，巩固可重生成；
 * 用户显式删除摘要本身走 tombstone，不经此路径。 */
async function invalidateSummaries(client, userId) {
  return (await client.query(
    `UPDATE agent_memories SET status='archived',embedding=NULL,embedding_model=NULL,updated_at=now()
     WHERE user_id=$1 AND kind='summary' AND status='confirmed'`, [userId])).rowCount
}

/** 派生画像快照失效：清空 profile 并置无效指纹，保留 version 行
 * 防版本号复用；下次 loadRecommendationContext 指纹不同自动重算
 * 并递增版本。删除/修改/确认来源记录时调用。 */
async function invalidateProfileSnapshot(client, userId) {
  return (await client.query(
    `UPDATE profile_snapshots SET profile='{}',fingerprint='invalidated',updated_at=now() WHERE user_id=$1`,
    [userId])).rowCount
}

async function markDayDirty(client, userId, localDate, timeZone) {
  await client.query(`
    INSERT INTO daily_analyses (user_id, local_date, time_zone, analysis_status, updated_at)
    VALUES ($1,$2,$3,'dirty',now())
    ON CONFLICT (user_id, local_date) DO UPDATE SET analysis_status = 'dirty', time_zone = EXCLUDED.time_zone, updated_at = now()
  `, [userId, localDate, timeZone])
}

async function upsertNode(client, userId, nodeType, entityKey, label, properties) {
  const result = await client.query(`
    INSERT INTO memory_nodes (id, user_id, node_type, entity_key, label, properties)
    VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (user_id, node_type, entity_key) DO UPDATE SET label = EXCLUDED.label, properties = memory_nodes.properties || EXCLUDED.properties, updated_at = now()
    RETURNING id
  `, [randomUUID(), userId, nodeType, entityKey, label, properties])
  return result.rows[0].id
}

async function connect(client, userId, fromNodeId, relation, toNodeId, evidenceId, weight, properties) {
  await client.query(`
    INSERT INTO memory_edges (id, user_id, from_node_id, relation, to_node_id, evidence_id, weight, properties)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (user_id, from_node_id, relation, to_node_id, evidence_id)
    DO UPDATE SET weight = EXCLUDED.weight, properties = memory_edges.properties || EXCLUDED.properties, status = 'active', updated_at = now()
  `, [randomUUID(), userId, fromNodeId, relation, toNodeId, evidenceId, weight, properties])
}

async function refreshFrequentTrackGraph(pool, userId, track) {
  const count = await pool.query(`
    SELECT count(*)::integer AS plays FROM listening_events
    WHERE user_id = $1 AND track_uri = $2 AND event_type = 'completed'
  `, [userId, track.uri])
  const plays = count.rows[0]?.plays ?? 0
  // “经常听”必须由重复行为支持；单次播放只保留为事实，不提前上升为偏好关系。
  if (plays < 3) return
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const userNode = await upsertNode(client, userId, 'USER', userId, 'Mori 用户', {})
    const trackNode = await upsertNode(client, userId, 'CATALOG_TRACK', track.uri, track.title, { artist: track.artist, isrc: track.isrc ?? null, completedPlays: plays })
    const artistNode = await upsertNode(client, userId, 'ARTIST', track.artist, track.artist, {})
    await connectAggregate(client, userId, userNode, 'LISTENS_OFTEN', trackNode, Math.min(1, plays / 10), { completedPlays: plays })
    await connectAggregate(client, userId, trackNode, 'PERFORMED_BY', artistNode, 1, {})
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

async function connectAggregate(client, userId, fromNodeId, relation, toNodeId, weight, properties) {
  const existing = await client.query(`
    SELECT id FROM memory_edges
    WHERE user_id=$1 AND from_node_id=$2 AND relation=$3 AND to_node_id=$4 AND evidence_id IS NULL
    LIMIT 1
  `, [userId, fromNodeId, relation, toNodeId])
  if (existing.rows[0]) {
    await client.query('UPDATE memory_edges SET weight=$2, properties=$3, status=\'active\', updated_at=now() WHERE id=$1', [existing.rows[0].id, weight, properties])
  } else {
    await client.query(`INSERT INTO memory_edges (id,user_id,from_node_id,relation,to_node_id,weight,properties) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), userId, fromNodeId, relation, toNodeId, weight, properties])
  }
}

async function optionalEmbedding(provider, text, logError) {
  if (!provider) return null
  try { return await provider.embed(text) }
  catch (error) { logError('memory', 'embedding_failed', error, { model: provider.model }); return null }
}

async function countEvidence(client, userId, memoryId) {
  const result = await client.query(
    'SELECT count(*)::integer AS count FROM memory_evidence WHERE user_id=$1 AND memory_id=$2',
    [userId, memoryId])
  return result.rows?.[0]?.count ?? null
}

async function insertEvidence(client, { id = randomUUID(), userId, memoryId, type, sourceId, content, occurredAt }) {
  const inserted = await client.query(`
    INSERT INTO memory_evidence (id,user_id,memory_id,evidence_type,source_id,content,occurred_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (user_id,memory_id,evidence_type,source_id) DO NOTHING
    RETURNING id
  `, [id, userId, memoryId, type, sourceId, content, occurredAt])
  if (inserted.rows?.[0]?.id) return inserted.rows[0].id
  const existing = await client.query(`SELECT id FROM memory_evidence WHERE user_id=$1 AND memory_id=$2 AND evidence_type=$3 AND source_id=$4`, [userId, memoryId, type, sourceId])
  return existing.rows[0]?.id ?? null
}

/**
 * Phase 3 Music Association 记录（统一 agent_memories，kind=
 * association）：只由已校验 Moment（evidence 可定位+绑定歌曲）或
 * 用户主动保存 Moment 建立，禁止由播放共现/行为推断。tags 带
 * moment:<id>（级联确认/删除）与 assoc_key（tombstone/去重）；
 * 同一 Moment+歌曲重复写入合并为一条，状态只升不降（candidate
 * 不覆盖 confirmed）。图边 ABOUT_TRACK 供双向召回，证据与 Moment
 * 共用来源消息。
 */
async function insertAssociationRecord(client, { userId, momentId, momentContent, track, status, source, evidenceContent, evidenceSourceId, occurredAt }, embeddingProvider, logError) {
  const assocKey = `assoc_key:${momentId}:${track.uri}`
  if (await isTombstoned(client, userId, assocKey)) return null
  const existing = await client.query(`
    SELECT id,status FROM agent_memories
    WHERE user_id=$1 AND kind='association' AND status IN ('candidate','confirmed') AND $2=ANY(tags)
    ORDER BY updated_at DESC LIMIT 1
  `, [userId, assocKey])
  const content = `《${track.title}》— ${track.artist} 与经历关联：${momentContent}`
  let id = existing.rows[0]?.id ?? null
  let finalStatus = existing.rows[0]?.status ?? status
  if (id) {
    if (status === 'confirmed' && finalStatus === 'candidate') {
      await client.query(`UPDATE agent_memories SET status='confirmed',updated_at=now() WHERE user_id=$1 AND id=$2`, [userId, id])
      finalStatus = 'confirmed'
    }
  } else {
    id = randomUUID()
    const vector = await optionalEmbedding(embeddingProvider, content, logError)
    await client.query(`
      INSERT INTO agent_memories
        (id,user_id,kind,content,status,confidence,source,track_uri,track_title,track_artist,tags,embedding,embedding_model,created_at,updated_at)
      VALUES ($1,$2,'association',$3,$4,1,$5,$6,$7,$8,$9,$10::vector,$11,$12,$12)
    `, [id, userId, content, status, source, track.uri, track.title, track.artist,
      ['association', `moment:${momentId}`, assocKey], vector ? vectorLiteral(vector) : null,
      vector ? embeddingProvider.model : null, occurredAt])
  }
  const evidenceId = await insertEvidence(client, { userId, memoryId: id, type: 'message', sourceId: evidenceSourceId, content: evidenceContent, occurredAt })
  const associationNode = await upsertNode(client, userId, 'ASSOCIATION', id, content, { momentId })
  const trackNode = await upsertNode(client, userId, 'CATALOG_TRACK', track.uri, track.title, { artist: track.artist })
  if (evidenceId) await connect(client, userId, associationNode, 'ABOUT_TRACK', trackNode, evidenceId, 1, { explicit: true })
  else await connectAggregate(client, userId, associationNode, 'ABOUT_TRACK', trackNode, 1, { explicit: true })
  return { id, status: finalStatus }
}

async function deleteLinkedAssociations(client, userId, momentId, reason) {
  const linked = await client.query(`
    SELECT id,tags FROM agent_memories
    WHERE user_id=$1 AND kind='association' AND status<>'deleted' AND $2=ANY(tags)
  `, [userId, `moment:${momentId}`])
  for (const row of linked.rows) {
    await client.query(`UPDATE agent_memories SET status='deleted',content='',mood=NULL,track_uri=NULL,track_title=NULL,track_artist=NULL,embedding=NULL,embedding_model=NULL,updated_at=now() WHERE user_id=$1 AND id=$2`, [userId, row.id])
    await client.query(`DELETE FROM memory_evidence WHERE user_id=$1 AND memory_id=$2`, [userId, row.id])
    await client.query(`UPDATE memory_edges SET status='deleted',updated_at=now() WHERE user_id=$1 AND (from_node_id IN (SELECT id FROM memory_nodes WHERE user_id=$1 AND entity_key=$2) OR to_node_id IN (SELECT id FROM memory_nodes WHERE user_id=$1 AND entity_key=$2))`, [userId, row.id])
    await client.query(`UPDATE memory_nodes SET status='deleted',updated_at=now() WHERE user_id=$1 AND entity_key=$2`, [userId, row.id])
    const assocKey = (row.tags ?? []).find((tag) => tag.startsWith('assoc_key:'))
    if (assocKey) await insertTombstone(client, userId, assocKey, reason)
  }
  return linked.rows.length
}

async function indexMemoryAssociations(client, { userId, memoryId, kind, label, track, dimension = null, evidenceId = null }) {
  const userNode = await upsertNode(client, userId, 'USER', userId, 'Mori 用户', {})
  const memoryNode = await upsertNode(client, userId, kind, memoryId, label, {})
  await connectAggregate(client, userId, userNode, kind === 'MOMENT' ? 'SAVED_MOMENT' : 'HAS_FACT', memoryNode, 1, {})
  if (track) {
    const trackNode = await upsertNode(client, userId, 'CATALOG_TRACK', track.uri, track.title, { artist: track.artist })
    if (evidenceId) await connect(client, userId, memoryNode, 'ABOUT_TRACK', trackNode, evidenceId, 1, {})
    else await connectAggregate(client, userId, memoryNode, 'ABOUT_TRACK', trackNode, 1, {})
  }
  if (dimension) {
    const dimensionNode = await upsertNode(client, userId, 'TASTE_DIMENSION', dimension, dimension, {})
    if (evidenceId) await connect(client, userId, memoryNode, 'DESCRIBES_TASTE', dimensionNode, evidenceId, 1, {})
    else await connectAggregate(client, userId, memoryNode, 'DESCRIBES_TASTE', dimensionNode, 1, {})
  }
}

function conversationInput(input) {
  const createdAt = iso(input.createdAt, 'createdAt'); const timeZone = validTimeZone(input.timeZone)
  return { id: input.id ?? randomUUID(), userId: required(input.userId, 'userId'), exchangeId: required(input.exchangeId, 'exchangeId'),
    role: oneOf(input.role, ['user', 'assistant'], 'role'), content: required(input.content, 'content'), status: oneOf(input.status, ['pending', 'completed', 'failed'], 'status'),
    track: optionalTrack(input.track), timeZone, createdAt, localDate: localDate(createdAt, timeZone) }
}
function listeningInput(input) {
  const occurredAt = iso(input.occurredAt, 'occurredAt'); const timeZone = validTimeZone(input.timeZone)
  const value = { eventId: input.eventId ?? randomUUID(), userId: required(input.userId, 'userId'), type: oneOf(input.type, ['started', 'progress', 'paused', 'completed', 'skipped'], 'type'),
    source: oneOf(input.source ?? 'unknown', ['user_selected', 'agent_selected', 'autoplay', 'unknown'], 'source'), track: requiredTrack(input.track),
    positionMs: nonNegative(input.positionMs, 'positionMs'), durationMs: nonNegative(input.durationMs, 'durationMs'), timeZone, occurredAt, localDate: localDate(occurredAt, timeZone),
    recommendationId: optionalId(input.recommendationId), actionId: optionalId(input.actionId), idempotencyKey: optionalId(input.idempotencyKey) }
  // 显式 behaviorKind 只接受权重表内取值；否则按 type+source+位置分类，
  // 确定不了就是 unknown，不编造行为来源。
  value.behaviorKind = BEHAVIOR_KINDS.includes(input.behaviorKind) ? input.behaviorKind : classifyBehavior(value)
  return value
}
function optionalId(value) { return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null }
function recommendationEventInput(input) {
  if (!input || typeof input !== 'object') throw new Error('recommendation event 必须是对象')
  const jsonObject = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    recommendationId: required(input.recommendationId, 'recommendationId'),
    userId: required(input.userId, 'userId'),
    actionId: required(input.actionId, 'actionId'),
    exchangeId: optionalId(input.exchangeId),
    sessionId: optionalId(input.sessionId),
    intent: oneOf(input.intent, ['SEARCH', 'RECOMMEND'], 'intent'),
    query: typeof input.query === 'string' ? input.query.slice(0, 500) : '',
    effectiveConstraints: input.effectiveConstraints && typeof input.effectiveConstraints === 'object' ? input.effectiveConstraints : null,
    profileVersion: Number.isInteger(input.profileVersion) ? input.profileVersion : null,
    candidateCount: Number.isInteger(input.candidateCount) && input.candidateCount >= 0 ? input.candidateCount : null,
    scoringDetails: jsonObject(input.scoringDetails),
    selectedTrack: input.selectedTrack ? requiredTrack(input.selectedTrack) : null,
    executionResult: jsonObject(input.executionResult),
    occurredAt: iso(input.occurredAt ?? new Date().toISOString(), 'occurredAt'),
  }
}
function recommendationEventRow(row) {
  return { recommendationId: row.recommendation_id, actionId: row.action_id, exchangeId: row.exchange_id, sessionId: row.session_id,
    intent: row.intent, query: row.query, effectiveConstraints: row.effective_constraints ?? null,
    profileVersion: row.profile_version ?? null, candidateCount: row.candidate_count ?? null,
    scoringDetails: row.scoring_details ?? {}, selectedTrack: row.selected_track ?? null,
    executionResult: row.execution_result ?? {}, occurredAt: row.occurred_at }
}
function listeningEventRow(row) {
  return { eventId: row.event_id, type: row.event_type, source: row.source, positionMs: row.position_ms, durationMs: row.duration_ms,
    track: { uri: row.track_uri, isrc: row.track_isrc ?? undefined, title: row.track_title, artist: row.track_artist },
    recommendationId: row.recommendation_id ?? null, behaviorKind: row.behavior_kind ?? null, actionId: row.action_id ?? null,
    occurredAt: row.occurred_at }
}
function momentInput(input) {
  return { id: required(input.id, 'id'), userId: required(input.userId, 'userId'), content: required(input.content, 'content'), mood: required(input.mood, 'mood'),
    tags: Array.isArray(input.tags) ? input.tags.map(String).slice(0, 20) : [], track: optionalTrack(input.track), createdAt: iso(input.createdAt, 'createdAt'), evidenceId: input.evidenceId }
}
function musicFactInput(input) {
  const confidence = Number(input.confidence ?? 1)
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('confidence 无效')
  const category = oneOf(input.category, ['preference', 'dislike', 'music_fact', 'profile_fact'], 'category')
  // Phase 4 最小 schema：scene 存 tags（scene:<name>），不加列；
  // scope 由 scene 派生。形状非法直接抛错，不落半截情境记录。
  const scene = input.scene == null ? null : normalizeSceneName(input.scene)
  if (input.scene != null && !scene) throw new Error('scene 无效')
  if (input.scope != null && !['long_term', 'contextual'].includes(input.scope)) throw new Error('scope 无效')
  if (input.scope === 'contextual' && !scene) throw new Error('contextual 偏好必须带 scene')
  if (scene && input.scope === 'long_term') throw new Error('scene 与 long_term scope 冲突')
  if (scene && !['preference', 'dislike'].includes(category)) throw new Error('只有音乐偏好可以带 scene')
  return {
    scope: scene ? 'contextual' : 'long_term',
    scene,
    // 统一记录 kind（设计 6.3）：profile_fact 独立 kind，其余音乐
    // 事实仍为 preference kind + category tag 区分方向。
    kind: category === 'profile_fact' ? 'profile_fact' : 'preference',
    userId: required(input.userId, 'userId'),
    category,
    content: required(input.content, 'content'),
    // Profile 的 attribute 是 Profile Key；抽取把 key 放在 dimension
    // 时在此归一，dimension 本身不落 tag，避免污染音乐维度语义。
    dimension: category === 'profile_fact' ? null : input.dimension ? required(input.dimension, 'dimension') : null,
    attribute: input.attribute ? required(input.attribute, 'attribute')
      : category === 'profile_fact' && input.dimension ? required(input.dimension, 'dimension') : null,
    sourceMessageId: required(input.sourceMessageId, 'sourceMessageId'),
    // exchangeId 只供日志关联（Phase 0），不落库；调用方没传时为 null。
    exchangeId: input.exchangeId ? required(input.exchangeId, 'exchangeId') : null,
    evidence: required(input.evidence, 'evidence'),
    track: category === 'profile_fact' ? null : optionalTrack(input.track),
    confidence,
    confirmed: input.confirmed === true,
    bypassTombstone: input.bypassTombstone === true,
    supersedesId: input.supersedesId ? required(input.supersedesId, 'supersedesId') : null,
    createdAt: iso(input.createdAt, 'createdAt'),
  }
}
function musicMomentInput(input) {
  if (!Array.isArray(input.sourceMessageIds) || input.sourceMessageIds.length === 0) throw new Error('sourceMessageIds 不能为空')
  return {
    id: input.id ? required(input.id, 'id') : randomUUID(),
    userId: required(input.userId, 'userId'),
    summary: required(input.summary, 'summary'),
    userReflection: input.userReflection ? required(input.userReflection, 'userReflection') : null,
    sourceMessageIds: [...new Set(input.sourceMessageIds.map((value) => required(value, 'sourceMessageIds[]')))].slice(0, 50),
    track: optionalTrack(input.track),
    confirmed: input.confirmed === true,
    occurredAt: iso(input.occurredAt, 'occurredAt'),
  }
}
function conversationRow(row, mode) {
  const semanticScore = Number(row.semantic_score) || 0
  const keywordScore = Number(row.keyword_score) || 0
  return {
    id: row.id, role: row.role, content: row.content, localDate: row.local_date,
    exchangeId: row.exchange_id, createdAt: row.created_at,
    score: mode === 'hybrid' ? 0.6 * semanticScore + 0.4 * keywordScore : keywordScore,
    semanticScore, keywordScore, mode,
    matchReason: mode === 'keyword' ? 'KEYWORD' : semanticScore > 0.35 && keywordScore > 0 ? 'HYBRID' : semanticScore > 0.35 ? 'SEMANTIC' : 'KEYWORD',
    ...(row.track_uri ? { track: { uri: row.track_uri, title: row.track_title, artist: row.track_artist } } : {}),
  }
}
function jobRow(row) { return { id: row.id, jobType: row.job_type, sourceRefs: row.source_refs ?? {}, status: row.status, attempts: Number(row.attempts) || 0, idempotencyKey: row.idempotency_key } }
function memoryRow(row) { return { id: row.id, kind: row.kind, content: row.content, status: row.status, confidence: Number(row.confidence), source: row.source,
  scope: memoryScope(row), scene: memoryScene(row),
  score: Number(row.recall_score ?? Math.max(Number(row.semantic_score) || 0, Number(row.keyword_score) || 0)), mood: row.mood ?? undefined, tags: row.tags ?? [], createdAt: row.created_at,
  ...(row.match_reason ? { matchReason: row.match_reason } : {}),
  ...(row.last_mentioned_at ? { lastMentionedAt: row.last_mentioned_at } : {}),
  evidence: row.evidence ?? [],
  ...(row.track_uri ? { track: { uri: row.track_uri, title: row.track_title, artist: row.track_artist } } : {}) } }
function profileRow(row) {
  const tags = row.tags ?? []
  return {
    id: row.id,
    dimension: tags.find((tag) => tag.startsWith('dimension:'))?.slice('dimension:'.length) ?? 'unknown',
    attribute: tags.find((tag) => tag.startsWith('attribute:'))?.slice('attribute:'.length) ?? null,
    stance: tags.find((tag) => tag.startsWith('stance:'))?.slice('stance:'.length) ?? 'mixed',
    summary: String(row.content).replace(/^[^:]+:/u, ''),
    confidence: Number(row.confidence),
    evidenceIds: row.evidence_ids ?? [],
    updatedAt: row.updated_at,
  }
}
function profileIdentity(tags = []) {
  const dimension = tags.find((tag) => tag.startsWith('dimension:'))?.slice('dimension:'.length) ?? 'unknown'
  const attribute = tags.find((tag) => tag.startsWith('attribute:'))?.slice('attribute:'.length) ?? ''
  return `${dimension}\u0000${attribute}`
}
function associationRow(row, seed = {}) {
  return {
    relation: row.relation,
    weight: Number(row.weight),
    source: { type: row.source_type, key: row.source_key, label: row.source_label },
    target: { type: row.target_type, key: row.target_key, label: row.target_label },
    properties: row.properties ?? {},
    // 溯源：关联记录本体（confirmed 才返回）与证据原文，Context
    // 注入时带来源，不把图边本身当无来源事实。
    memoryId: row.memory_id ?? row.source_key,
    kind: row.memory_kind ?? null,
    status: row.memory_status ?? null,
    memorySource: row.memory_source ?? null,
    content: row.memory_content ?? row.source_label,
    direction: seed.memoryId && row.source_key === seed.memoryId ? 'moment_to_track'
      : seed.trackUri && row.target_key === seed.trackUri ? 'track_to_moment' : 'association',
    ...(row.evidence_id ? { evidence: [{ id: row.evidence_id, type: 'message', content: row.evidence_content, occurredAt: row.evidence_occurred_at }] } : {}),
  }
}
function optionalTrack(value) { return value ? requiredTrack(value) : null }
function requiredTrack(value) { if (!value || typeof value !== 'object') throw new Error('track 必须是对象'); return { uri: required(value.uri, 'track.uri'), title: required(value.title, 'track.title'), artist: required(value.artist, 'track.artist'), ...(value.isrc ? { isrc: String(value.isrc) } : {}) } }
function required(value, name) { if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`); return value.trim() }
function oneOf(value, values, name) { if (!values.includes(value)) throw new Error(`${name} 无效`); return value }
function nonNegative(value, name) { const number = Number(value); if (!Number.isFinite(number) || number < 0) throw new Error(`${name} 无效`); return Math.round(number) }
function iso(value, name) { const date = new Date(value); if (!value || Number.isNaN(date.valueOf())) throw new Error(`${name} 无效`); return date.toISOString() }
function validTimeZone(value) { const zone = required(value, 'timeZone'); try { new Intl.DateTimeFormat('en', { timeZone: zone }).format() } catch { throw new Error('timeZone 无效') } return zone }
function localDate(value, timeZone) { const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(value)); const get = (type) => parts.find((part) => part.type === type)?.value; return `${get('year')}-${get('month')}-${get('day')}` }
function vectorLiteral(vector) { return `[${vector.join(',')}]` }
