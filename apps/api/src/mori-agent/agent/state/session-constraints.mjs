/**
 * Session Constraints（M1）：当前听歌活动的持续约束，与单次请求
 * （activeMusicRequest / last_music_request）分离。约束只来自确定性
 * scope 信号（router-rules.detectSessionScopeSignal），LLM 自由文本与
 * play_music 参数不能单独建立持续范围；范围不明默认单次。
 *
 * 形状与 memory-cases 标注同名：{ artist, exclusiveArtist, mood }。
 * mood 是软约束：M1 只保存、继承、传递，不承诺精确过滤。
 */

export const EMPTY_SESSION_CONSTRAINTS = Object.freeze({
  artist: null, exclusiveArtist: false, mood: null,
})

export function sessionConstraintsEnabled(env = process.env) {
  const value = String(env?.MORI_SESSION_CONSTRAINTS ?? '').trim().toLowerCase()
  return !['off', '0', 'false'].includes(value)
}

function optionalText(value, maxLength) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : null
}

/** 规范化任意来源（checkpoint / Extension 回送）的约束；null 表示已清除。 */
export function normalizeSessionConstraints(value, fallback = null) {
  if (value === null) return { ...EMPTY_SESSION_CONSTRAINTS }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return fallback && typeof fallback === 'object'
      ? normalizeSessionConstraints(fallback)
      : { ...EMPTY_SESSION_CONSTRAINTS }
  }
  const artist = optionalText(value.artist, 120)
  return {
    artist,
    // 没有歌手就没有排他对象，避免残留的 exclusive 标记误伤后续选歌。
    exclusiveArtist: Boolean(artist && value.exclusiveArtist === true),
    mood: optionalText(value.mood, 40),
  }
}

/**
 * 纯函数合并表：不同维度合并、同维度新值覆盖、明确清除对应条件；
 * 暂停/继续/闲聊/单次请求不改约束；切换歌手保留 mood。
 * signal 来自 detectSessionScopeSignal，kind 见 router-rules。
 */
export function constraintReducer(previous, signal) {
  const current = normalizeSessionConstraints(previous)
  if (!signal || typeof signal !== 'object') return current
  switch (signal.kind) {
    case 'clear':
      return { ...EMPTY_SESSION_CONSTRAINTS }
    case 'exclusive': {
      const artist = optionalText(signal.artist, 120)
      return artist ? { ...current, artist, exclusiveArtist: true } : current
    }
    case 'direction': {
      const artist = optionalText(signal.artist, 120)
      // 方向不是排他：不自行扩大指令有效范围，mood 保留待真机确认。
      return artist ? { ...current, artist, exclusiveArtist: false } : current
    }
    case 'mood': {
      const mood = optionalText(signal.mood, 40)
      return mood ? { ...current, mood } : current
    }
    default:
      // single / none / 未知信号：单次请求与闲聊都不改持续约束。
      return current
  }
}

/** 上一单次请求（activeMusicRequest）承接的歌手范围，兼容两种已存形状。 */
export function lastMusicRequestArtist(activeMusicRequest) {
  if (!activeMusicRequest || typeof activeMusicRequest !== 'object') return null
  return optionalText(activeMusicRequest.query?.entity?.artist, 120)
    ?? optionalText(activeMusicRequest.target?.artist, 120)
    ?? optionalText(activeMusicRequest.conditions?.target?.artist, 120)
}

/**
 * 本轮实际生效约束（下发 Extension 与日志共用）。
 * 约束歌手优先；没有持续约束时，「换一首」类承接靠 last_music_request，
 * 但不因此升级为排他。完全无约束返回 null，调用方省略字段保持旧契约。
 */
export function effectiveConstraints(constraints, activeMusicRequest = null) {
  const current = normalizeSessionConstraints(constraints)
  if (current.artist) return current
  const inherited = lastMusicRequestArtist(activeMusicRequest)
  if (inherited || current.mood) {
    return { artist: inherited, exclusiveArtist: false, mood: current.mood }
  }
  return null
}

// ---- M1 Session Constraints：确定性 scope 信号 ----
// 只识别整句明确的作用范围表达，与 routeByRules 的动作命中分开：
// 这里不定动作，只定「单次 / 方向 / 排他 / 清除 / mood 叠加」。
// 范围不明返回 null（默认单次，不建约束）；歌手名只从整句结构里取，
// 含标题、从句或程度词的句子不猜，避免把单次点播扩大成持续约束。
const SCOPE_CLEAR = /^(?:不用限制(?:歌手)?了?|别限制(?:歌手)?了?|取消限制|不听了|不想听了|别放了)$/u
const SCOPE_MOOD = /^(?:我想听|想听|来|放|听|换)(?:一)?首?\s*(.{1,8}?)(?:一点|一些)的(?:歌|音乐)?$/u
const SCOPE_EXCLUSIVE = /^(?:今天|现在)?(?:我)?(?:只想听|只听)\s*(.+)$|^(?:接下来|后面|之后)都(?:放|听)\s*(.+)$/u
const SCOPE_DIRECTION = /^(?:我)?(?:想听|要听)\s*(.+?)的(?:歌|音乐)$|^还是(?:听|放)\s*(.+)$|^换成\s*(.+)$/u
const SCOPE_SINGLE = /^(?:放|来|听)(?:一)?首\s*(.+?)的(?:歌|音乐)$/u

function scopeArtist(value) {
  const artist = String(value ?? '').trim()
    .replace(/(?:的歌|的音乐|的|吧|了)$/u, '').trim()
  if (!artist || artist.length > 30) return null
  // 残留的「的」、标题括号、从句标点或程度词说明这不是纯歌手范围表达。
  if (/[《》〈〉「」『』，,。;；?？、]|的|一点|一些|想听|喜欢|推荐/u.test(artist)) return null
  return artist
}

export function detectSessionScopeSignal(message) {
  const text = String(message ?? '').trim().replace(/[。！!]+$/u, '')
  if (!text || text.length > 40) return null
  if (SCOPE_CLEAR.test(text)) return { kind: 'clear', source: 'scope_clear' }
  const mood = text.match(SCOPE_MOOD)
  if (mood && !/[《》，,。?？、]|的/u.test(mood[1])) {
    return { kind: 'mood', mood: mood[1].trim(), source: 'scope_mood' }
  }
  const exclusive = text.match(SCOPE_EXCLUSIVE)
  if (exclusive) {
    const artist = scopeArtist(exclusive[1] ?? exclusive[2])
    return artist ? { kind: 'exclusive', artist, source: 'scope_exclusive' } : null
  }
  const direction = text.match(SCOPE_DIRECTION)
  if (direction) {
    const artist = scopeArtist(direction[1] ?? direction[2] ?? direction[3])
    return artist ? { kind: 'direction', artist, source: 'scope_direction' } : null
  }
  const single = text.match(SCOPE_SINGLE)
  if (single) {
    const artist = scopeArtist(single[1])
    return artist ? { kind: 'single', artist, source: 'scope_single' } : null
  }
  return null
}
