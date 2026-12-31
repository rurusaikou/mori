import { candidateMatches, normalizeText } from '../catalog/entity-resolver.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { createTrackInsightRepository } from './insight-repository.mjs'
import { musicKnowledgeProviderAvailability, supportedKnowledgeAspects } from '../providers/providers.mjs'

const VALID_TYPES = new Set(['artist', 'track', 'album'])
// Phase 5 Semantic Cache（设计 §6.6）：只缓存客观事实查询
// （歌曲/专辑/歌手资料 facts、背景 background、最新动态 latest）。
// interpretation/lyrics 含解读成分，推荐/情绪/生成内容根本不进
// 本路径；白名单外 aspect 永不读缓存、永不写缓存。
export const SEMANTIC_CACHE_VERSION = 1
export const CACHEABLE_KNOWLEDGE_ASPECTS = Object.freeze(['facts', 'background', 'latest'])
export function semanticCacheEnabled(env = process.env) {
  const value = String(env?.MORI_SEMANTIC_CACHE ?? '').trim().toLowerCase()
  return !['off', '0', 'false'].includes(value)
}
export function isCacheableKnowledgeQuery(query) {
  return CACHEABLE_KNOWLEDGE_ASPECTS.includes(query?.aspect)
}
// 这些是协议能识别的请求维度，不等于当前 Provider 已支持；真实能力必须读取
// supportedKnowledgeAspects，未接数据源的维度返回 UNSUPPORTED_ASPECT。
const KNOWN_ASPECTS = new Set(['facts', 'background', 'lyrics', 'interpretation', 'latest'])

/**
 * 一个确定性的 Knowledge Lookup：Cache First、最多一个主 Provider 和一个补充 Provider，
 * 共用同一 deadline。这里不调用 LLM，避免读取型 Tool 形成第三次模型调用。
 */
export function createMusicKnowledgeLookup({ providers = {}, prefetch = false, cache = createTrackInsightRepository(), cacheEnabled = semanticCacheEnabled(), totalBudgetMs = 3_000, providerBudgetMs = 1_800, now = () => Date.now(), logInfo = () => {}, logError = () => {} } = {}) {
  const inFlight = new Map()
  const stats = { hits: 0, misses: 0, bypasses: 0 }
  const lookupMusicKnowledge = async function lookupMusicKnowledge(rawQuery) {
    const query = normalizeKnowledgeQuery(rawQuery)
    const key = knowledgeCacheKey(query)
    const cacheable = cacheEnabled && isCacheableKnowledgeQuery(query)
    if (cacheable && !query.refresh) {
      const cached = cache.getKnowledge?.(key)
      if (cached) {
        stats.hits++
        logInfo('music_knowledge', 'cache_hit', { ...summary(cached, true), aspect: query.aspect, entityType: query.entity.type, cacheVersion: SEMANTIC_CACHE_VERSION, sources: cached.providersChecked ?? [] })
        return { ...cached, cacheHit: true }
      }
      stats.misses++
      logInfo('music_knowledge', 'cache_miss', { aspect: query.aspect, entityType: query.entity.type, cacheVersion: SEMANTIC_CACHE_VERSION, reason: 'not_cached_or_expired' })
    } else {
      stats.bypasses++
      logInfo('music_knowledge', 'cache_miss', { aspect: query.aspect, entityType: query.entity.type, cacheVersion: SEMANTIC_CACHE_VERSION, reason: !cacheEnabled ? 'disabled' : query.refresh ? 'refresh' : 'not_cacheable_aspect' })
    }
    if (inFlight.has(key)) return inFlight.get(key)
    const task = executeLookup(query, { providers, cache, key, cacheable, totalBudgetMs, providerBudgetMs, now, logInfo, logError })
      .finally(() => inFlight.delete(key))
    inFlight.set(key, task)
    return task
  }
  // Tool 注册、启动日志与 Lookup 必须读取同一份能力摘要；不能因为依赖对象存在
  // 就把未授权 Provider 或尚无数据源的 aspect 暴露给模型。
  lookupMusicKnowledge.availability = musicKnowledgeProviderAvailability(providers)
  // 歌曲背景需要 Wikidata 的演唱关系及 Wikipedia 对应页面。两端均可缓存才值得预取。
  const canPrefetch = prefetch && cacheEnabled && [providers.wikidata, providers.wikipedia].every(provider =>
    provider?.usage?.llmInputAllowed === true && provider.usage.cacheAllowed === true)
  function backgroundQuery(track) {
    if (!canPrefetch || !track?.title?.trim() || !track.artist?.trim()) return null
    return { entity: { type: 'track', name: track.title, artist: track.artist }, aspect: 'background' }
  }
  lookupMusicKnowledge.prefetchBackground = async track => {
    try {
      const query = backgroundQuery(track)
      if (query) await lookupMusicKnowledge(query)
    } catch (error) {
      logError('music_knowledge', 'prefetch_failed', error)
    }
  }
  lookupMusicKnowledge.cacheStats = () => ({ ...stats, cacheVersion: SEMANTIC_CACHE_VERSION, enabled: cacheEnabled })
  lookupMusicKnowledge.cachedBackground = track => {
    if (!cacheEnabled) return null
    const query = backgroundQuery(track)
    if (!query) return null
    try { return cache.getKnowledge?.(knowledgeCacheKey(normalizeKnowledgeQuery(query))) ?? null }
    catch { return null }
  }
  return lookupMusicKnowledge
}

