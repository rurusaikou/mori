import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { candidateMatches } from '../../../src/mori-agent/music/catalog/entity-resolver.mjs'
import { createSearchMusicTool, createPlaybackControlTool } from '../../../src/mori-agent/music/index.mjs'
import { safePublicReply } from '../../../src/mori-agent/response/delivery/public-response.mjs'
import { decisionResponse, validateDecisionContract } from '../../../src/mori-agent/agent/decision/decision-contract.mjs'

test('catalog does not infer performer identity from description', () => {
  const query = {entity:{name:'Example',artist:'Artist'}}
  assert.equal(candidateMatches({name:'Example',description:'Artist'},query),false)
  assert.equal(candidateMatches({name:'Example',performers:['Artist']},query),true)
})
test('music public operations return pending, never observed playback', async () => {
  assert.equal((await createSearchMusicTool().execute({query:'Example'})).status,'PENDING')
  assert.equal((await createPlaybackControlTool().execute({command:'PAUSE'})).status,'PENDING')
})
test('decision contract rejects unknown tools and delivery rejects protocol text', () => {
  assert.equal(validateDecisionContract(decisionResponse({toolCalls:[{name:'unknown',arguments:{}}]})).valid,false)
  assert.notEqual(safePublicReply('{"tool":"unknown"}'),'{"tool":"unknown"}')
})
test('memory schema is colocated with repository', () => {
  assert.ok(existsSync(new URL('../../../src/mori-agent/memory/repository/schema.sql',import.meta.url)))
})

import { mergeKnowledgeContext } from '../../../src/mori-agent/music/knowledge/knowledge-context.mjs'
test('same-title records with different verified identities stay separate', () => {
  const record = id => ({entity:{type:'track',name:'Same',externalIds:{wikidata:id}},aspect:'facts'})
  assert.equal(mergeKnowledgeContext([record('Q1')],[record('Q2')]).length,2)
  assert.equal(mergeKnowledgeContext([record('Q1')],[record('Q1')]).length,1)
})

import { readdirSync, readFileSync } from 'node:fs'
import { resolve, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
test('music and memory cannot import agent runtime or tools', () => {
  const root = fileURLToPath(new URL('../../../src/mori-agent/',import.meta.url))
  for (const domain of ['music','memory']) {
    for (const file of readdirSync(resolve(root,domain),{recursive:true,withFileTypes:true})) {
      if (!file.isFile() || !file.name.endsWith('.mjs')) continue
      const path = resolve(file.parentPath ?? file.path,file.name)
      for (const match of readFileSync(path,'utf8').matchAll(/(?:from\s+|import\s*)['"](\.[^'"]+)['"]/g)) {
        const target = relative(root,resolve(dirname(path),match[1]))
        assert.ok(!/^agent\/(runtime|tools)\//.test(target),`${path} -> ${target}`)
      }
    }
  }
})
