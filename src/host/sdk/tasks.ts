// SDK 2.4.0 lifts inputResponses into ctx.mcpReq for extension methods as well as core MRTR.
import type { Result, ServerContext, StandardSchemaV1 } from '@modelcontextprotocol/server'
import { ProtocolError, ProtocolErrorCode, requestCapabilities, type HostServer } from './server.ts'

const taskParams: StandardSchemaV1<unknown, { taskId: string }> = {
  '~standard': {
    version: 1,
    vendor: 'toolscript-mcp',
    validate: value => {
      const params = value as { taskId?: unknown } | undefined
      return typeof params?.taskId === 'string'
        ? { value: { taskId: params.taskId } }
        : { issues: [{ message: 'Expected a taskId' }] }
    },
  },
}

/** Attaches the polling subset of the Tasks extension to a modern instance. */
export const onTasks = (
  target: HostServer,
  extension: string,
  supports: (capabilities: unknown) => boolean,
  tasks: {
    get: (id: string) => Result
    update: (id: string, responses: Record<string, unknown>) => void
    cancel: (id: string) => void
  },
): void => {
  const extensions = { [extension]: {} }
  target.registerCapabilities({ extensions })
  const requireTasks = (ctx: ServerContext): void => {
    if (!supports(requestCapabilities(ctx)))
      throw new ProtocolError(-32021, 'Missing required client capability', {
        requiredCapabilities: { extensions },
      })
  }
  target.setRequestHandler('tasks/get', { params: taskParams }, ({ taskId }, ctx) => {
    requireTasks(ctx)
    return tasks.get(taskId)
  })
  target.setRequestHandler('tasks/update', { params: taskParams }, ({ taskId }, ctx) => {
    requireTasks(ctx)
    const { inputResponses, droppedInputResponseKeys } = ctx.mcpReq
    if (inputResponses === undefined)
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Expected inputResponses')
    tasks.update(taskId, {
      ...inputResponses,
      ...Object.fromEntries((droppedInputResponseKeys ?? []).map(key => [key, undefined])),
    })
    return {}
  })
  target.setRequestHandler('tasks/cancel', { params: taskParams }, ({ taskId }, ctx) => {
    requireTasks(ctx)
    tasks.cancel(taskId)
    return {}
  })
}
