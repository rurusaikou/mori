/**
 * 模糊听歌请求。Brain 只整理推荐条件；真实候选、排除和 Spotify 播放由拥有用户授权
 * 的 Extension Action 层执行，避免服务端维护一份不完整的临时曲库。
 */
export function createRecommendMusicTool() {
  return {
    name: 'recommend_music',
    description: '用户想开始听歌或换一首且未指定唯一歌曲时使用：包括按歌手或专辑选歌、继续听当前歌手的其他歌曲、按偏好/心情/场景选歌、随机来一首。不是音乐知识查询，也不是沿当前队列移动到下一首',
    async execute(args) {
      return {
        status: 'PENDING',
        operation: 'recommend_music',
        query: typeof args?.query === 'string' ? args.query.trim() : '',
        excludeUris: Array.isArray(args?.excludeUris) ? args.excludeUris.filter((uri) => typeof uri === 'string' && uri) : [],
        ...(args.conditions ? { conditions: args.conditions } : {}),
        ...(args.task ? { task: args.task } : {}),
        ...(args.musicQuery ? { musicQuery: args.musicQuery } : {}),
        ...(args.preferredUris?.length ? { preferredUris: args.preferredUris } : {}),
        ...(args.effectiveConstraints ? { effectiveConstraints: args.effectiveConstraints } : {}),
        tracks: [],
      }
    },
  }
}
