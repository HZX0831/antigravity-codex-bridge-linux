import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const require = createRequire(import.meta.url)
const socketPath = join(process.env.CODEX_HOME || join(homedir(), '.codex'),
  'app-server-control', 'app-server-control.sock')

export const isUuid = (value) => typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)

export async function localImageInputs(images = []) {
  if (!Array.isArray(images)) throw new Error('images 必须是本机图片路径列表。')
  return Promise.all(images.map(async (image) => {
    if (typeof image !== 'string' || !isAbsolute(image)) throw new Error('请提供本机图片文件的绝对路径。')
    const path = resolve(image)
    if (!(await stat(path)).isFile()) throw new Error('图片路径必须指向本机文件。')
    return { type: 'localImage', path }
  }))
}

function waitForSocket(socket) {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController()
    const { signal } = listeners
    const finish = (callback, result) => {
      clearTimeout(timer)
      listeners.abort()
      callback(result)
    }
    const fail = (error) => finish(reject, error)
    const timer = setTimeout(() => fail(new Error('Codex App Server 请求超时，状态未知。')), 5000)
    const disconnected = () => fail(new Error('无法连接本机 Codex App Server，或连接已断开。'))
    socket.addEventListener('error', disconnected, { signal })
    socket.addEventListener('close', disconnected, { signal })
    socket.addEventListener('open', () => finish(resolve), { signal })
  })
}

export async function connectAppServer(onNotification) {
  let undici
  try {
    undici = require('undici')
  } catch {
    throw new Error('Codex App Server 连接需要 Node.js 的 undici 模块。')
  }
  const { Agent, WebSocket } = undici
  const dispatcher = new Agent({ connect: { socketPath } })
  const socket = new WebSocket('ws://localhost', { dispatcher })
  const pending = new Map()
  let sequence = 0
  let closing
  function settle(id, error, result) {
    const call = pending.get(id)
    if (!call) return
    clearTimeout(call.timer)
    pending.delete(id)
    if (error) call.reject(error)
    else call.resolve(result)
  }
  function disconnected() {
    for (const id of pending.keys()) settle(id, new Error('Codex App Server 连接已断开。'))
  }
  socket.addEventListener('error', disconnected)
  socket.addEventListener('close', disconnected)
  socket.addEventListener('message', (event) => {
    let response
    try {
      response = JSON.parse(event.data)
    } catch {
      return
    }
    if (response.method && response.id === undefined) {
      onNotification?.(response.method, response.params)
      return
    }
    const call = pending.get(response.id)
    if (call && !response.method) {
      const error = response.error && new Error(call.method + '：' + response.error.message)
      settle(response.id, error, response.result)
    }
  })
  const request = (method, params) => {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(id, new Error(method + '：请求超时，状态未知。')), 5000)
      pending.set(id, { method, resolve, reject, timer })
      try {
        socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        settle(id, error)
      }
    })
  }

  const close = () => {
    if (closing) return closing
    disconnected()
    socket.close()
    closing = dispatcher.destroy()
    return closing
  }
  try {
    await waitForSocket(socket)
    await request('initialize', {
      clientInfo: { name: 'codex_linux_mcp', version: '0.6.0' },
      capabilities: { experimentalApi: true },
    })
    socket.send(JSON.stringify({ method: 'initialized' }))
    return { request, close }
  } catch (error) {
    await close()
    throw error
  }
}

export async function withAppServer(operation, onNotification) {
  const { request, close } = await connectAppServer(onNotification)
  try {
    return await operation(request)
  } finally {
    await close()
  }
}

export async function queueMessage(threadId, prompt, resume, images) {
  if (prompt !== undefined && typeof prompt !== 'string') throw new Error('prompt 必须是文本。')
  const input = await localImageInputs(images)
  if (prompt?.trim()) input.unshift({ type: 'text', text: prompt, textElements: [] })
  if (!input.length) throw new Error('请提供消息正文或至少一张本机图片。')

  return withAppServer(async (request) => {
    const clientUserMessageId = randomUUID()
    const { queuedSubmission } = await request('thread/queue/add', {
      threadId,
      clientUserMessageId,
      input,
    })
    if (!queuedSubmission?.id || queuedSubmission.clientUserMessageId !== clientUserMessageId) {
      throw new Error('Codex 返回了无法识别的排队回执，排队状态未知。')
    }
    let warning
    if (resume) {
      try {
        const { thread } = await request('thread/read', { threadId, includeTurns: false })
        if (thread.status.type === 'notLoaded') {
          await request('thread/resume', { threadId, excludeTurns: true })
        }
      } catch (error) {
        warning = '消息已排队，恢复会话失败。' + error.message
      }
    }
    return { threadId, messageId: queuedSubmission.id, clientUserMessageId, status: 'queued', warning }
  })
}

export async function findInPages(request, method, params, match, deadline) {
  let cursor
  do {
    const page = await request(method, { ...params, cursor })
    const found = page.data.find(match)
    if (found) return found
    cursor = page.nextCursor
  } while (cursor && Date.now() < deadline)
  return undefined
}

export function finalReply(items) {
  const messages = items.filter((item) => item.type === 'agentMessage' && item.text)
  const final = messages.filter((item) => item.phase === 'final_answer')
  return (final.length ? final : messages.filter((item) => item.phase == null))
    .map((item) => item.text).join('\n\n') || undefined
}

function describeTurn(turn, matches) {
  const afterInput = turn.items.slice(turn.items.findIndex(matches) + 1)
  if (afterInput.some((item) => item.type === 'userMessage')) {
    return { turnId: turn.id, status: 'interleaved' }
  }
  if (turn.status === 'inProgress') return { turnId: turn.id, status: turn.status }
  return {
    turnId: turn.id,
    status: turn.status,
    reply: finalReply(afterInput),
    error: turn.error?.message,
  }
}

export function waitForQueuedReply(threadId, clientUserMessageId, timeoutMs) {
  return withAppServer(async (request) => {
    const deadline = Date.now() + timeoutMs
    const ids = { threadId, clientUserMessageId }
    const matches = (item) => item.type === 'userMessage' && item.clientId === clientUserMessageId

    while (true) {
      const queued = await findInPages(request, 'thread/queue/list', { threadId },
        (item) => item.clientUserMessageId === clientUserMessageId, deadline)
      let result = { status: queued ? 'queued' : 'pending' }
      if (!queued) {
        const turn = await findInPages(request, 'thread/turns/list',
          { threadId, itemsView: 'full', sortDirection: 'desc', limit: 5 },
          (entry) => entry.items.some(matches), deadline)
        if (turn) result = describeTurn(turn, matches)
      }
      if (!['queued', 'pending', 'inProgress'].includes(result.status)) {
        return { ...ids, ...result, timedOut: false }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { ...ids, ...result, timedOut: timeoutMs > 0 }
      await delay(Math.min(1000, remaining))
    }
  })
}
