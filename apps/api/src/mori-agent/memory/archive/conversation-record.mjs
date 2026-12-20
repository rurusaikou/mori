export function conversationRecord(input, userId, exchangeId, role, status, createdAt) {
  const track = input.currentTrack
    ? { uri: input.currentTrack.uri ?? `local:${input.currentTrack.artist}:${input.currentTrack.title}`, title: input.currentTrack.title, artist: input.currentTrack.artist }
    : null
  return { userId, exchangeId, role, status, content: input.userMessage, track, timeZone: input.timeZone ?? 'UTC', createdAt }
}

