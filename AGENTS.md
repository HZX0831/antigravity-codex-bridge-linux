# Antigravity ↔ Codex Linux Bridge — Agent Guide (`AGENTS.md`)

本文件面向 **Antigravity (`agy`)** 或其他 AI Coding Agent，说明如何在 Linux 环境下部署、验证并调用 `codex_linux` MCP 桥接服务。

## 1. 部署与注册步骤

1. 确认本机环境：
   - Node.js >= 22（`node --version`）
   - `agy` 与 `codex` CLI 可执行
   - Codex App Server 控制套接字存在（默认 `~/.codex/app-server-control/app-server-control.sock`）
2. 将仓库中的 `scripts/codex_linux_mcp.mjs` 注册为 `agy` 的 stdio MCP 服务（保留现有其他 MCP 配置）：
   ```bash
   agy mcp add codex_linux node "<绝对路径>/scripts/codex_linux_mcp.mjs"
   agy mcp list
   ```
   - 注意：如果终端沙箱限制写入 `~/.gemini/config/mcp_config.json`（报错 `read-only file system`），需申请用户授权在沙箱外执行 `agy mcp add`。
3. 验证 stdio 握手（可选）：
   ```bash
   printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n' | node "<绝对路径>/scripts/codex_linux_mcp.mjs"
   ```
4. **重要**：正在运行中的 `agy` 会话不会自动热加载新加入 `mcp_config.json` 的 MCP 工具。注册完成后，提示用户退出并用 `agy --resume <ANTIGRAVITY_CONVERSATION_ID>` 恢复会话（或重载 MCP）以注入 `codex_linux` 工具。

## 2. 在 `agy` 会话中使用桥接的规范

### 2.1 获取当前 `antigravityConversationId`
- 从环境变量 `ANTIGRAVITY_CONVERSATION_ID` 或当前会话上下文中获取 UUID。

### 2.2 需要自动回信时的流程（`create_thread` / `send_message_to_thread`）
1. 先调用 `codex_linux.reply_channel({ antigravityConversationId })`。
2. 若返回 `status: "unbound"`：
   - **原样执行**它返回的 `command`（即 `node .../codex_linux_mcp.mjs --bind-agy <bind.sock> <conversationId>`）。
   - 该命令会在当前 `agy` 环境中读取 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`，通过本地 Unix 套接字把凭据安全交给当前 `codex_linux` MCP 进程，并由 MCP 进程调用 `agy agentapi get-conversation-metadata` 校验通过后完成绑定。
   - 绑定完成后再次调用 `codex_linux.reply_channel` 确认 `status: "bound"`。
3. 调用 `codex_linux.create_thread`（传 `antigravityConversationId`、`target: { type: "directory", cwd: "<绝对路径>" }`、`prompt`）或 `codex_linux.send_message_to_thread`。
   - 两者差异：`send_message_to_thread` 在目标空闲时调用 `turn/start`，在运行中时调用 `turn/steer` 注入当前回合；两者都会由 MCP 后台 `observeTurn` 监听并在结束后自动推送回信到原 `agy` 会话。
4. 调用 `codex_linux.wait_threads`（每次可携带上次返回的 `cursor` 作为 `afterCursor`）或 `codex_linux.read_thread` 检查进度与 `replyDelivery.status`（`pending` / `sending` / `sent` / `failed` / `skipped` / `unbound`）。

### 2.3 向本机已有/外部会话发信（`queue_message_to_thread` + `wait_queued_reply`）
1. 用 `codex_linux.list_threads` 查找目标 Codex 会话 UUID（支持 `codex-tui`、`exec`、`vscode` 等来源）。
2. 调用 `codex_linux.queue_message_to_thread({ threadId, prompt, images, resume })`：
   - `prompt` 与 `images`（本机图片绝对路径数组）至少提供一项；
   - 底层调用 `thread/queue/add`，不会打断运行中的回合，也不绑定 `agy` 自动回信；
   - 记录返回的 `clientUserMessageId`。
3. 调用 `codex_linux.wait_queued_reply({ threadId, clientUserMessageId, timeoutMs })` 等待该条排队消息对应的回合完成并直接读取 `reply`。如果超时（`timedOut: true`），复用同一个 `clientUserMessageId` 继续调用即可。

## 3. 安全与环境边界提醒
- 不要把 `ANTIGRAVITY_CSRF_TOKEN` 写入任何仓库文件或打印到输出中。
- `bind.sock` 仅用于当前 MCP 进程与当前 `agy` 会话之间的本地凭据传递，权限受目录 `0700` 与同 UID 校验保护；MCP 进程重启后绑定失效，需要重新调用 `reply_channel` 绑定。
