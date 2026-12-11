// Opt-in 2026-07-28 MCP Tasks for form elicitation during a live run_code call (issue #91).
// The sandbox, policy checks and downstream link stay in place. Task IDs and input keys are process-local.
import { randomUUID } from 'node:crypto'
import { ProtocolError, ProtocolErrorCode, type CallToolResult, type CreateTaskResult } from './sdk/server.ts'

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'
const TTL_MS = 10 * 60_000
const FIRST_POLL_MS = 20
const REPEAT_POLL_MS = 250
// A task that follows a background command is not woken for input: its client may poll slowly.
const FOLLOW_POLL_MS = 1000
const MAX_TASKS = 32

export type FormRequest = {
  readonly method: 'elicitation/create'
  readonly params: {
    readonly mode?: 'form'
    readonly message: string
    readonly requestedSchema: {
      readonly type: 'object'
      readonly properties: Readonly<Record<string, unknown>>
      readonly required?: readonly string[]
    }
  }
}

export type FormResponse = {
  readonly action: 'accept' | 'decline' | 'cancel'
  readonly content?: Record<string, string | boolean | number | string[]>
}

export type AskForm = (request: FormRequest, signal: AbortSignal) => Promise<FormResponse | undefined>

// Relay one form per downstream round. The SDK decodes the embedded request before this scope check.
export const formOf = (value: unknown, server: string): FormRequest | undefined => {
  if (!isRecord(value) || value.method !== 'elicitation/create' || !isRecord(value.params)) return undefined
  const { mode, message, requestedSchema } = value.params
  if (
    (mode !== undefined && mode !== 'form') ||
    typeof message !== 'string' ||
    message.length > 4000 ||
    !isRecord(requestedSchema) ||
    requestedSchema.type !== 'object' ||
    !isRecord(requestedSchema.properties) ||
    Object.keys(requestedSchema.properties).length > 16 ||
    (requestedSchema.required !== undefined &&
      !(Array.isArray(requestedSchema.required) && requestedSchema.required.every(k => typeof k === 'string')))
  )
    return undefined
  return {
    method: 'elicitation/create',
    params: {
      mode: 'form',
      message: `Request from ${server} (do not enter secrets): ${message}`,
      requestedSchema: requestedSchema as FormRequest['params']['requestedSchema'],
    },
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export const supportsTasks = (capabilities: unknown): boolean =>
  isRecord(capabilities) && isRecord(capabilities.extensions) && isRecord(capabilities.extensions[TASKS_EXTENSION])

type Pending = {
  readonly request: FormRequest
  readonly answer: (response?: FormResponse) => void
}

type Task = {
  readonly id: string
  readonly created: number
  updated: number
  reads: number
  following: boolean
  readonly expiry: ReturnType<typeof setTimeout>
  status: 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled'
  readonly stop: AbortController
  readonly pending: Map<string, Pending>
  result?: CallToolResult
  error?: { readonly code: number; readonly message: string }
}

// The downstream validates against its full schema. Do not forward fields that the person was not asked for, or non-form values.
const parseAnswer = (raw: unknown, request: FormRequest): FormResponse | undefined => {
  if (!isRecord(raw)) return undefined
  const { action, content } = raw
  if (action === 'decline' || action === 'cancel') return { action }
  if (action !== 'accept') return undefined
  const { properties, required = [] } = request.params.requestedSchema
  if (content === undefined && required.length === 0) return { action, content: {} }
  if (!isRecord(content) || required.some(key => !Object.hasOwn(content, key))) return undefined
  const pairs: [string, NonNullable<FormResponse['content']>[string]][] = []
  for (const [name, value] of Object.entries(content)) {
    if (!Object.hasOwn(properties, name)) return undefined
    if (
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      (typeof value !== 'number' || !Number.isFinite(value)) &&
      !(Array.isArray(value) && value.every(v => typeof v === 'string'))
    )
      return undefined
    pairs.push([name, value])
  }
  return { action, content: Object.fromEntries(pairs) }
}

const basic = (task: Task) => ({
  taskId: task.id,
  status: task.status,
  createdAt: new Date(task.created).toISOString(),
  lastUpdatedAt: new Date(task.updated).toISOString(),
  ttlMs: TTL_MS,
  pollIntervalMs:
    task.following && task.status === 'working' ? FOLLOW_POLL_MS : task.reads > 1 ? REPEAT_POLL_MS : FIRST_POLL_MS,
})

const state = (task: Task, status: Task['status']): void => {
  task.status = status
  task.updated = Date.now()
  task.reads = 0
}

export const createTasks = () => {
  const tasks = new Map<string, Task>()
  // The reason is the abort reason of the task's signal: a run that follows a command logs a cancel and an expiry apart.
  const cancel = (task: Task, reason: 'cancelled' | 'expired' = 'cancelled'): void => {
    if (task.status !== 'working' && task.status !== 'input_required') return
    state(task, 'cancelled')
    task.stop.abort(reason)
    for (const input of task.pending.values()) input.answer()
  }
  const prune = (): void => {
    for (const [id, task] of tasks)
      if (task.created + TTL_MS <= Date.now()) {
        cancel(task, 'expired')
        clearTimeout(task.expiry)
        tasks.delete(id)
      }
  }
  const get = (id: string): Task => {
    prune()
    const task = tasks.get(id)
    if (task === undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Task not found or expired')
    return task
  }
  return {
    // Keep the ordinary result until the run needs input or receives a background receipt.
    run: async (
      run: (ask: AskForm, signal: AbortSignal, background: () => boolean) => Promise<CallToolResult>,
    ): Promise<CallToolResult | CreateTaskResult> => {
      const stop = new AbortController()
      let task: Task | undefined
      let promote!: (handle: CreateTaskResult) => void
      const handle = new Promise<CreateTaskResult>(resolve => (promote = resolve))
      const ensureTask = (status: 'working' | 'input_required') => {
        if (task !== undefined) return task
        prune()
        if (stop.signal.aborted || tasks.size >= MAX_TASKS) return undefined
        const now = Date.now()
        const id = randomUUID()
        const expiry = setTimeout(() => {
          const expired = tasks.get(id)
          if (expired !== undefined) cancel(expired, 'expired')
          tasks.delete(id)
        }, TTL_MS).unref()
        task = { id, expiry, created: now, updated: now, reads: 0, following: false, status, stop, pending: new Map() }
        tasks.set(id, task)
        promote({ resultType: 'task', ...basic(task) })
        return task
      }
      const ask: AskForm = (request, signal) => {
        if (signal.aborted || stop.signal.aborted) return Promise.resolve(undefined)
        const current = ensureTask('input_required')
        if (current === undefined) return Promise.resolve(undefined)
        const key = randomUUID()
        state(current, 'input_required')
        return new Promise(resolve => {
          const abort = () => answer()
          const answer = (response?: FormResponse): void => {
            signal.removeEventListener('abort', abort)
            current.pending.delete(key)
            if (current.status === 'input_required' && current.pending.size === 0) state(current, 'working')
            resolve(response)
          }
          current.pending.set(key, { request, answer })
          signal.addEventListener('abort', abort, { once: true })
        })
      }
      const done = run(ask, stop.signal, () => {
        const current = ensureTask('working')
        if (current === undefined) return false
        current.following = true
        return true
      }).then(
        result => {
          if (task !== undefined && task.status !== 'cancelled') {
            task.result = { resultType: 'complete', ...result }
            state(task, 'completed')
          }
          return result
        },
        (err: unknown) => {
          if (task === undefined) throw err
          if (task.status !== 'cancelled') {
            task.error = { code: ProtocolErrorCode.InternalError, message: 'The task could not finish' }
            state(task, 'failed')
          }
          return { content: [] }
        },
      )
      return Promise.race([handle, done])
    },
    get: (id: string) => {
      const task = get(id)
      task.reads++
      return {
        ...basic(task),
        ...(task.status === 'input_required' && {
          inputRequests: Object.fromEntries([...task.pending].map(([key, input]) => [key, input.request])),
        }),
        ...(task.result !== undefined && { result: task.result }),
        ...(task.error !== undefined && { error: task.error }),
      }
    },
    update: (id: string, responses: Readonly<Record<string, unknown>>): void => {
      const task = get(id)
      const accepted: [Pending, FormResponse][] = []
      for (const [key, raw] of Object.entries(responses)) {
        const pending = task.pending.get(key)
        if (pending === undefined) continue
        const response = parseAnswer(raw, pending.request)
        if (response === undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid form response')
        accepted.push([pending, response])
      }
      // Consume each answer synchronously before a continuation can run or another update can claim it.
      for (const [pending, response] of accepted) pending.answer(response)
    },
    cancel: (id: string): void => cancel(get(id)),
    stop: (): void => {
      for (const task of tasks.values()) {
        clearTimeout(task.expiry)
        cancel(task)
      }
      tasks.clear()
    },
  }
}
