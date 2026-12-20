export function sameCandidateName(left, right) {
  const rightNames = [right.name, ...(right.aliases ?? [])].map(normalizeText)
  return [left.name, ...(left.aliases ?? [])].map(normalizeText).some((name) => rightNames.includes(name))
}

export function candidateMatches(candidate, query) {
  const names = [candidate.name, ...(candidate.aliases ?? [])].map(normalizeText)
  if (!names.includes(normalizeText(query.entity.name))) return false
  if (query.entity.version && !(candidate.version && normalizeText(candidate.version) === normalizeText(query.entity.version))) return false
  if (!query.entity.artist) return true
  const artist = normalizeText(query.entity.artist)
  // description 中提到歌手只能用于召回，不能证明该歌手实际演唱了这首歌。
  return (candidate.performers ?? []).some((value) => normalizeText(value) === artist)
}

export function normalizeText(value) { return String(value ?? '').normalize('NFKC').toLocaleLowerCase('zh-CN').replaceAll(/[\s·・\-—_《》〈〉「」『』]/gu, '') }
