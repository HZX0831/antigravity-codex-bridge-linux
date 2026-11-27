import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { deliverReply } from './agy_reply.mjs'
import { connectAppServer, finalReply, findInPages, isUuid, localImageInputs, withAppServer } from './codex_queue.mjs'

const watches = new Map()
const latestDeliveries = new Map()
const liveTools = new Map()
const hostId = 'local'

function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('请提供工作目录的绝对路径。')
  return resolve(path)
}

function contains(root, path) {
  const child = relative(root, path)
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

async function readProjects(request) {
  const projects = []
  let cursor
  do {
    const page = await request('project/list', { cursor })
    projects.push(...page.data)
    cursor = page.nextCursor
  } while (cursor)
  return projects
}

function matchProject(projects, path) {
  let match
  for (const project of projects) {
    for (const root of project.roots) {
      const candidate = directory(root.path)
      if (contains(candidate, path) && (!match || candidate.length > match.path.length)) {
        match = { project, path: candidate }
      }
    }
  }
  return match
}

function projectView(project, path = project.roots[0]?.path) {
  return { ...project, projectId: project.id, label: project.name, path, projectKind: 'local', hostId }
}

function threadView({ turns, path, ...thread }) {
  return { ...thread, title: thread.name, hostId }
}

export function listProjects({ cwd }) {
  const workDirectory = cwd === undefined ? undefined : directory(cwd)
  return withAppServer(async (request) => {
    const projects = await readProjects(request)
    const match = workDirectory && matchProject(projects, workDirectory)
    return {
      hostId,
      projects: projects.map((project) => projectView(project)),
      workspace: match ? projectView(match.project, match.path) : undefined,
    }
  })
}

export function listThreads({ projectId, cwd, search, limit = 20, cursor, archived = false }) {
  const workDirectory = cwd === undefined ? undefined : directory(cwd)
  return withAppServer(async (request) => {
    const page = await request('thread/list', {
      projectId, searchTerm: search, limit, cursor, archived,
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
      sortKey: 'recency_at',
    })
    const threads = page.data
      .filter((thread) => !workDirectory || contains(workDirectory, thread.cwd))
      .map((thread) => ({ ...threadView(thread), replyDelivery: latestDeliveries.get(thread.id) }))
    return { threads, nextCursor: page.nextCursor }
  })
}

async function readTarget(request, threadId, limit, cursor) {
  if (!isUuid(threadId)) throw new Error('请提供有效的 Codex threadId。')
  const [{ thread }, { data, nextCursor }] = await Promise.all([
    request('thread/read', { threadId, includeTurns: false }),
    request('thread/turns/list', { threadId, limit, cursor, sortDirection: 'desc', itemsView: 'full' }),
  ])
  return { thread, turns: data, nextCursor }
}

export function readThread({ threadId, cursor, turnLimit = 5 }) {
  return withAppServer(async (request) => {
    const { thread, turns, nextCursor } = await readTarget(request, threadId, turnLimit, cursor)
    const messages = turns.slice().reverse()
      .flatMap((turn) => turn.items.filter((item) => item.type === 'agentMessage').map((item) => item.text))
    return {
      thread: threadView(thread), turns, nextCursor, messages, latestMessage: messages.at(-1),
      replyDelivery: latestDeliveries.get(threadId),
    }
  })
}

function trackTool(method, params) {
  const { item, threadId, turnId } = params ?? {}
  if (!['item/started', 'item/completed'].includes(method) || typeof item?.status !== 'string') return
  const timestamp = params.completedAtMs ?? params.startedAtMs ?? Date.now()
  if (liveTools.get(threadId)?.timestamp > timestamp) return
  liveTools.delete(threadId)
  liveTools.set(threadId, { turnId, timestamp, marker: { id: item.id, type: item.type, status: item.status } })
  if (liveTools.size > 256) liveTools.delete(liveTools.keys().next().value)
}

async function progress(request, { threadId, afterCursor }, subscriptions) {
  const { thread, turns } = await readTarget(request, threadId, 1)
  const [turn] = turns
  const { items = [], ...latestTurn } = turn ?? {}
  const assistant = items.findLast((item) => item.type === 'agentMessage')
  const tool = items.findLast((item) => typeof item.status === 'string')
  const active = thread.status.type === 'active' || turn?.status === 'inProgress'
  const watch = turn && watches.get(turn.id)
  if (active && (!watch || watch.closed) && !subscriptions.has(threadId)) {
    subscriptions.add(threadId)
    try {
      await request('thread/resume', { threadId, excludeTurns: true })
    } catch {
      // Another client may have closed the thread between reading and subscribing.
    }
  }
  const live = liveTools.get(threadId)
  const latestToolMarker = active && live && (!turn || live.turnId === turn.id)
    ? live.marker : tool && { id: tool.id, type: tool.type, status: tool.status }
  const replyDelivery = latestDeliveries.get(threadId)
  const cursor = createHash('sha256').update(JSON.stringify([
    thread.id, thread.status, turn?.id, turn?.status, assistant?.id, latestToolMarker, replyDelivery?.status,
  ])).digest('base64url')
  return {
    thread: threadView(thread), latestTurn: turn && latestTurn, cursor, changed: cursor !== afterCursor,
    latestAssistantMessage: cursor === afterCursor ? undefined : assistant?.text,
    latestToolMarker, replyDelivery, error: turn?.error?.message,
  }
}

export function waitThreads({ targets, timeoutMs = 30000 }) {
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > 8) {
    throw new Error('每次可查询 1 到 8 个 Codex 会话。')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 45000) {
    throw new Error('timeoutMs 必须是 0 到 45000 之间的整数。')
  }
  const subscriptions = new Set()
  return withAppServer(async (request) => {
    const deadline = Date.now() + timeoutMs
    while (true) {
      const results = await Promise.allSettled(targets.map((target) =>
        progress(request, target, subscriptions)))
      const polls = []
      const errors = []
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') polls.push(result.value)
        else errors.push({ threadId: targets[index].threadId, error: result.reason.message })
      })
      const attention = polls.find(({ thread }) => thread.status.activeFlags?.length)
      const isActive = ({ thread, latestTurn }) => thread.status.type === 'active' || latestTurn?.status === 'inProgress'
      const settled = polls.find((poll) => poll.changed && !isActive(poll))
      const wake = attention ?? settled
      if (wake) {
        const reason = attention ? 'needsAttention' : wake.latestTurn ? 'turnCompleted' : 'inactiveStatus'
        return {
          timedOut: false,
          wake: { reason, threadId: wake.thread.id, hostId, turnId: wake.latestTurn?.id },
          polls, errors,
        }
      }
      if (!polls.some(isActive)) return { timedOut: false, polls, errors }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { timedOut: timeoutMs > 0, polls, errors }
      await delay(Math.min(remaining, 1000))
    }
  }, trackTool)
}

