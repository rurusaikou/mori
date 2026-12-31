/** Playback Control 只生成客户端动作计划；Spotify 真实状态由 Extension 确认。 */
export function createPlaybackControlTool() {
  return {
    name: 'playback_control',
    description: '控制已经存在的播放对象：暂停、继续当前歌曲、按现有队列切到下一首或返回上一首。NEXT 仅表示相对当前歌曲前后导航；“随便/随机放一首”或没有当前歌曲时的开始播放属于选歌推荐，不是 NEXT',
    async execute(args) {
      const command = args?.command
      if (!['PAUSE', 'RESUME', 'NEXT', 'PREVIOUS'].includes(command)) throw new Error('playback_control.command 无效')
      return { status: 'PENDING', operation: 'playback_control', command, ...(args.effectiveConstraints ? { effectiveConstraints: args.effectiveConstraints } : {}) }
    },
  }
}
