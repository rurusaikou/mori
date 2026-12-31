/**
 * Deterministic catalog-query executor. The Agent describes the task; this file applies only the
 * finite operations supported by real metadata. Missing fields become UNVERIFIABLE rather than a
 * guessed match, and hard constraints are checked again before a track may reach playback.
 */
import { matchesMusicTarget } from './music-search-ranking.mjs'

export function executeMusicQuery({ candidates, query, sourcesSearched, completeness }) {
  const plan = planMusicQuery(query)
  const excluded = new Set(query.exclusions?.uris ?? [])
  const evidence = { matchedConditions: [], unmetConditions: [], unverifiedConditions: [] }
  let working = candidates.filter((track) => !excluded.has(track.uri))
  if (excluded.size) evidence.matchedConditions.push(`excludedUris=${excluded.size}`)

  for (const filter of query.filters ?? []) {
    const next = []
    let missing = 0
    for (const track of working) {
      const result = matchesFilter(track, filter)
      if (result === null) missing += 1
      else if (result) next.push(track)
    }
    const label = filterLabel(filter)
    if (next.length) evidence.matchedConditions.push(label)
    else if (missing) evidence.unverifiedConditions.push(label)
    else evidence.unmetConditions.push(label)
    working = next
  }

  // entity 是硬约束：上游召回/排序漏过滤时在这里复核，不符合直接排除，
  // 无符合候选如实 UNSATISFIED，不擅自放宽报 SATISFIED。
  const entityLabels = query.entity
    ? Object.entries(query.entity).filter(([, value]) => value).map(([field, value]) => `${field}=${value}`)
    : []
  if (entityLabels.length) {
    working = working.filter((track) => matchesMusicTarget(track, query.entity))
    if (working.length) evidence.matchedConditions.push(...entityLabels)
    else evidence.unmetConditions.push(...entityLabels)
  }
  working = stableSort(working, query.sort ?? []).slice(0, query.limit)
  const hasUnverified = evidence.unverifiedConditions.length > 0
  const satisfaction = working.length
    ? hasUnverified || completeness !== 'COMPLETE' && plan.requiresCompleteCoverage ? 'PARTIALLY_SATISFIED' : 'SATISFIED'
    : hasUnverified ? 'UNVERIFIABLE' : 'UNSATISFIED'
  return {
    tracks: working,
    result: {
      satisfaction,
      coverage: { sourcesSearched: [...new Set(sourcesSearched)], completeness },
      evidence,
      resultCount: working.length,
    },
  }
}

/** Build a finite, inspectable execution plan; it never invents a scenario-specific strategy. */
export function planMusicQuery(query) {
  const requiredFields = new Set(['uri', 'title', 'artist'])
  for (const filter of query.filters ?? []) requiredFields.add(filter.field === 'RELEASE_DATE' ? 'releaseDate' : 'title')
  if ((query.sort ?? []).some((sort) => sort.field === 'RELEASE_DATE')) requiredFields.add('releaseDate')
  return {
    operations: ['EXCLUDE', 'FILTER', 'STABLE_SORT', 'LIMIT', 'VALIDATE'],
    requiredFields: [...requiredFields],
    requiresCompleteCoverage: (query.sort ?? []).some((sort) => sort.field === 'RELEASE_DATE'),
  }
}

function matchesFilter(track, filter) {
  if (filter.field === 'RELEASE_DATE') {
    if (!track.releaseDate) return null
    const date = normalizeReleaseDate(track.releaseDate)
    return date ? date >= filter.value[0] && date <= filter.value[1] : null
  }
  if (filter.field === 'VERSION') {
    const actual = trackVersion(track)
    return filter.operator === 'EQ' ? actual === filter.value : actual !== filter.value
  }
  return null
}

function stableSort(tracks, sorts) {
  return tracks.map((track, index) => ({ track, index })).sort((a, b) => {
    for (const sort of sorts) {
      let order = 0
      if (sort.field === 'RELEASE_DATE') order = String(normalizeReleaseDate(a.track.releaseDate) ?? '').localeCompare(String(normalizeReleaseDate(b.track.releaseDate) ?? ''))
      // RELEVANCE and PREFERENCE_SCORE are represented by the upstream stable candidate order.
      if (order) return sort.direction === 'DESC' ? -order : order
    }
    return a.index - b.index
  }).map(({ track }) => track)
}

function normalizeReleaseDate(value) {
  if (/^\d{4}$/u.test(value)) return `${value}-01-01`
  if (/^\d{4}-\d{2}$/u.test(value)) return `${value}-01`
  return /^\d{4}-\d{2}-\d{2}$/u.test(value) ? value : null
}

function trackVersion(track) {
  const value = `${track.title ?? ''} ${track.album ?? ''}`
  if (/\blive\b|现场|演唱会/iu.test(value)) return 'LIVE'
  if (/remaster|重制/iu.test(value)) return 'REMASTER'
  return 'STUDIO'
}

function filterLabel(filter) {
  return filter.field === 'RELEASE_DATE' ? `releaseDate=${filter.value[0]}..${filter.value[1]}` : `version${filter.operator === 'NEQ' ? '!=' : '='}${filter.value}`
}