async function turnInput({ prompt, images = [], antigravityConversationId }) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('请提供要发给 Codex 的任务正文。')
  if (!isUuid(antigravityConversationId)) throw new Error('请提供来源 agy 会话的 UUID。')
  const attachments = await localImageInputs(images)
  return [
    { type: 'text', text: prompt + '\n\nSource Antigravity conversationId = ' + antigravityConversationId, textElements: [] },
    ...attachments,
  ]
}

async function resolveTarget(request, target) {
  if (target?.type === 'project') {
    if (!isUuid(target.projectId)) throw new Error('按项目派单时请提供有效的 projectId。')
    const { project } = await request('project/read', { projectId: target.projectId })
    const cwd = directory(target.cwd ?? project.roots[0]?.path)
    if (!matchProject([project], cwd)) throw new Error('指定工作目录不在该项目的任何根目录下。')
    return { cwd, project }
  }
  if (target?.type !== 'directory') throw new Error('target.type 必须是 directory 或 project。')
  const cwd = directory(target.cwd ?? process.cwd())
  const project = matchProject(await readProjects(request), cwd)?.project
  return { cwd, project }
}

async function finishDelivery(watch, conversationId, delivery) {
  if (watch.error) Object.assign(delivery, { status: 'failed', error: watch.error })
  else if (watch.reply) await deliverReply(conversationId, watch.threadId, watch.reply, delivery)
  else delivery.status = 'skipped'
}

