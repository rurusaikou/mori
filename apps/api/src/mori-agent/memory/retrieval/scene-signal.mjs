/**
 * Phase 4 Contextual Preference 场景信号（设计 v1.0 §4.1/§12）。
 *
 * 场景只由结构化信号确定性派生，不维护场景词表、不做语义猜测：
 * - explicit：调用方显式给定的场景名（服务端 options / 未来 UI 场景
 *   选择器），形状校验后原样使用；
 * - time_band：用户时区本地小时落入固定时间段
 *   （morning 05–11 / afternoon 11–17 / evening 17–23 / night 23–05）；
 * - day_kind：用户时区本地星期派生 weekday / weekend；
 * - session_mood：Session 约束里已结构化的 mood，场景名 mood:<mood>，
 *   只做归一后精确匹配，不做同义映射。
 * 边界：通勤/运动/工作等活动场景没有结构化来源时不派生——宁可
 * 情境偏好不注入，也不凭时间或文本猜用户在做什么。这类场景要等
 * 显式信号（UI 选择、设备状态）接入后经 explicit 通道进入。
 *
 * 存储最小 schema：复用 agent_memories.tags 的 `scene:<name>`（与
 * dimension:/attribute: 同口径），不加列、不迁移；无 scene tag 即
 * 全局（long_term）记忆。scope 由 scene 是否存在派生，不单独存列。
 */

const SCENE_NAME = /^[^\s:：,，;；]{1,40}(?::[^\s:：,，;；]{1,40})?$/u

/** 规范化场景名：trim + 小写；形状非法返回 null（不猜、不修复语义）。 */
export function normalizeSceneName(value) {
  if (typeof value !== 'string') return null
  const scene = value.trim().toLowerCase()
  return scene && SCENE_NAME.test(scene) ? scene : null
}

export function sceneTag(scene) {
  const normalized = normalizeSceneName(scene)
  return normalized ? `scene:${normalized}` : null
}

/** tags 中的场景名列表；无 scene tag 即全局记忆。 */
export function memoryScenes(candidate) {
  return (candidate?.tags ?? [])
    .filter((tag) => typeof tag === 'string' && tag.startsWith('scene:'))
    .map((tag) => tag.slice('scene:'.length))
    .filter(Boolean)
}

/** 记录的场景（首个 scene tag）与 scope 派生，供消费侧统一读取。 */
export function memoryScene(candidate) {
  return normalizeSceneName(candidate?.scene) ?? memoryScenes(candidate)[0] ?? null
}

export function memoryScope(candidate) {
  return memoryScene(candidate) ? 'contextual' : 'long_term'
}

function localParts(now, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC', hour: 'numeric', hourCycle: 'h23', weekday: 'short',
    }).formatToParts(new Date(now))
    const get = (type) => parts.find((part) => part.type === type)?.value
    return { hour: Number(get('hour')), weekday: get('weekday') }
  } catch {
    return { hour: NaN, weekday: null }
  }
}

export function timeBandScene(hour) {
  if (!Number.isFinite(hour)) return null
  if (hour >= 5 && hour < 11) return 'morning'
  if (hour >= 11 && hour < 17) return 'afternoon'
  if (hour >= 17 && hour < 23) return 'evening'
  return 'night'
}

/**
 * 派生本轮场景集合。返回 { scenes, sources }：scenes 去重保序
 * （explicit 在前），sources 记录每个场景的派生来源供日志归因。
 */
export function deriveSceneSignal({ now = Date.now(), timeZone = 'UTC', sessionConstraints = null, explicitScene = null } = {}) {
  const scenes = []
  const sources = {}
  const add = (scene, source) => {
    const normalized = normalizeSceneName(scene)
    if (normalized && !scenes.includes(normalized)) {
      scenes.push(normalized)
      sources[normalized] = source
    }
  }
  add(explicitScene, 'explicit')
  const { hour, weekday } = localParts(now, timeZone)
  add(timeBandScene(hour), 'time_band')
  if (weekday) add(['Sat', 'Sun'].includes(weekday) ? 'weekend' : 'weekday', 'day_kind')
  const mood = typeof sessionConstraints?.mood === 'string' ? sessionConstraints.mood.trim() : ''
  if (mood) add(`mood:${mood}`, 'session_mood')
  return { scenes, sources }
}

/** 场景匹配判定：无场景的记录全局成立；有场景须命中当前集合。 */
export function sceneMatches(candidate, scenes) {
  const own = memoryScenes(candidate)
  if (!own.length && candidate?.scene) {
    const single = normalizeSceneName(candidate.scene)
    if (single) own.push(single)
  }
  if (!own.length) return true
  const current = new Set((Array.isArray(scenes) ? scenes : [scenes]).map(normalizeSceneName).filter(Boolean))
  return own.some((scene) => current.has(scene))
}
