import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const personaPath = fileURLToPath(new URL('./mori-persona.md', import.meta.url))
let cachedPersona

export async function loadMoriPersona() {
  // Mori has one coherent identity. Musical taste and humor are dimensions of that identity,
  // while Tool selection and authorization remain outside this Persona file.
  cachedPersona ??= readFile(personaPath, 'utf8')
  return cachedPersona
}
