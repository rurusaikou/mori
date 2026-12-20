import type { MusicTrack, MusicSearchTarget } from '@mori/domain'
export function rankTextMatches(tracks: MusicTrack[], query: string): MusicTrack[]
export function exactSearchMatches(tracks: MusicTrack[], query: string, target?: MusicSearchTarget | null): MusicTrack[]
export function matchesMusicTarget(track: MusicTrack, target?: MusicSearchTarget | null): boolean
export function normalizeMusicSearchText(value: unknown): string
export function musicQueryVariants(query: string, target?: MusicSearchTarget | null): string[]