async function executeLookup(query, dependencies) {
  const { providers, cache, key, cacheable, totalBudgetMs, providerBudgetMs, now, logInfo, logError } = dependencies
  const started = now()
  // Provider 能力只在一个函数中定义，Tool Schema、启动日志与运行时校验必须共享
  // 同一结果，避免文档宣称支持某个 aspect、实际却没有任何数据源。
  const supportedAspects = supportedKnowledgeAspects(providers)
  if (supportedAspects.length && !supportedAspects.includes(query.aspect)) return unsupportedAspectResult(query, supportedAspects, now())
  const deadline = started + totalBudgetMs
  const providerOrder = query.aspect === 'background' ? ['wikipedia', 'wikidata'] : ['wikidata', 'wikipedia']
  const checked = []
  const fragments = []
  for (const providerName of providerOrder) {
    const provider = providers[providerName]
    if (!provider || !provider.usage?.llmInputAllowed) continue
    const remaining = deadline - now()
    if (remaining <= 0) break
    checked.push(providerName)
    try {
      const fragment = await provider.lookup(query, { timeoutMs: Math.min(providerBudgetMs, remaining) })
      fragments.push(fragment)
      logInfo('music_knowledge', 'provider_result', { provider: providerName, entity: query.entity, aspect: query.aspect, outcome: fragment.outcome, candidateCount: fragment.candidates?.length ?? 0, matchedCount: (fragment.candidates ?? []).filter(candidate => candidateMatches(candidate, query)).length, elapsedMs: now() - started })
      if (hasUsableMatch(fragment, query) && query.aspect !== 'background' && normalizeResult(query, fragments, checked, now()).requestedFact.supported) break
    } catch (error) {
      logError('music_knowledge', 'provider_failed', error, { provider: providerName, aspect: query.aspect, entity: query.entity, elapsedMs: now() - started })
      fragments.push({ provider: providerName, outcome: 'unavailable', candidates: [], retrievedAt: new Date(now()).toISOString() })
    }
  }
  const result = normalizeResult(query, fragments, checked, now())
  const cacheAllowed = cacheable && checked.every((name) => providers[name]?.usage?.cacheAllowed !== false)
  // 写入带版本+来源+TTL 元数据；版本升级后旧键自然失效（键含版本）。
  if (cacheAllowed) cache.setKnowledge?.(key, result, ttlFor(result), { version: SEMANTIC_CACHE_VERSION, sources: checked, aspect: query.aspect })
  logInfo('music_knowledge', 'lookup_completed', { ...summary(result, false), retrievalLatencyMs: now() - started })
  return { ...result, cacheHit: false, retrievalLatencyMs: now() - started }
}

