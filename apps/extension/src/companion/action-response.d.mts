import type { ActionOutcome, MusicActionExecution, MusicTrack } from '@mori/domain'

type MusicRequest = { type: 'music_request'; intent: 'SEARCH' | 'RECOMMEND' }
type PlaybackControl = { type: 'playback_control'; command: 'PAUSE' | 'RESUME' | 'NEXT' | 'PREVIOUS' }
export function completedActionResponse(action: MusicRequest | PlaybackControl, track: MusicTrack | null, execution?: MusicActionExecution | null): string
export function failedActionResponse(action: MusicRequest | PlaybackControl, execution: { outcome: ActionOutcome; selectedTrack?: MusicTrack | null; failedStage?: string }): string
