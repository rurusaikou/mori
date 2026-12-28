# Mori Chrome 扩展

[首次安装与连接 Spotify](../../README.md#快速开始) · [API 配置](../api/README.md) · [Agent 执行链路](../api/src/mori-agent/README.md)

扩展使用 Manifest V3。开发时在仓库根目录运行 `pnpm dev` 和 `pnpm dev:host`，聊天另开终端运行 `pnpm dev:api`。Chrome 加载包含 [manifest.json](manifest.json) 的 `apps/extension/` 目录。构建脚本会生成清单引用的 `build/` 文件。

## 代码入口

| 运行位置 | 职责 |
|---|---|
| [Service Worker](src/background/service-worker.ts) | 处理工具栏点击、跨标签页状态和扩展消息，调用 Spotify Provider |
| [Content Script](src/content/) 与 [MoriPresence](src/mori/MoriPresence.tsx) | 注入 Shadow DOM，接收播放状态和聊天增量，管理悬浮窗 |
| [扩展选项](src/options/options.html) | 设置公开的 Client ID、播放页面和 API 地址，连接或断开 Spotify |
| [Offscreen Document](src/offscreen/offscreen.ts) | 承载独立的 [Player Host](../player-host/src/)，让播放页面不依赖当前网页 |

Spotify OAuth 和 REST 访问位于 [Spotify Provider](src/providers/spotify/)。网页 UI 通过[扩展消息](src/shared/runtime-client.ts)请求操作。Spotify Web Playback SDK 在 Player Host 内执行。

## 从现象定位问题

- **图标点了没反应**　先确认当前是允许注入脚本的网页，重新加载扩展后刷新页面。工具栏的显示与关闭由 [Presence Controller](src/background/presence-controller.ts) 管理。
- **手动播放也失败**　检查连接状态、播放页面地址和 [Music Controller](src/music/playback/music-controller.ts)。开发地址默认为 `http://127.0.0.1:3210/playback-host/`，保留末尾斜杠。本地服务将这个地址映射到 `apps/player-host/dist/index.html`。
- **手动能播放，对话点歌失败**　从 [Companion Service](src/companion/companion-service.ts) 检查 API 是否返回动作，再看[候选检索](src/music/catalog/music-candidate-service.ts)和[动作执行](src/music/playback/agent-action-executor.mjs)。在 `chrome://extensions` 打开 Mori 的 Service Worker 检查视图，对照 API 日志中的 requestId。
- **回复重复或中途跳变**　后台解析 SSE 后转发给 MoriPresence。`delta` 追加文本，`reset` 清除旧稿，`tool_start` 只更新工具状态。[ChatPanel](src/chat/ChatPanel.tsx) 在本轮没有显示过流式正文时才播放逐字动画。
