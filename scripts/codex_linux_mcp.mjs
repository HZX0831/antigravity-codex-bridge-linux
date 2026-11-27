import { createInterface } from 'node:readline'
import { bindAgy, replyChannel } from './agy_reply.mjs'
import { isUuid, queueMessage, waitForQueuedReply } from './codex_queue.mjs'
import {
  closeThreadClients, createThread, listProjects, listThreads, readThread, sendMessageToThread, waitThreads,
} from './codex_threads.mjs'

const imagesParam = {
  type: 'array',
  items: { type: 'string', description: '本机图片文件的绝对路径。' },
}

const turnOptions = {
  model: { type: 'string', description: '新回合使用的 Codex 模型。' },
  thinking: { type: 'string', description: '新回合的推理强度，取值取决于模型。' },
  images: imagesParam,
}

const tools = [
  {
    name: 'reply_channel',
    description: '检查当前 agy 会话的自动回信通道，或获取一次性绑定命令。绑定后所有任务自动回信。',
    inputSchema: {
      type: 'object',
      properties: {
        antigravityConversationId: { type: 'string', description: '当前反重力会话 ID。' },
      },
      required: ['antigravityConversationId'],
    },
  },
  {
    name: 'list_projects',
    description: '列出本机登记的 Codex 项目，可按目录找出最具体的归属项目。',
    inputSchema: {
      type: 'object',
      properties: { cwd: { type: 'string', description: '实际项目工作目录的绝对路径。' } },
    },
  },
  {
    name: 'list_threads',
    description: '列出本机 Codex 会话，支持项目、目录、标题、归档筛选和分页。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        cwd: { type: 'string', description: '查找该绝对目录及其子目录下的会话。' },
        search: { type: 'string', description: '标题关键词。' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        cursor: { type: 'string', description: '上一页返回的 nextCursor。' },
        archived: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'create_thread',
    description: '在本机 Codex 项目或目录中创建任务并返回 threadId。',
    inputSchema: {
      type: 'object',
      properties: {
        antigravityConversationId: { type: 'string', description: '当前反重力会话 ID。' },
        target: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['directory', 'project'] },
            projectId: { type: 'string', description: '使用 list_projects 返回的项目 ID。' },
            cwd: { type: 'string', description: '工作目录绝对路径。' },
          },
          required: ['type'],
        },
        title: { type: 'string', description: 'Codex 会话的原生标题。' },
        prompt: { type: 'string' },
        ...turnOptions,
      },
      required: ['antigravityConversationId', 'target', 'prompt'],
    },
  },
  {
    name: 'wait_threads',
    description: '查看本机 Codex 会话的回合与工具进度，等待完成或需要人工处理。',
    inputSchema: {
      type: 'object',
      properties: {
        targets: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            properties: {
              threadId: { type: 'string' },
              afterCursor: { type: 'string' },
            },
            required: ['threadId'],
          },
        },
        timeoutMs: { type: 'integer', minimum: 0, maximum: 45000, default: 30000 },
      },
      required: ['targets'],
    },
  },
  {
    name: 'read_thread',
    description: '读取本机 Codex 会话的状态以及分页的回合历史。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        cursor: { type: 'string', description: '上一页返回的 nextCursor。' },
        turnLimit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
      required: ['threadId'],
    },
  },
  {
    name: 'send_message_to_thread',
    description: '向已有 Codex 会话追发。空闲时开启新回合，运行时追加到当前回合。',
    inputSchema: {
      type: 'object',
      properties: {
        antigravityConversationId: { type: 'string' },
        threadId: { type: 'string' },
        prompt: { type: 'string' },
        ...turnOptions,
      },
      required: ['antigravityConversationId', 'threadId', 'prompt'],
    },
  },
  {
    name: 'queue_message_to_thread',
    description: '按 UUID 向本机已有的 Codex 会话排入文本或本机图片，至少提供一项。将返回的 clientUserMessageId 传给 wait_queued_reply 可等待回复。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: '目标 Codex 会话的 UUID。' },
        prompt: { type: 'string', description: '要排入现有 Codex 会话的消息正文。可与图片一起提交。' },
        images: imagesParam,
        resume: { type: 'boolean', default: true, description: '排队后尝试恢复未加载的会话。' },
      },
      required: ['threadId'],
    },
  },
  {
    name: 'wait_queued_reply',
    description: '等待 queue_message_to_thread 对应的 Codex 回合结束。超时后复用同一 ID 继续等待。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: '目标 Codex 会话的 UUID。' },
        clientUserMessageId: { type: 'string', description: 'queue_message_to_thread 返回的 clientUserMessageId。' },
        timeoutMs: { type: 'integer', minimum: 0, maximum: 45000, default: 30000 },
      },
      required: ['threadId', 'clientUserMessageId'],
    },
  },
]

const handlers = {
  reply_channel({ antigravityConversationId }) {
    return replyChannel(antigravityConversationId)
  },
  list_projects: listProjects,
  list_threads: listThreads,
  create_thread: createThread,
  wait_threads: waitThreads,
  read_thread: readThread,
  send_message_to_thread: sendMessageToThread,

  queue_message_to_thread({ threadId, prompt, images, resume = true }) {
    if (!isUuid(threadId)) {
      throw new Error('请提供目标 Codex 会话的 UUID。')
    }
    return queueMessage(threadId, prompt, resume, images)
  },

  wait_queued_reply({ threadId, clientUserMessageId, timeoutMs = 30000 }) {
    if (!isUuid(threadId) || !isUuid(clientUserMessageId)) {
      throw new Error('请提供有效的 threadId 和 clientUserMessageId。')
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 45000) {
      throw new Error('timeoutMs 必须是 0 到 45000 之间的整数。')
    }
    return waitForQueuedReply(threadId, clientUserMessageId, timeoutMs)
  },
}

function reply(id, answer) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...answer }) + '\n')
}

async function receive({ id, method, params }) {
  if (id === undefined) return
  if (method === 'initialize') {
    return reply(id, {
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        serverInfo: { name: 'codex_linux', version: '0.6.0' },
        capabilities: { tools: {} },
        instructions: '用 list_projects 和 list_threads 查找项目或会话。用 read_thread 读取历史，用 wait_threads 查看工具、回合和等待人工处理的状态。向已有会话排队发送并等待对应回复时，使用 queue_message_to_thread 和 wait_queued_reply。需要自动投递到 agy 时，先用 reply_channel 绑定来源会话，再用 create_thread 或 send_message_to_thread。',
      },
    })
  }
  if (method === 'ping') return reply(id, { result: {} })
  if (method === 'tools/list') return reply(id, { result: { tools } })
  if (method !== 'tools/call') {
    return reply(id, { error: { code: -32601, message: 'Method not found: ' + method } })
  }
  try {
    if (!Object.hasOwn(handlers, params?.name)) throw new Error('Unknown tool: ' + params?.name)
    const result = await handlers[params.name](params.arguments ?? {})
    reply(id, { result: { content: [{ type: 'text', text: JSON.stringify(result) }] } })
  } catch (error) {
    reply(id, { result: { isError: true, content: [{ type: 'text', text: error.message }] } })
  }
}

if (process.argv[2] === '--bind-agy') {
  try {
    await bindAgy(process.argv[3], process.argv[4])
    console.log('已绑定原 agy 会话。')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
} else {
  const input = createInterface({ input: process.stdin })
  input.on('close', closeThreadClients)
  input.on('line', (line) => {
    if (!line.trim()) return
    try {
      void receive(JSON.parse(line))
    } catch (error) {
      reply(null, { error: { code: -32700, message: error.message } })
    }
  })
}
