export function knowledgeContextRecords(knowledge) {
  if (knowledge?.outcome !== 'found' || knowledge.requestedFact?.supported !== true || !knowledge.entity) return []
  const allowedFactIds = new Set(knowledge.requestedFact.factIds ?? [])
  const facts = (knowledge.facts ?? []).filter((fact) => allowedFactIds.has(fact.id)).slice(0, 12)
  const content = knowledge.requestedFact.aspect === 'background' ? (knowledge.content ?? []).slice(0, 2) : []
  if (!facts.length && !content.length) return []
  return [{
    lookupId: knowledge.lookupId,
    entity: knowledge.entity,
    aspect: knowledge.requestedFact.aspect,
    facts,
    content,
    providersChecked: knowledge.providersChecked ?? [],
    retrievedAt: knowledge.retrievedAt,
    expiresAt: knowledge.expiresAt ?? null,
  }]
}

export function mergeKnowledgeContext(existing = [], incoming = []) {
  const keyed = new Map()
  for (const [index, item] of [...existing, ...incoming].entries()) {
    const ids = Object.entries(item.entity?.externalIds ?? {}).filter(([, id]) => id).sort(([a], [b]) => a.localeCompare(b))
    const key = JSON.stringify([item.entity?.type, ids.length ? ids : ['lookup', item.lookupId ?? index, item.entity?.name, item.entity?.artist], item.aspect])
    keyed.set(key, item)
  }
  return [...keyed.values()].slice(-8)
}