function unsupportedAspectResult(query, supportedAspects, timestamp) {
  const retrievedAt = new Date(timestamp).toISOString()
  return {
    lookupId: `lookup_${randomUUID()}`, outcome: 'unavailable', assessment: 'insufficient', entityMatched: false,
    unavailableReason: 'UNSUPPORTED_ASPECT', requestedFact: { aspect: query.aspect, supported: false, factIds: [] },
    facts: [], providersChecked: [], supportedAspects, retrievedAt,
    expiresAt: new Date(timestamp + 30_000).toISOString(),
    responseConstraint: `当前音乐知识源不支持“${query.aspect}”信息；已支持范围：${supportedAspects.join('、') || '无'}。`,
    cacheHit: false, retrievalLatencyMs: 0,
  }
}

export function normalizeKnowledgeQuery(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Music Knowledge query 必须是对象')
  const entity = value.entity
  if (!entity || typeof entity !== 'object' || !VALID_TYPES.has(entity.type)) throw new Error('Music Knowledge entity.type 无效')
  const name = text(entity.name, 160)
  const aspect = KNOWN_ASPECTS.has(value.aspect) ? value.aspect : 'facts'
  return {
    entity: { type: entity.type, name, ...(optionalText(entity.artist, 120) ? { artist: optionalText(entity.artist, 120) } : {}), ...(optionalText(entity.version, 80) ? { version: optionalText(entity.version, 80) } : {}) },
    aspect, refresh: value.refresh === true,
  }
}

export function knowledgeCacheKey(query) {
  // 键 = 缓存版本 + 实体（类型/歌手/名称/版本）+ 查询类型（aspect）。
  const identity = [`v${SEMANTIC_CACHE_VERSION}`, query.entity.type, query.entity.artist, query.entity.name, query.entity.version, query.aspect].map(normalizeText).join(':')
  return createHash('sha256').update(identity).digest('hex')
}

function normalizeResult(query, fragments, providersChecked, timestamp) {
  const candidates = fragments.flatMap((fragment) => (fragment.candidates ?? []).map((candidate) => ({ ...candidate, provider: fragment.provider })))
  const matches = candidates.filter((candidate) => candidateMatches(candidate, query))
  const identity = matches.length === 1 ? matches[0] : null
  // Wikipedia Search 本身没有可靠 performer 关系。背景查询先用 Wikidata 确认
  // “歌曲—歌手”身份，再通过明确 sitelink 关联 Wikipedia 页面，避免永远匹配失败，
  // 同时也不把 description 中偶然出现的歌手名当作身份依据。
  const background = query.aspect === 'background' && identity
    ? candidates.find((candidate) => candidate.provider === 'wikipedia' && (identity.wikipediaUrls ?? []).includes(candidate.sourceUrl))
    : null
  const selected = background ?? identity
  const outcome = selected ? 'found' : matches.length > 1 ? 'ambiguous'
    : !providersChecked.length || fragments.some((fragment) => fragment.outcome === 'unavailable') && !candidates.length ? 'unavailable'
      : 'not_found'
  const lookupId = `lookup_${randomUUID()}`
  const factSource = identity ?? selected
  const selectedFacts = factSource ? [{ predicate: 'identity', value: factSource.description || factSource.name }, ...(factSource.facts ?? [])] : []
  const facts = selectedFacts.map((fact, index) => ({
    id: `${lookupId}_fact_${index + 1}`, subject: selected.name, predicate: fact.predicate,
    value: String(fact.value), source: factSource.provider, sourceUrl: factSource.sourceUrl,
    sourceTier: fact.sourceTier ?? factSource.sourceTier ?? null,
  }))
  const content = selected?.content ? [{ type: 'background', text: selected.content, source: selected.provider, sourceUrl: selected.sourceUrl }] : []
  const requestedFacts = facts.filter((fact) => factSupportsAspect(fact, query.aspect))
  const requestedContent = query.aspect === 'background' ? content : []
  const requestedFactSupported = outcome === 'found' && Boolean(requestedFacts.length || requestedContent.length)
  const assessment = requestedFactSupported ? 'supported' : outcome === 'ambiguous' ? 'conflicting' : 'insufficient'
  const retrievedAt = new Date(timestamp).toISOString()
  return {
    lookupId, outcome, assessment, entityMatched: Boolean(selected),
    ...(outcome === 'unavailable' ? { unavailableReason: providersChecked.length ? 'PROVIDER_FAILURE' : 'NO_ALLOWED_PROVIDER' } : {}),
    requestedFact: { aspect: query.aspect, supported: requestedFactSupported, factIds: requestedFacts.map((fact) => fact.id) },
    ...(selected ? { entity: { name: selected.name, type: query.entity.type, ...(query.entity.artist ? { artist: query.entity.artist } : {}), externalIds: Object.fromEntries([identity, background].filter(Boolean).map((candidate) => [candidate.provider, candidate.id])) } } : {}),
    facts, ...(content.length ? { content } : {}), providersChecked, retrievedAt,
    expiresAt: new Date(timestamp + ttlFor({ outcome, assessment })).toISOString(),
    // Constraint 只能约束本次请求的知识维度，不能否定 Playback Context 已提供的实体事实。
    responseConstraint: constrainedStatement(query, outcome, providersChecked, requestedFactSupported),
  }
}

