import { createHash, randomUUID } from 'node:crypto'
import { createTrackInsightRepository } from './insight-repository.mjs'

const VALID_TYPES = new Set(['artist', 'track', 'album'])
const VALID_ASPECTS = new Set(['facts', 'background', 'lyrics', 'interpretation', 'latest'])

/**
 * 一个确定性的 Knowledge Lookup：Cache First、最多一个主 Provider 和一个补充 Provider，
 * 共用同一 deadline。这里不调用 LLM，避免读取型 Tool 形成第三次模型调用。
 */
export function createMusicKnowledgeLookup({ providers = {}, cache = createTrackInsightRepository(), totalBudgetMs = 3_000, providerBudgetMs = 1_800, now = () => Date.now(), logInfo = () => {}, logError = () => {} } = {}) {
  const inFlight = new Map()
  const lookupMusicKnowledge = async function lookupMusicKnowledge(rawQuery) {
    const query = normalizeKnowledgeQuery(rawQuery)
    const key = knowledgeCacheKey(query)
    if (!query.refresh) {
      const cached = cache.getKnowledge?.(key)
      if (cached) {
        logInfo('music_knowledge', 'cache_hit', summary(cached, true))
        return { ...cached, cacheHit: true }
      }
    }
    if (inFlight.has(key)) return inFlight.get(key)
    const task = executeLookup(query, { providers, cache, key, totalBudgetMs, providerBudgetMs, now, logInfo, logError })
      .finally(() => inFlight.delete(key))
    inFlight.set(key, task)
    return task
  }
  lookupMusicKnowledge.availability = {
    available: ['wikidata', 'wikipedia'].some((name) => providers[name]?.usage?.llmInputAllowed),
    providers: ['wikidata', 'wikipedia'].filter((name) => providers[name]?.usage?.llmInputAllowed),
    reason: ['wikidata', 'wikipedia'].some((name) => providers[name]?.usage?.llmInputAllowed) ? null : 'NO_ALLOWED_PROVIDER',
  }
  return lookupMusicKnowledge
}

async function executeLookup(query, dependencies) {
  const { providers, cache, key, totalBudgetMs, providerBudgetMs, now, logInfo, logError } = dependencies
  const started = now()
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
      if (hasUsableMatch(fragment, query)) break
    } catch (error) {
      logError('music_knowledge', 'provider_failed', error, { provider: providerName, aspect: query.aspect })
      fragments.push({ provider: providerName, outcome: 'unavailable', candidates: [], retrievedAt: new Date(now()).toISOString() })
    }
  }
  const result = normalizeResult(query, fragments, checked, now())
  const cacheAllowed = checked.every((name) => providers[name]?.usage?.cacheAllowed !== false)
  if (cacheAllowed) cache.setKnowledge?.(key, result, ttlFor(result))
  logInfo('music_knowledge', 'lookup_completed', { ...summary(result, false), retrievalLatencyMs: now() - started })
  return { ...result, cacheHit: false, retrievalLatencyMs: now() - started }
}

export function normalizeKnowledgeQuery(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Music Knowledge query 必须是对象')
  const entity = value.entity
  if (!entity || typeof entity !== 'object' || !VALID_TYPES.has(entity.type)) throw new Error('Music Knowledge entity.type 无效')
  const name = text(entity.name, 160)
  const aspect = VALID_ASPECTS.has(value.aspect) ? value.aspect : 'facts'
  return {
    entity: { type: entity.type, name, ...(optionalText(entity.artist, 120) ? { artist: optionalText(entity.artist, 120) } : {}), ...(optionalText(entity.version, 80) ? { version: optionalText(entity.version, 80) } : {}) },
    aspect, refresh: value.refresh === true,
  }
}

export function knowledgeCacheKey(query) {
  const identity = [query.entity.type, query.entity.artist, query.entity.name, query.entity.version, query.aspect].map(normalizeText).join(':')
  return createHash('sha256').update(identity).digest('hex')
}

