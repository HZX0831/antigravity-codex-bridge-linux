# Antigravity ↔ Codex Bridge (Linux CLI)

Linux CLI 版双向会话桥接（基于 stdio MCP + Codex App Server + Antigravity Agent API），让本机运行的 **Antigravity CLI (`agy`)** 与 **Codex CLI (`codex`)** 可以互相派单、追踪进度、排队插话（支持文本与本地图片）并自动回信。

> 灵感与工具接口设计参考 [KamishiroRei/antigravity-codex-bridge](https://github.com/KamishiroRei/antigravity-codex-bridge)（Windows 桌面版）。本仓库针对 Linux CLI 环境重写了底层通道：使用 Codex App Server 控制套接字（`~/.codex/app-server-control/app-server-control.sock`）与 `agy agentapi` 完成双向通信。

---

## 功能概览

- **派单与多轮追发**：通过 `create_thread` 新建任务，或用 `send_message_to_thread` 对已有会话追发（空闲时 `turn/start` 开新回合，运行中 `turn/steer` 注入当前回合），支持 `model`、`thinking` 与 `images`。
- **自动回信到原 `agy` 会话**：通过 `reply_channel` 完成一次会话绑定后，由 MCP 后台监听回合结束并自动调用 `agy agentapi send-message` 将结果投递回来源 `agy` 会话，无需手动运行接收脚本，也不必把 `ANTIGRAVITY_CSRF_TOKEN` 暴露给 Codex 子进程。
- **向本机已有/TUI 会话排队发信**：通过 `queue_message_to_thread`（支持文本与 `images` 本地图片，默认自动 `resume` 未加载会话）+ `wait_queued_reply` 向本机任意已有 Codex 会话安全插队并同步取回本次回复。
- **项目与历史检索**：通过 `list_projects`、`list_threads`、`read_thread`、`wait_threads` 查询本机 Codex 项目、所有历史会话（`cli` / `vscode` / `exec` / `appServer`）与执行状态。

---

## 环境要求

- Linux（x86_64 / arm64）
- **Node.js 22+**（需内置 `undici` WebSocket/Unix Socket 支持）
- 本机已安装并登录：
  - **Antigravity CLI (`agy`)**（测试版本 `1.5.18`）
  - **Codex CLI (`codex`)**（测试版本 `0.172.0`，且本机已运行 Codex App Server 控制套接字 `~/.codex/app-server-control/app-server-control.sock`）

---

## 安装与注册

1. 克隆仓库：

```bash
git clone https://github.com/HZX0831/antigravity-codex-bridge-linux.git
cd antigravity-codex-bridge-linux
```

2. 注册到 Antigravity CLI 的全局 MCP 配置（保留现有其他 MCP 服务）：

```bash
agy mcp add codex_linux node "$(pwd)/scripts/codex_linux_mcp.mjs"
agy mcp list
```

3. **重载会话使 MCP 生效**：在当前 `agy` 会话中执行退出并用 `agy --resume <conversation_id>` 恢复，或新开一个 `agy` 会话即可加载 `codex_linux` 工具。

---

## MCP 工具一览

| 工具名 | 用途 | 配套工具 / 说明 |
| --- | --- | --- |
| `reply_channel` | 检查或获取当前 `agy` 会话的一次性回信绑定命令 | 返回 `unbound` 时在原 `agy` 命令工具中执行返回的 `--bind-agy` 命令，直至返回 `bound` |
| `list_projects` | 列出本机登记的 Codex 项目，按 `cwd` 匹配归属项目 | — |
| `list_threads` | 列出本机 Codex 会话（支持 `projectId`、`cwd`、`search`、`archived` 筛选） | 返回 `nextCursor` 分页 |
| `create_thread` | 在指定目录或项目中创建新 Codex 会话并启动首回合 | 需传 `antigravityConversationId`，配合 `wait_threads` / `read_thread` |
| `send_message_to_thread` | 向已有会话追发（空闲时 `turn/start`，运行中 `turn/steer`） | 需传 `antigravityConversationId`，支持 `model`、`thinking`、`images` |
| `wait_threads` | 轮询 1~8 个会话的回合状态、工具标记与 `replyDelivery` | 传 `afterCursor` 增量等待 |
| `read_thread` | 读取指定 `threadId` 的历史回合、回复文本与 `replyDelivery` | — |
| `queue_message_to_thread` | 按 UUID 向任意已有会话（如 `codex-tui`）排入纯文本或本机图片 | 返回 `clientUserMessageId`，不会自动回信给 `agy` |
| `wait_queued_reply` | 等待 `queue_message_to_thread` 对应的 Codex 回合完成并取回回复 | 传入 `threadId` 与 `clientUserMessageId` |

---

## 常见用法流程

### 1. 派发新任务并自动回信到 `agy`
1. 调用 `codex_linux.reply_channel({ antigravityConversationId })`。
2. 若返回 `unbound`，在当前 `agy` 会话的命令工具中执行它返回的绑定命令（该命令会连接当前 MCP 进程的本地 Unix 套接字 `.agy-codex-*/bind.sock` 验证 `get-conversation-metadata`），再次调用 `reply_channel` 确认为 `bound`。
3. 调用 `codex_linux.create_thread` 派单，记录返回的 `threadId`。
4. 调用 `codex_linux.wait_threads` 等待回合完成，同时 `agy` 会自动收到 `来源 Codex threadId = ...` 的独立系统推送回信。

### 2. 向本机已有 `codex-tui` / 历史会话插队发信（支持图片）
1. 用 `codex_linux.list_threads` 找到目标会话的 `id`（UUID）。
2. 调用 `codex_linux.queue_message_to_thread({ threadId, prompt, images })`（`prompt` 与 `images` 至少提供一项），记录返回的 `clientUserMessageId`。
3. 调用 `codex_linux.wait_queued_reply({ threadId, clientUserMessageId })` 取回本次排队的回复文本。

---

## 仓库结构

```text
.
├── AGENTS.md                   # 给 agy / AI Agent 阅读的部署与调用规范
├── LICENSE                     # MIT License
├── README.md                   # 人类阅读的项目说明与使用文档
└── scripts/
    ├── codex_linux_mcp.mjs     # stdio MCP 主入口与工具路由
    ├── codex_threads.mjs       # create_thread / send_message_to_thread / wait_threads / read_thread 实现
    ├── codex_queue.mjs         # Codex App Server WebSocket 客户端与 queue_message_to_thread / wait_queued_reply
    └── agy_reply.mjs           # reply_channel 本地套接字绑定与 agy agentapi 自动回信投递
```

---

## 注意事项

- **凭据隔离**：`reply_channel` 的绑定仅保存在当前 `codex_linux_mcp.mjs` 进程内存中；`ANTIGRAVITY_CSRF_TOKEN` 不会透传给 Codex 任务本身。MCP 进程重启或 `agy` 重载后需重新执行一次绑定。
- **沙箱提示**：在 `agy` 中执行 `agy mcp add` 写入 `~/.gemini/config/mcp_config.json` 时，如受终端沙箱限制（只读文件系统），需授权在沙箱外执行该命令。

[MIT License](LICENSE)