function hasUsableMatch(fragment, query) { return (fragment.candidates ?? []).some((candidate) => candidateMatches(candidate, query)) }
function constrainedStatement(query, outcome, providers, requestedFactSupported) {
  const scope = providers.length ? providers.join('、') : '当前允许使用的资料源'
  const target = [query.entity.artist, `《${query.entity.name}》`].filter(Boolean).join('的')
  if (outcome === 'not_found') return `我在${scope}中没有查到与${target}精确匹配的记录。这里只能说明当前查询范围未找到，不能据此断言它绝对不存在。`
  if (outcome === 'ambiguous') return `我查到了多个可能对应${target}的记录，目前还不能唯一确定。`
  if (outcome === 'unavailable') return `当前音乐资料源暂时不可用，暂时无法补充${target}的“${query.aspect}”信息；Context 中已有的播放信息仍然有效。`
  if (outcome === 'found' && !requestedFactSupported) return `我找到了${target}对应的实体，但当前证据没有支持你问的“${query.aspect}”信息，所以不能继续补充这个结论。`
  return ''
}
function factSupportsAspect(fact, aspect) {
  if (aspect === 'facts') return fact.predicate !== 'identity'
  if (aspect === 'latest') return ['announcement_date', 'release_announcement'].includes(fact.predicate)
    && ['OFFICIAL', 'PRIMARY'].includes(fact.sourceTier)
  if (aspect === 'lyrics') return ['lyrics_by', 'lyrics_theme'].includes(fact.predicate)
  if (aspect === 'interpretation') return ['genre', 'reception'].includes(fact.predicate)
  return false
}
function ttlFor(result) { return result.outcome === 'found' ? 7 * 24 * 60 * 60 * 1_000 : result.outcome === 'not_found' ? 10 * 60 * 1_000 : result.outcome === 'unavailable' ? 30 * 1_000 : 5 * 60 * 1_000 }
function summary(result, cacheHit) { return { lookupId: result.lookupId, cacheHit, outcome: result.outcome, assessment: result.assessment, unavailableReason: result.unavailableReason ?? null, providersChecked: result.providersChecked, factCount: result.facts?.length ?? 0 } }

function text(value, max) { const result = optionalText(value, max); if (!result) throw new Error('Music Knowledge entity.name 不能为空'); return result }
function optionalText(value, max) { return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null }
