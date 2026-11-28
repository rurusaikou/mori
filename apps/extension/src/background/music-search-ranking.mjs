/** Deterministic catalog matching. Display text and Spotify identity are never normalized. */
import { toSimplified, toTraditional } from './han-search-normalization.mjs'

export function normalizeMusicSearchText(value) {
  return toSimplified(String(value ?? '').normalize('NFKC')).normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC').toLocaleLowerCase().trim()
}

const compact = (value) => normalizeMusicSearchText(value).replace(/[\p{P}\p{Z}\s]/gu, '')
const available = (track) => Boolean(track?.uri && track.title?.trim() && track.artist?.trim() && track.isPlayable !== false)
const artistNames = (track) => [track.artist, ...String(track.artist ?? '').split(/、|\s+&\s+|\s+feat\.\s+/iu)].flatMap((name) => {
  const parenthetical = name.match(/^(.+?)\s*\(([^()]+)\)$/u)
  return parenthetical ? [name, parenthetical[1], parenthetical[2]] : [name]
}).filter(Boolean)

function searchableBaseTitle(value) {
  return normalizeMusicSearchText(value).replace(/\s*[-–—(]\s*(?:live|remaster(?:ed)?(?:\s*\d{2,4})?|现场版|演唱会版|重制版)[^)]*\)?\s*$/iu, '').trim()
}

function versionKey(value) {
  const normalized = compact(value)
  if (normalized === 'live' || normalized === '现场' || normalized === '现场版' || normalized === '演唱会版') return 'live'
  if (normalized === 'remastered' || normalized === 'remaster' || normalized === '重制版') return 'remaster'
  return normalized
}

export function matchesMusicTarget(track, target) {
  if (!available(track)) return false
  if (!target) return true
  const title = compact(target.title)
  const artist = compact(target.artist)
  const album = compact(target.album)
  const version = versionKey(target.version)
  if (title && title !== compact(track.title) && title !== compact(searchableBaseTitle(track.title))) return false
  if (artist && !artistNames(track).some((name) => compact(name) === artist)) return false
  if (album && compact(track.album) !== album) return false
  if (version) {
    // An explicitly requested version must be supported by actual title/album metadata.
    const metadata = compact(`${track.title} ${track.album ?? ''}`)
    if (version === 'live') return /live|现场|演唱会/u.test(metadata)
    if (version === 'remaster') return /remaster|重制/u.test(metadata)
    return metadata.includes(version)
  }
  return true
}

export function exactSearchMatches(tracks, query, target = null) {
  const key = compact(query)
  const hasTarget = target && ['title', 'artist', 'album', 'version'].some((field) => compact(target[field]))
  if (!hasTarget && !key) return []
  return tracks.filter(available).map((track, index) => {
    const fullTitle = compact(track.title)
    const baseTitle = compact(searchableBaseTitle(track.title))
    const artists = artistNames(track).map(compact)
    const album = compact(track.album)
    let score = 0
    if (hasTarget) {
      if (matchesMusicTarget(track, target)) score = 100 + (target.title && compact(target.title) === fullTitle ? 2 : 0)
    } else {
      // Legacy query is an entity, not a general natural-language request. Do not accept
      // an unrelated track merely because the requested artist is one part of a combined query.
      if (key === fullTitle) score = 100
      else if (key === baseTitle) score = 98
      else if (artists.includes(key)) score = 90
      else if (album && key === album) score = 85
      else if (artists.some((artist) => [fullTitle, baseTitle, album].filter(Boolean).some((name) => key === `${artist}${name}` || key === `${name}${artist}`))) score = 95
    }
    return { track, index, score }
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score || a.index - b.index).map(({ track }) => track)
}

// Kept for callers that need metadata relevance, not a guarantee of an exact search match.
export function rankTextMatches(tracks, query) {
  const normalized = normalizeMusicSearchText(query)
  const terms = normalized.split(/[\s·、，,]+/u).filter(Boolean)
  return tracks.filter(available).map((track, index) => {
    const metadata = [track.title, track.artist, track.album].map(normalizeMusicSearchText)
    const score = terms.reduce((sum, term) => sum + metadata.filter((field) => field && field.includes(term)).length, 0)
    return { track, index, score }
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score || a.index - b.index).map(({ track }) => track)
}

export function musicQueryVariants(query, target = null) {
  // Only catalog entities are sent to Spotify; mood or conversation prose belongs to ranking.
  const entities = target ? [target.title, target.artist, target.album, target.version].filter(Boolean).join(' ') : ''
  const text = (entities || query || '').trim()
  return [...new Set([text, toSimplified(text), toTraditional(text)].filter(Boolean))]
}
