# Mori

Mori 是一个住在 Chrome 网页里的音乐伙伴。你可以边工作边听 Spotify，切换标签页后继续聊天，也可以把一首歌和当时的心情一起存成「瞬间」。

比如，正在听的歌换了，你还想聊上一首。Mori 会结合对话记录和播放器状态，区分你正在听的歌和刚才讨论的歌。你也可以直接点歌，或者让它从曲库里挑一首。

| 想做什么 | 怎么用 |
|---|---|
| 一起听歌 | 在悬浮窗里浏览歌单、播放、暂停和切歌 |
| 点歌或找新音乐 | 说出歌名、歌手或听歌场景。扩展负责检索、选曲和确认播放结果 |
| 聊音乐 | 接着聊刚才的歌、推荐理由或自己的感受。外部音乐资料查询需要单独开启 |
| 记住喜欢的音乐 | 手动保存「瞬间」。启用服务端记忆后，可在设置页确认、修改、拒绝或删除候选。见[记忆配置与验证](apps/api/README.md#会话与长期记忆) |

目前以本地开发为主。实际播放需要 Spotify Premium 和可用的播放设备。聊天需要启动 Mori API 并配置支持工具调用的模型。

## 快速开始

准备 Chrome 116 或更高版本、Node.js 22.9+ 和 [项目指定的 pnpm 版本](package.json)。以下命令都在仓库根目录执行。

```bash
pnpm install
pnpm check
```

### 1. 配置聊天服务

在仓库根目录创建或编辑 `.env.local`。下面以本机已安装的 Ollama 模型为例，模型名填本机实际可用的名称。

```dotenv
MELODATA_BASE_URL=https://melodata.voltenworks.com/api/v1
MORI_LLM_API_STYLE=chat_completions
MORI_LLM_ENDPOINT=http://127.0.0.1:11434
MORI_LLM_MODEL=qwen3.5:4b
MORI_LLM_SEND_API_KEY=false
MORI_LLM_REASONING_EFFORT=none
```

**当前 API 启动时就会检查 `MELODATA_BASE_URL`**。请按实际服务地址配置。调用音乐画像分析时还需要 `MELODATA_API_KEY`。远程模型、数据库、音乐知识源及日志配置见 [API 使用说明](apps/api/README.md)。

### 2. 启动本地服务

分别在三个终端运行。只体验手动播放时，可以跳过聊天服务配置和第三个终端。

| 命令 | 作用 | 检查方式 |
|---|---|---|
| `pnpm dev` | 构建并监听扩展 | 查看 `apps/extension/build/` 是否生成 |
| `pnpm dev:host` | 启动播放页面 | 默认地址为 `http://127.0.0.1:3210/playback-host/` |
| `pnpm dev:api` | 启动对话与记忆服务 | 运行 `curl http://127.0.0.1:3211/health`，确认返回 `ok: true` |

健康检查只反映 API 和记忆配置状态。验证模型连接可在开发环境打开 `http://127.0.0.1:3211/agent-playground`，发送一句问候。

### 3. 加载扩展并连接 Spotify

1. 打开 `chrome://extensions`，开启开发者模式，点击「加载已解压的扩展程序」，选择 **`apps/extension/`**。`manifest.json` 在这一层。
2. 打开扩展选项，把页面显示的 Redirect URI 完整登记到 Spotify Developer Dashboard。
3. 填写 Spotify Client ID，保留本地 Playback Host URL 和 Mori API URL，保存后点击「连接 Spotify」。
4. 打开普通 HTTP 或 HTTPS 网页，点击工具栏中的 Mori 图标。先从歌单手动播放一首歌，再试试在对话里说「暂停一下」。

更新扩展代码后，在扩展管理页重新加载 Mori 并刷新测试网页。修改 `.env.local` 后重启 API。

## 一次点歌如何完成

```mermaid
flowchart LR
    UI[网页悬浮窗] <-->|消息| BG[扩展后台]
    BG -->|对话与播放状态| API[Mori API]
    API -->|回复或动作计划| BG
    BG -->|检索候选| Catalog[用户曲库与 Spotify 目录]
    BG -->|播放指令| Host[Offscreen 页面中的 Player Host]
    Host -->|播放观察| BG
    BG -->|动作结果回写| API
```

API 负责理解请求并生成动作计划。扩展执行选歌与播放，核对实际曲目和播放状态后展示结果。排查「说要播放却没响」时，需要同时查看 API 决策和扩展执行记录。

## 开发导航

| 入口 | 内容 |
|---|---|
| [Chrome 扩展](apps/extension/README.md) | 悬浮窗、Spotify 连接、播放控制及浏览器排障 |
| [Mori API](apps/api/README.md) | 环境变量、接口、调试页面、NORMAL / DEBUG / TRACE 日志 |
| [Agent 源码导读](apps/api/src/mori-agent/README.md) | 对话决策、工具调用、结果回写与记忆 |
| [播放页面](apps/player-host/src/) | Spotify Web Playback SDK 和播放状态 |
| [共享协议](packages/contracts/) · [领域类型](packages/domain/) | 播放通道、音乐和对话数据结构 |

`pnpm build` 构建扩展与播放页面，产物分别写入 `apps/extension/build/` 和 `apps/player-host/dist/`。单独构建使用 `pnpm build:extension` 或 `pnpm build:host`。正式部署播放页面时使用 HTTPS，并在扩展选项里更新其地址。

`pnpm test:api` 运行 API 回归，`pnpm test:api:unified` 运行对照入口。两者都包含需要监听本机端口的测试。使用真实模型评估前，先阅读 [API 评测说明](apps/api/README.md#真实模型评测)。

本地日志可能包含对话、播放记录和记忆。请勿提交 `.env.local`、日志或个人数据。
