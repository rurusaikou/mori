import type { MusicActionExecution } from '@mori/domain'
import type { AgentClientAction } from '../../companion/companion-service'
import type { MusicController } from './music-controller'
import type { createMusicCandidateService, actionFailure } from '../catalog/music-candidate-service'
import type { logInfo, logError } from '../../background/logger'
export function createAgentActionExecutor(deps: {
  music: MusicController
  findMusicCandidates: ReturnType<typeof createMusicCandidateService>
  actionFailure: typeof actionFailure
  logInfo: typeof logInfo
  logError: typeof logError
  onSelected?: (request: { actionId?: string }) => void
}): (request: AgentClientAction) => Promise<MusicActionExecution>
