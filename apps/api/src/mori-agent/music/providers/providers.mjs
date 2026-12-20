/** Perception 可选外部证据 Provider：未配置时返回 null，不用伪数据填满四层。 */
export function createSongEvidenceProviders({ env = process.env, fetchImpl = fetch } = {}) {
  return {
    lyrics: createLyricsProvider(env, fetchImpl),
    credits: createMusicBrainzProvider(env, fetchImpl),
    reception: createLastFmProvider(env, fetchImpl),
  }
}

/**
 * Music Knowledge 只开放明确允许进入 AI 与缓存的 Provider。Spotify 不在这里：
 * 它继续留在搜索/播放执行链，避免把平台内容默认送入模型或知识缓存。
 */
export function createMusicKnowledgeProviders({ env = process.env, fetchImpl = fetch } = {}) {
  return {
    wikidata: enabled(env.MORI_WIKIDATA_ENABLED) ? createWikidataProvider(env, fetchImpl) : null,
    wikipedia: enabled(env.MORI_WIKIPEDIA_ENABLED) ? createWikipediaProvider(env, fetchImpl) : null,
  }
}

export function musicKnowledgeProviderAvailability(providers) {
  const configured = ['wikidata', 'wikipedia'].filter((name) => providers?.[name])
  const allowed = configured.filter((name) => providers[name].usage?.llmInputAllowed)
  return {
    available: allowed.length > 0,
    providers: allowed,
    supportedAspects: supportedKnowledgeAspects(providers),
    configuredProviders: configured,
    reason: allowed.length ? null : 'NO_ALLOWED_PROVIDER',
  }
}

export function supportedKnowledgeAspects(providers) {
  const aspects = new Set()
  if (providers?.wikidata?.usage?.llmInputAllowed) aspects.add('facts')
  if (providers?.wikipedia?.usage?.llmInputAllowed) aspects.add('background')
  return [...aspects]
}

function createWikidataProvider(env, fetchImpl) {
  const endpoint = env.MORI_WIKIDATA_ENDPOINT?.trim() || 'https://www.wikidata.org/w/api.php'
  return {
    name: 'wikidata',
    usage: wikimediaUsage(env),
    async lookup(query, { timeoutMs = 1_800 } = {}) {
      const deadline = Date.now() + timeoutMs
      const search = new URLSearchParams({ action: 'wbsearchentities', search: query.entity.name, language: 'zh', uselang: 'zh', type: 'item', limit: '8', format: 'json', origin: '*' })
      const searched = await fetchJson(fetchImpl, `${endpoint}?${search}`, remaining(deadline), 'Wikidata')
      const ids = (searched.search ?? []).map((item) => item.id).filter(Boolean)
      if (!ids.length) return providerResult('wikidata', 'not_found', [], query)
      const entitiesQuery = new URLSearchParams({ action: 'wbgetentities', ids: ids.join('|'), props: 'labels|aliases|descriptions|claims|sitelinks', languages: 'zh|zh-hant|zh-hans|en|ja', languagefallback: '1', format: 'json', origin: '*' })
      const entitiesData = await fetchJson(fetchImpl, `${endpoint}?${entitiesQuery}`, remaining(deadline), 'Wikidata')
      const rawEntities = Object.values(entitiesData.entities ?? {})
      const linkedIds = [...new Set(rawEntities.flatMap((entity) => KNOWLEDGE_PROPERTIES.flatMap((property) => claimEntityIds(entity.claims?.[property]))))].slice(0, 40)
      let linked = {}
      if (linkedIds.length) {
        const linkedQuery = new URLSearchParams({ action: 'wbgetentities', ids: linkedIds.join('|'), props: 'labels', languages: 'zh|zh-hant|zh-hans|en|ja', languagefallback: '1', format: 'json', origin: '*' })
        linked = (await fetchJson(fetchImpl, `${endpoint}?${linkedQuery}`, remaining(deadline), 'Wikidata')).entities ?? {}
      }
      const candidates = rawEntities.map((entity) => wikidataCandidate(entity, linked)).filter((candidate) => candidate.name)
      return providerResult('wikidata', candidates.length ? 'found' : 'not_found', candidates, query)
    },
  }
}