async function observeTurn(watch) {
  const { client, threadId, turnId, targets } = watch
  try {
    while (!watch.closed) {
      const turn = await findInPages(client.request, 'thread/turns/list',
        { threadId, limit: 5, itemsView: 'full' }, (item) => item.id === turnId, Date.now() + 5000)
      if (turn && turn.status !== 'inProgress') {
        watch.reply = turn.status === 'completed' ? finalReply(turn.items) : undefined
        watch.settled = true
        await Promise.all([...targets].map(([conversationId, delivery]) =>
          finishDelivery(watch, conversationId, delivery)))
        return
      }
      await delay(1000, undefined, { ref: false })
    }
  } catch (error) {
    watch.settled = true
    watch.error = error.message
    for (const delivery of targets.values()) {
      if (delivery.status === 'pending') Object.assign(delivery, { status: 'failed', error: error.message })
    }
  } finally {
    watch.closed = true
    if (liveTools.get(threadId)?.turnId === turnId) liveTools.delete(threadId)
    setTimeout(() => watches.delete(turnId), 30000).unref()
    await client.close()
  }
}

async function dispatch(args, start) {
  const input = await turnInput(args)
  const client = await connectAppServer(trackTool)
  try {
    const output = await start(client.request, input)
    const { threadId, turnId } = output
    if (!turnId) throw new Error('Codex 未返回回合 ID。')
    let watch = watches.get(turnId)
    const conversationId = args.antigravityConversationId
    const previous = watch?.targets.get(conversationId)
    const delivery = previous ?? { status: 'pending' }
    const existing = Boolean(watch)
    if (!watch) {
      watch = { client, threadId, turnId, targets: new Map() }
      watches.set(turnId, watch)
    }
    watch.targets.set(conversationId, delivery)
    latestDeliveries.set(threadId, delivery)
    if (existing) {
      if (watch.settled && !previous) void finishDelivery(watch, conversationId, delivery)
      await client.close()
    } else {
      void observeTurn(watch)
    }
    return { ...output, antigravityConversationId: conversationId, status: 'active', replyDelivery: delivery }
  } catch (error) {
    await client.close()
    throw error
  }
}

export function createThread(args) {
  return dispatch(args, async (request, input) => {
    const { cwd, project } = await resolveTarget(request, args.target)
    const { thread, model } = await request('thread/start', { cwd, model: args.model, projectId: project?.id })
    const threadId = thread.id
    if (args.title?.trim()) await request('thread/name/set', { threadId, name: args.title.trim() })
    const { turn } = await request('turn/start', {
      threadId, input, effort: args.thinking?.trim().toLowerCase(),
    })
    return { threadId, turnId: turn.id, cwd, workDirectory: cwd, projectId: project?.id, model }
  })
}

export function sendMessageToThread(args) {
  const { threadId, model, thinking } = args
  if (!isUuid(threadId)) throw new Error('请提供有效的 Codex threadId。')
  return dispatch(args, async (request, input) => {
    let { thread } = await request('thread/read', { threadId, includeTurns: false })
    if (thread.status.type === 'notLoaded') {
      const resumed = await request('thread/resume', { threadId, excludeTurns: true })
      thread = resumed.thread
    }
    if (thread.status.type === 'active') {
      if (model || thinking) throw new Error('运行中追发可以追加输入。请在新回合设置模型或推理强度。')
      const { data } = await request('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded' })
      const active = data.find((turn) => turn.status === 'inProgress')
      if (!active) throw new Error('Codex 正在切换回合，请重新查询状态后追发。')
      const { turnId } = await request('turn/steer', { threadId, expectedTurnId: active.id, input })
      return { threadId, turnId, dispatch: 'steered' }
    }
    const { turn } = await request('turn/start', { threadId, input, model, effort: thinking?.trim().toLowerCase() })
    return { threadId, turnId: turn.id, dispatch: 'started' }
  })
}

export function closeThreadClients() {
  for (const watch of watches.values()) {
    if (watch.closed) continue
    watch.closed = true
    void watch.client.close()
  }
}
