import { execFile } from 'node:child_process'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, createConnection } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const agy = process.env.ANTIGRAVITY_AGENTAPI_EXE || '/home/noi/.local/bin/agy'
const bindings = new Map()
const conversationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const workspace = dirname(fileURLToPath(import.meta.url))
let bindingSocket

function localAddress(value) {
  const address = typeof value === 'string' ? value.trim() : ''
  const qualified = address.includes('://') ? address : 'http://' + address
  const url = URL.canParse(qualified) ? new URL(qualified) : null
  if (!url || !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('agy 语言服务地址必须是本机回环地址。')
  }
  return url.origin
}

function credentials({ conversationId, address, token, version }) {
  if (!conversationPattern.test(conversationId) || typeof token !== 'string' || !token) {
    throw new Error('当前 agy 命令环境缺少会话 ID 或回信凭据。')
  }
  return {
    ANTIGRAVITY_CONVERSATION_ID: conversationId,
    ANTIGRAVITY_LS_ADDRESS: localAddress(address),
    ANTIGRAVITY_CSRF_TOKEN: token,
    ANTIGRAVITY_LS_VERSION: version || '',
  }
}

async function agentApi(env, ...args) {
  try {
    const { stdout } = await run(agy, ['agentapi', ...args], {
      env: { ...process.env, ...env },
      timeout: 15000,
    })
    const result = JSON.parse(stdout)
    if (Object.hasOwn(result, 'response') && !result.error) return result.response
  } catch (error) {
    const output = error.stdout || ''
    let detail
    try {
      detail = JSON.parse(output).error
    } catch {
      // Keep errors from the child process arguments out of MCP responses.
    }
    if (typeof detail === 'string' && detail) {
      throw new Error(detail.replaceAll(env.ANTIGRAVITY_CSRF_TOKEN, '<redacted>').slice(0, 300))
    }
    if (error.killed) throw new Error('agy Agent API 请求超时，回执状态未知。')
  }
  throw new Error('agy Agent API 未返回成功回执。')
}

function respond(socket, value) {
  socket.end(JSON.stringify(value) + '\n')
}

function receiveBinding(socket) {
  socket.setEncoding('utf8')
  socket.setTimeout(18000, () => socket.destroy())
  socket.on('error', () => {})
  let buffer = ''
  async function read(chunk) {
    buffer += chunk
    if (buffer.length > 8192) {
      socket.destroy()
      return
    }
    const end = buffer.indexOf('\n')
    if (end === -1) return
    socket.off('data', read)
    try {
      const env = credentials(JSON.parse(buffer.slice(0, end)))
      const id = env.ANTIGRAVITY_CONVERSATION_ID
      await agentApi(env, 'get-conversation-metadata', id)
      bindings.set(id, env)
      respond(socket, { ok: true })
    } catch (error) {
      respond(socket, { error: error.message })
    }
  }
  socket.on('data', read)
}

function listen() {
  if (bindingSocket) return bindingSocket
  const dir = mkdtempSync(join(workspace, '.agy-codex-'))
  const path = join(dir, 'bind.sock')
  const server = createServer(receiveBinding)
  bindingSocket = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.unref()
      resolve(path)
    })
  }).catch((error) => {
    bindingSocket = undefined
    rmSync(dir, { recursive: true, force: true })
    throw error
  })
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  process.once('SIGTERM', () => process.exit(143))
  return bindingSocket
}

const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'"

export async function replyChannel(conversationId) {
  if (typeof conversationId !== 'string' || !conversationPattern.test(conversationId)) {
    throw new Error('请提供当前 agy 会话的 conversationId。')
  }
  if (bindings.has(conversationId)) return { status: 'bound' }
  const path = await listen()
  const script = fileURLToPath(new URL('./codex_linux_mcp.mjs', import.meta.url))
  return {
    status: 'unbound',
    command: [process.execPath, script, '--bind-agy', path, conversationId].map(quote).join(' '),
    instructions: '在原 agy 会话的命令工具中执行一次绑定命令。绑定仅对当前 MCP 进程和当前 agy 会话有效。',
  }
}

export async function bindAgy(path, expectedId) {
  const { ANTIGRAVITY_CONVERSATION_ID: conversationId, ANTIGRAVITY_LS_ADDRESS: address,
    ANTIGRAVITY_CSRF_TOKEN: token, ANTIGRAVITY_LS_VERSION: version } = process.env
  if (!conversationPattern.test(expectedId) || (conversationId && conversationId !== expectedId)) {
    throw new Error('请从请求绑定的原 agy 会话执行此命令。')
  }
  const input = { conversationId: expectedId, address, token, version }
  input.address = credentials(input).ANTIGRAVITY_LS_ADDRESS
  if (!path) throw new Error('缺少来自 MCP reply_channel 的套接字路径。')
  const endpoint = resolve(path)
  const dir = dirname(endpoint)
  if (dirname(dir) !== workspace || !/^\.agy-codex-[a-zA-Z0-9]{6}$/.test(basename(dir)) ||
      basename(endpoint) !== 'bind.sock') {
    throw new Error('套接字路径必须来自 MCP reply_channel。')
  }
  const directory = lstatSync(dir)
  const entry = lstatSync(endpoint)
  if (!directory.isDirectory() || (directory.mode & 0o077) ||
      directory.uid !== process.getuid() || !entry.isSocket() || entry.uid !== process.getuid()) {
    throw new Error('MCP 绑定套接字的本地权限不匹配。')
  }
  const socket = createConnection(endpoint)
  socket.setTimeout(17500, () => socket.destroy(new Error('MCP 绑定请求超时。')))
  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject)
      socket.once('connect', () => {
        const lines = createInterface({ input: socket })
        lines.once('close', () => reject(new Error('MCP 绑定连接提前关闭。')))
        lines.once('line', (line) => {
          try {
            const result = JSON.parse(line)
            if (!result.ok) throw new Error(result.error || 'MCP 拒绝绑定。')
            resolve()
          } catch (error) {
            reject(error)
          }
        })
        socket.write(JSON.stringify(input) + '\n')
      })
    })
  } finally {
    socket.destroy()
  }
}

export async function deliverReply(conversationId, threadId, text, delivery) {
  const env = bindings.get(conversationId)
  if (!env) {
    delivery.status = 'unbound'
    delivery.error = '请先通过 MCP reply_channel 绑定原 agy 会话。'
    return
  }
  delivery.status = 'sending'
  try {
    await agentApi(env, 'send-message', '--title=Codex 执行回信', conversationId,
      '来源 Codex threadId = ' + threadId + '\n\n' + text)
    delivery.status = 'sent'
  } catch (error) {
    delivery.status = 'failed'
    delivery.error = error.message
  }
}