function createWikipediaProvider(env, fetchImpl) {
  const endpoint = (env.MORI_WIKIPEDIA_ENDPOINT?.trim() || 'https://zh.wikipedia.org').replace(/\/$/u, '')
  return {
    name: 'wikipedia',
    usage: wikimediaUsage(env),
    async lookup(query, { timeoutMs = 1_800 } = {}) {
      const searchText = [query.entity.name, query.entity.artist].filter(Boolean).join(' ')
      const searchUrl = `${endpoint}/w/rest.php/v1/search/page?${new URLSearchParams({ q: searchText, limit: '5' })}`
      const data = await fetchJson(fetchImpl, searchUrl, timeoutMs, 'Wikipedia')
      const pages = data.pages ?? []
      const candidates = pages.map((page) => ({
        id: page.id != null ? String(page.id) : page.key,
        name: page.title,
        aliases: [],
        description: plainText(page.description),
        content: plainText(page.excerpt),
        sourceUrl: `${endpoint}/wiki/${encodeURIComponent(page.key || page.title.replaceAll(' ', '_'))}`,
        facts: [],
      }))
      return providerResult('wikipedia', candidates.length ? 'found' : 'not_found', candidates, query)
    },
  }
}

const KNOWLEDGE_PROPERTIES = ['P175', 'P86', 'P676', 'P577', 'P136', 'P264']
const PROPERTY_FACT = {
  P175: ['performed_by', '表演者'], P86: ['composed_by', '作曲'], P676: ['lyrics_by', '作词'],
  P577: ['release_date', '发行时间'], P136: ['genre', '音乐流派'], P264: ['record_label', '唱片公司'],
}

function wikidataCandidate(entity, linked) {
  const name = bestLanguageValue(entity.labels)
  const aliases = Object.values(entity.aliases ?? {}).flat().map((item) => item.value).filter(Boolean)
  const facts = []
  for (const property of KNOWLEDGE_PROPERTIES) {
    const [predicate, label] = PROPERTY_FACT[property]
    for (const claim of entity.claims?.[property] ?? []) {
      const value = claimValue(claim, linked)
      if (value) facts.push({ predicate, label, value })
    }
  }
  return {
    id: entity.id, name, aliases, wikipediaUrls: Object.entries(entity.sitelinks ?? {}).filter(([key]) => key.endsWith("wiki") && !["commonswiki", "specieswiki"].includes(key)).map(([key, link]) => `https://${key.slice(0, -4).replaceAll("_", "-")}.wikipedia.org/wiki/${encodeURIComponent(link.title.replaceAll(" ", "_"))}`), description: bestLanguageValue(entity.descriptions), facts,
    performers: facts.filter((fact) => fact.predicate === 'performed_by').map((fact) => fact.value),
    sourceUrl: `https://www.wikidata.org/wiki/${entity.id}`,
  }
}

function claimValue(claim, linked) {
  const value = claim?.mainsnak?.datavalue?.value
  if (typeof value === 'string') return value
  if (value?.id) return bestLanguageValue(linked[value.id]?.labels) || value.id
  if (typeof value?.time === 'string') return value.time.replace(/^\+/u, '').split('T')[0]
  return null
}
function claimEntityIds(claims = []) { return claims.map((claim) => claim?.mainsnak?.datavalue?.value?.id).filter(Boolean) }
function bestLanguageValue(values = {}) { return ['zh', 'zh-hant', 'zh-hans', 'en', 'ja'].map((key) => values[key]?.value).find(Boolean) || Object.values(values)[0]?.value || '' }
function providerResult(provider, outcome, candidates, query) { return { provider, outcome, candidates, query, retrievedAt: new Date().toISOString() } }
function enabled(value) { return String(value ?? '').trim().toLowerCase() === 'true' }
function wikimediaUsage(env) {
  // Provider 可访问不等于其结果可进入模型或长期缓存。两个用途都要求显式开启，
  // 便于部署前独立完成许可、署名与保留期限确认。
  return {
    llmInputAllowed: enabled(env.MORI_WIKIMEDIA_LLM_INPUT_ALLOWED),
    cacheAllowed: enabled(env.MORI_WIKIMEDIA_CACHE_ALLOWED),
  }
}
function remaining(deadline) { return Math.max(1, deadline - Date.now()) }
async function fetchJson(fetchImpl, url, timeoutMs, label) {
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': 'Mori/0.1 (music-knowledge; local-development)', Accept: 'application/json' },
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
  })
  if (!response.ok) throw new Error(`${label} 请求失败（${response.status}）`)
  return response.json()
}

