CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS conversation_messages (
  id uuid PRIMARY KEY,
  user_id text NOT NULL,
  local_date date NOT NULL,
  time_zone text NOT NULL,
  exchange_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  track_uri text,
  track_title text,
  track_artist text,
  created_at timestamptz NOT NULL,
  UNIQUE (user_id, exchange_id, role)
);
CREATE INDEX IF NOT EXISTS conversation_messages_user_day_idx ON conversation_messages (user_id, local_date, created_at);

CREATE TABLE IF NOT EXISTS listening_events (
  event_id uuid PRIMARY KEY,
  user_id text NOT NULL,
  local_date date NOT NULL,
  time_zone text NOT NULL,
  track_uri text NOT NULL,
  track_isrc text,
  track_title text NOT NULL,
  track_artist text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('started', 'progress', 'paused', 'completed', 'skipped')),
  position_ms integer NOT NULL CHECK (position_ms >= 0),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  source text NOT NULL CHECK (source IN ('user_selected', 'agent_selected', 'autoplay', 'unknown')),
  occurred_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS listening_events_user_day_idx ON listening_events (user_id, local_date, occurred_at);
CREATE INDEX IF NOT EXISTS listening_events_user_track_idx ON listening_events (user_id, track_uri, occurred_at);

CREATE TABLE IF NOT EXISTS daily_analyses (
  user_id text NOT NULL,
  local_date date NOT NULL,
  time_zone text NOT NULL,
  analysis_status text NOT NULL DEFAULT 'dirty' CHECK (analysis_status IN ('dirty', 'analyzing', 'completed', 'failed')),
  source_digest text NOT NULL DEFAULT '',
  summary text,
  analysis jsonb,
  embedding vector(__EMBEDDING_DIMENSIONS__),
  embedding_model text,
  analysis_version text,
  analyzed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_date)
);

