import { toSimplified } from '../../../../../../packages/domain/han-search-normalization.mjs'

/**
 * Candidate Dedup（M3）去重键：同用户、同类别、同维度、同对象的候选合并证据；
 * 相反偏好 category 不同，键不同，保留冲突不静默覆盖；对象无法解析时
 * attribute 文本不同则键不同，不做不可靠合并。
 *
 * 归一复用 Extension 目录匹配的简繁映射（已迁 packages/domain 共享），
 * 再叠加 NFKC 全半角、trim/去空白与大小写折叠。只用于去重键，
 * 不改展示文本与实体身份。
 */

export function candidateDedupEnabled(env = process.env) {
  const value = String(env?.MORI_CANDIDATE_DEDUP ?? '').trim().toLowerCase()
  return !['off', '0', 'false'].includes(value)
}

export function normalizeFactKeyPart(value) {
  return toSimplified(String(value ?? '').normalize('NFKC'))
    .trim().replace(/\s+/gu, '').toLowerCase()
}

export function musicFactKey(value, env = process.env) {
  // Phase 3 Personal Profile 去重依据是 Profile Key（设计 5.5）：
  // category=profile_fact 时 attribute 即 profile key，无 dimension。
  if (value?.category === 'profile_fact') {
    const key = value.attribute ?? value.dimension
    if (!key) return null
    return candidateDedupEnabled(env)
      ? `fact_key:profile_fact:${normalizeFactKeyPart(key)}`
      : `fact_key:profile_fact:${String(key).toLowerCase()}`
  }
  if (!value?.dimension || !value?.attribute) return null
  // Phase 4 去重依据含场景（设计 5.5：用户/实体/场景/维度/方向）：
  // 同偏好在不同场景是不同记录，全局偏好键保持原格式兼容存量。
  const scene = typeof value.scene === 'string' && value.scene.trim() ? value.scene.trim() : null
  if (!candidateDedupEnabled(env)) {
    return `fact_key:${value.category}:${value.dimension}:${value.attribute}${scene ? `:scene:${scene}` : ''}`.toLowerCase()
  }
  return `fact_key:${normalizeFactKeyPart(value.category)}:${normalizeFactKeyPart(value.dimension)}:${normalizeFactKeyPart(value.attribute)}${scene ? `:scene:${normalizeFactKeyPart(scene)}` : ''}`
}

/** 相反偏好的键（preference <-> dislike），用于冲突保留判定；无对立面返回 null。 */
export function oppositeMusicFactKey(value, env = process.env) {
  const opposite = value?.category === 'preference' ? 'dislike'
    : value?.category === 'dislike' ? 'preference' : null
  return opposite ? musicFactKey({ ...value, category: opposite }, env) : null
}

/**
 * 事务内 advisory lock 的键：有 factKey 时按用户+去重键串行，
 * 无结构化对象时退回用户+归一内容，覆盖 content 去重路径的并发竞态。
 */
export function musicFactLockKey(value, env = process.env) {
  const key = musicFactKey(value, env)
    ?? `content:${normalizeFactKeyPart(value?.category)}:${normalizeFactKeyPart(value?.content)}`
  // hashtextextended 的入参是 PostgreSQL text，不接受 NUL。数组编码既可绑定，
  // 又保留用户和对象的边界，避免两段文本自带分隔符时锁住错误的对象。
  return JSON.stringify([value?.userId ?? '', key])
}