function createLyricsProvider(env, fetchImpl) {
  const endpoint = env.MORI_LYRICS_INSIGHT_ENDPOINT?.trim()
  if (!endpoint) return null
  return {
    async get(track, { timeoutMs = 12_000 } = {}) {
      // 这里只接收已经授权的“歌词洞察”服务。完整歌词不进入 Mori API、日志或缓存，
      // 避免 Song Agent 在长期数据中复制受版权保护的歌词正文。
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(env.MORI_LYRICS_INSIGHT_API_KEY ? { Authorization: `Bearer ${env.MORI_LYRICS_INSIGHT_API_KEY}` } : {}) },
        body: JSON.stringify({ isrc: track.isrc, title: track.title, artist: track.artist }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) throw new Error(`Lyrics Insight 请求失败（${response.status}）`)
      const data = await response.json()
      return { ...data, source: { provider: 'lyrics_insight', label: data.sourceLabel || 'Licensed lyrics insight', url: data.sourceUrl || '' } }
    },
  }
}

function createMusicBrainzProvider(env, fetchImpl) {
  if (env.MORI_MUSICBRAINZ_ENABLED?.trim().toLowerCase() !== 'true') return null
  return {
    async get(track, { timeoutMs = 12_000 } = {}) {
      if (!track.isrc) return null
      // ISRC 先定位 Recording，再保留其 Work 关系。V0.1 不把表演艺人误写为作词/作曲，
      // Contributor 需要后续继续查询 Work relationships 后才能进入 creation layer。
      const url = `https://musicbrainz.org/ws/2/isrc/${encodeURIComponent(track.isrc)}?inc=recordings+artist-credits+work-rels&fmt=json`
      const response = await fetchImpl(url, {
        headers: { 'User-Agent': env.MORI_MUSICBRAINZ_USER_AGENT?.trim() || 'Mori/0.1 (local-development)' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) throw new Error(`MusicBrainz 请求失败（${response.status}）`)
      const data = await response.json()
      const recording = data.recordings?.[0]
      if (!recording) return null
      const workRelations = (recording.relations ?? []).filter((relation) => relation.work)
      return {
        recordingId: recording.id,
        recordingTitle: recording.title,
        artists: (recording['artist-credit'] ?? []).map((item) => item.name || item.artist?.name).filter(Boolean),
        works: workRelations.map((relation) => ({ id: relation.work.id, title: relation.work.title, relationType: relation.type })),
        source: { provider: 'musicbrainz', label: 'MusicBrainz recording/work relationships', url: `https://musicbrainz.org/recording/${recording.id}` },
      }
    },
  }
}

function createLastFmProvider(env, fetchImpl) {
  const apiKey = env.LASTFM_API_KEY?.trim()
  if (!apiKey) return null
  return {
    async get(track, { timeoutMs = 12_000 } = {}) {
      const params = new URLSearchParams({ method: 'track.getInfo', api_key: apiKey, artist: track.artist, track: track.title, autocorrect: '1', format: 'json' })
      const url = `https://ws.audioscrobbler.com/2.0/?${params}`
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!response.ok) throw new Error(`Last.fm 请求失败（${response.status}）`)
      const data = await response.json()
      if (!data.track) return null
      const tags = array(data.track.toptags?.tag).map((tag) => tag.name).filter(Boolean).slice(0, 12)
      // Tags 和社区摘要只能描述“听众怎样标注/讨论”，不能提升为歌词事实或专业乐评共识。
      return {
        listenerTags: tags,
        listeners: number(data.track.listeners),
        playcount: number(data.track.playcount),
        communitySummary: plainText(data.track.wiki?.summary),
        source: { provider: 'lastfm', label: 'Last.fm listener tags and track information', url: data.track.url || '' },
      }
    },
  }
}

function array(value) { return Array.isArray(value) ? value : value ? [value] : [] }
function number(value) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : null }
function plainText(value) { return typeof value === 'string' ? value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200) : '' }