CREATE TABLE IF NOT EXISTS agent_memories (
  id uuid PRIMARY KEY,
  user_id text NOT NULL,
  kind text NOT NULL,
  content text NOT NULL,
  status text NOT NULL CHECK (status IN ('candidate', 'confirmed', 'superseded', 'deleted', 'rejected', 'archived')),
  confidence double precision NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  source text NOT NULL,
  track_uri text,
  track_title text,
  track_artist text,
  mood text,
  tags text[] NOT NULL DEFAULT '{}',
  embedding vector(__EMBEDDING_DIMENSIONS__),
  embedding_model text,
  supersedes_id uuid REFERENCES agent_memories(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_accessed_at timestamptz
);
CREATE INDEX IF NOT EXISTS agent_memories_user_status_idx ON agent_memories (user_id, kind, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS agent_memories_search_idx ON agent_memories USING gin (to_tsvector('simple', content));
CREATE INDEX IF NOT EXISTS agent_memories_trgm_idx ON agent_memories USING gin (content gin_trgm_ops);
CREATE INDEX IF NOT EXISTS agent_memories_embedding_idx ON agent_memories USING hnsw (embedding vector_cosine_ops) WHERE embedding IS NOT NULL;

CREATE TABLE IF NOT EXISTS memory_evidence (
  id uuid PRIMARY KEY,
  user_id text NOT NULL,
  memory_id uuid NOT NULL REFERENCES agent_memories(id) ON DELETE CASCADE,
  evidence_type text NOT NULL CHECK (evidence_type IN ('message', 'moment', 'playback', 'profile')),
  source_id text NOT NULL,
  content text NOT NULL,
  occurred_at timestamptz NOT NULL,
  UNIQUE (user_id, memory_id, evidence_type, source_id)
);
CREATE INDEX IF NOT EXISTS memory_evidence_memory_idx ON memory_evidence (user_id, memory_id, occurred_at);

CREATE TABLE IF NOT EXISTS memory_nodes (
  id uuid PRIMARY KEY,
  user_id text NOT NULL,
  node_type text NOT NULL,
  entity_key text NOT NULL,
  label text NOT NULL,
  properties jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, node_type, entity_key)
);

CREATE TABLE IF NOT EXISTS memory_edges (
  id uuid PRIMARY KEY,
  user_id text NOT NULL,
  from_node_id uuid NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
  relation text NOT NULL,
  to_node_id uuid NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
  evidence_id uuid REFERENCES memory_evidence(id) ON DELETE SET NULL,
  weight double precision NOT NULL DEFAULT 1 CHECK (weight >= 0 AND weight <= 1),
  properties jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, from_node_id, relation, to_node_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS memory_edges_from_idx ON memory_edges (user_id, from_node_id, relation, status);
CREATE INDEX IF NOT EXISTS memory_edges_to_idx ON memory_edges (user_id, to_node_id, relation, status);

-- M6: 已有库的 status 约束补 rejected/archived（CREATE TABLE IF NOT EXISTS 不改旧表）。
ALTER TABLE agent_memories DROP CONSTRAINT IF EXISTS agent_memories_status_check;
ALTER TABLE agent_memories ADD CONSTRAINT agent_memories_status_check
  CHECK (status IN ('candidate', 'confirmed', 'superseded', 'deleted', 'rejected', 'archived'));

-- M6 删除/拒绝标记：只保留最小化键（fact_key 或 moment 来源键），
-- 不保留已删内容；抽取与巩固写入前查此表，防止后台重新生成。
CREATE TABLE IF NOT EXISTS memory_tombstones (
  id uuid PRIMARY KEY,
  user_id text NOT NULL,
  tombstone_key text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('deleted', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, tombstone_key)
);

-- M7 Durable Memory Jobs：Postgres 持久化异步维护任务，不引入新队列。
-- source_refs 完成时清空为 {}，不长期复制对话内容；幂等键防重复入队。
CREATE TABLE IF NOT EXISTS memory_jobs (
  id uuid PRIMARY KEY,
  user_id text NOT NULL,
  job_type text NOT NULL,
  source_refs jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at timestamptz,
  idempotency_key text NOT NULL,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS memory_jobs_due_idx ON memory_jobs (user_id, status, next_retry_at, created_at);

-- Phase 2 个性化推荐闭环（设计 v1.0 §8.4/§8.3，ADR-002/003/008）。
-- listening_events 已存在（Extension 播放跃迁上报），复用并扩展：
-- recommendation_id 关联推荐决策，behavior_kind 是服务端确定的行为
-- 分类（确定不了为 unknown），idempotency_key 防 action-result 重复记。
ALTER TABLE listening_events ADD COLUMN IF NOT EXISTS recommendation_id text;
ALTER TABLE listening_events ADD COLUMN IF NOT EXISTS behavior_kind text;
ALTER TABLE listening_events ADD COLUMN IF NOT EXISTS action_id text;
ALTER TABLE listening_events ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS listening_events_user_idempotency_idx
  ON listening_events (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS listening_events_user_recommendation_idx
  ON listening_events (user_id, recommendation_id) WHERE recommendation_id IS NOT NULL;

-- 推荐决策记录：系统为什么选这首（约束/候选/评分依据/画像版本/
-- 选择/执行结果）。recommendation_id 与 action 一一对应（= actionId），
-- 唯一约束保证重复 action-result 不重复记。无 FK：listening 事件可能
-- 先于 action-result 到达，两表靠 recommendation_id 逻辑关联。
CREATE TABLE IF NOT EXISTS recommendation_events (
  recommendation_id text NOT NULL,
  user_id text NOT NULL,
  action_id text NOT NULL,
  exchange_id uuid,
  session_id text,
  intent text NOT NULL CHECK (intent IN ('SEARCH', 'RECOMMEND')),
  query text NOT NULL DEFAULT '',
  effective_constraints jsonb,
  profile_version integer,
  candidate_count integer,
  scoring_details jsonb NOT NULL DEFAULT '{}',
  selected_track jsonb,
  execution_result jsonb NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, recommendation_id)
);
CREATE INDEX IF NOT EXISTS recommendation_events_user_time_idx
  ON recommendation_events (user_id, occurred_at DESC);

-- Taste/行为派生画像快照：profile_version 只在输入指纹变化时递增，
-- 推荐决策记录引用当时版本，解释时能对上用的是哪一版画像。
CREATE TABLE IF NOT EXISTS profile_snapshots (
  user_id text PRIMARY KEY,
  version integer NOT NULL DEFAULT 1,
  fingerprint text NOT NULL,
  profile jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 提及冷却跨重启持久，进程内记录仅在数据库写失败时兜底。
ALTER TABLE agent_memories ADD COLUMN IF NOT EXISTS last_mentioned_at timestamptz;

-- 新建和升级共用下面的最终约束。启动时 SQL 会重放，中间版本的 CHECK
-- 会立即校验存量行，导致已有 summary 的数据库在到达最终迁移前启动失败。
-- Phase 4 长期摘要（设计 v1.0 §4.3 Summaries/§12）：统一记录
-- kind=summary、source=derived_summary，不拆新表；摘要只由已确认
-- 记录抽取式生成并保留证据引用，删除传播时失效。幂等迁移。
ALTER TABLE agent_memories DROP CONSTRAINT IF EXISTS agent_memories_kind_check;
ALTER TABLE agent_memories ADD CONSTRAINT agent_memories_kind_check
  CHECK (kind IN ('conversation', 'moment', 'listening', 'preference', 'profile_fact', 'association', 'summary'));
ALTER TABLE agent_memories DROP CONSTRAINT IF EXISTS agent_memories_source_check;
ALTER TABLE agent_memories ADD CONSTRAINT agent_memories_source_check
  CHECK (source IN ('user_statement', 'user_moment', 'playback_event', 'derived_profile', 'derived_summary'));

-- Phase 3 对话检索（设计 v1.0 §4.3 Conversational Memory/5.6）：
-- 原始对话加 embedding 列供关键词+语义混合检索；无 embedding 时
-- 关键词降级。幂等迁移，历史行由巩固 backfill 补向量。
ALTER TABLE conversation_messages ADD COLUMN IF NOT EXISTS embedding vector(__EMBEDDING_DIMENSIONS__);
ALTER TABLE conversation_messages ADD COLUMN IF NOT EXISTS embedding_model text;
CREATE INDEX IF NOT EXISTS conversation_messages_trgm_idx
  ON conversation_messages USING gin (content gin_trgm_ops);
CREATE INDEX IF NOT EXISTS conversation_messages_embedding_idx
  ON conversation_messages USING hnsw (embedding vector_cosine_ops) WHERE embedding IS NOT NULL;

-- Phase 5 长期维护任务（candidate TTL 清理/画像定期重算）：
-- 复用 memory_jobs 持久化队列，job_type 约束补 memory_maintenance。幂等迁移。
ALTER TABLE memory_jobs DROP CONSTRAINT IF EXISTS memory_jobs_job_type_check;
ALTER TABLE memory_jobs ADD CONSTRAINT memory_jobs_job_type_check
  CHECK (job_type IN ('post_turn_extraction', 'consolidation', 'memory_maintenance'));