function normalizeResult(query, fragments, providersChecked, timestamp) {
  const candidates = fragments.flatMap((fragment) => (fragment.candidates ?? []).map((candidate) => ({ ...candidate, provider: fragment.provider })))
  const matches = candidates.filter((candidate) => candidateMatches(candidate, query))
  const selected = matches.length === 1 ? matches[0] : null
  const outcome = selected ? 'found' : matches.length > 1 ? 'ambiguous'
    : !providersChecked.length || fragments.some((fragment) => fragment.outcome === 'unavailable') && !candidates.length ? 'unavailable'
      : 'not_found'
  const lookupId = `lookup_${randomUUID()}`
  const selectedFacts = selected ? [{ predicate: 'identity', value: selected.description || selected.name }, ...(selected.facts ?? [])] : []
  const facts = selectedFacts.map((fact, index) => ({
    id: `${lookupId}_fact_${index + 1}`, subject: selected.name, predicate: fact.predicate,
    value: String(fact.value), source: selected.provider, sourceUrl: selected.sourceUrl,
    sourceTier: fact.sourceTier ?? selected.sourceTier ?? null,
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
    ...(selected ? { entity: { name: selected.name, type: query.entity.type, ...(query.entity.artist ? { artist: query.entity.artist } : {}), externalIds: { [selected.provider]: selected.id } } } : {}),
    facts, ...(content.length ? { content } : {}), providersChecked, retrievedAt,
    expiresAt: new Date(timestamp + ttlFor({ outcome, assessment })).toISOString(),
    responseConstraint: constrainedStatement(query, outcome, providersChecked, requestedFactSupported),
  }
}

function candidateMatches(candidate, query) {
  const names = [candidate.name, ...(candidate.aliases ?? [])].map(normalizeText)
  if (!names.includes(normalizeText(query.entity.name))) return false
  if (!query.entity.artist) return true
  const artist = normalizeText(query.entity.artist)
  // description 中提到歌手只能用于召回，不能证明该歌手实际演唱了这首歌。
  return (candidate.performers ?? []).some((value) => normalizeText(value) === artist)
}
function hasUsableMatch(fragment, query) { return (fragment.candidates ?? []).some((candidate) => candidateMatches(candidate, query)) }
function constrainedStatement(query, outcome, providers, requestedFactSupported) {
  const scope = providers.length ? providers.join('、') : '当前允许使用的资料源'
  const target = [query.entity.artist, `《${query.entity.name}》`].filter(Boolean).join('的')
  if (outcome === 'not_found') return `我在${scope}中没有查到与${target}精确匹配的记录。这里只能说明当前查询范围未找到，不能据此断言它绝对不存在。`
  if (outcome === 'ambiguous') return `我查到了多个可能对应${target}的记录，目前还不能唯一确定。`
  if (outcome === 'unavailable') return `当前音乐资料源暂时不可用，我现在无法可靠确认${target}。`
  if (outcome === 'found' && !requestedFactSupported) return `我找到了${target}对应的实体，但当前证据没有支持你问的“${query.aspect}”信息，所以不能继续补充这个结论。`
  return ''
}
function factSupportsAspect(fact, aspect) {
  if (aspect === 'facts') return true
  if (aspect === 'latest') return ['announcement_date', 'release_announcement'].includes(fact.predicate)
    && ['OFFICIAL', 'PRIMARY'].includes(fact.sourceTier)
  if (aspect === 'lyrics') return ['lyrics_by', 'lyrics_theme'].includes(fact.predicate)
  if (aspect === 'interpretation') return ['genre', 'reception'].includes(fact.predicate)
  return false
}
function ttlFor(result) { return result.outcome === 'found' ? 7 * 24 * 60 * 60 * 1_000 : result.outcome === 'not_found' ? 10 * 60 * 1_000 : result.outcome === 'unavailable' ? 30 * 1_000 : 5 * 60 * 1_000 }
function summary(result, cacheHit) { return { lookupId: result.lookupId, cacheHit, outcome: result.outcome, assessment: result.assessment, unavailableReason: result.unavailableReason ?? null, providersChecked: result.providersChecked, factCount: result.facts?.length ?? 0 } }
function normalizeText(value) { return String(value ?? '').normalize('NFKC').toLocaleLowerCase('zh-CN').replaceAll(/[\s·・\-—_《》〈〉「」『』]/gu, '') }
function text(value, max) { const result = optionalText(value, max); if (!result) throw new Error('Music Knowledge entity.name 不能为空'); return result }
function optionalText(value, max) { return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null }
