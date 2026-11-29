/**
 * 模糊听歌请求。Brain 只整理推荐条件；真实候选、排除和 Spotify 播放由拥有用户授权
 * 的 Extension Action 层执行，避免服务端维护一份不完整的临时曲库。
 */
export function createRecommendMusicTool() {
  return {
    name: 'recommend_music',
    description: '用户想开始听歌或换一首，但没有指定唯一歌曲时，从可用曲库中选择并播放一首；包括随便/随机来一首、按心情场景选歌、想听别的歌。不是当前队列的“下一首”控制',
    async execute(args) {
      return {
        status: 'PENDING',
        operation: 'recommend_music',
        query: typeof args?.query === 'string' ? args.query.trim() : '',
        excludeUris: Array.isArray(args?.excludeUris) ? args.excludeUris.filter((uri) => typeof uri === 'string' && uri) : [],
        ...(args.conditions ? { conditions: args.conditions } : {}),
        ...(args.preferredUris?.length ? { preferredUris: args.preferredUris } : {}),
        tracks: [],
      }
    },
  }
}
