// The SDK client, its call of a tool, and the one notification that the host listens to. Every link is on the v2
// client in the legacy protocol era (issue #154, PR 6): a stdio, shared or Workspace link, an HTTP link and `login`.
import {
  Client,
  type CallToolRequestOptions,
  type CallToolRequestParams,
  isInputRequiredResult,
  type Tool,
  type InputRequiredResult,
} from '@modelcontextprotocol/client'
import type { DownstreamTool } from '../../core/catalog.ts'

/** The client of a link. */
export type HostClient = Client

/** The longest wait for the answer to `server/discover`: the limit that Claude Code states for a stdio server. */
export const PROBE_MS = 3_000

/**
 * A client of the legacy era, which offers its own version and never asks `server/discover`, or with `probe` a client that
 * asks it once (no retry) and speaks 2026-07-28 to a server that answers. The SDK default for the probe is the whole request
 * timeout, so the limit is always given.
 */
export const newClient = (info: { name: string; version: string }, probe = false, probeMs = PROBE_MS): HostClient =>
  new Client(info, {
    // The host declares no capability and gives no input: a result that asks for some ends the call, it is not answered.
    inputRequired: { autoFulfill: false },
    versionNegotiation: probe ? { mode: 'auto', probe: { timeoutMs: probeMs, maxRetries: 0 } } : { mode: 'legacy' },
  })

/** The protocol that a connected client speaks: `modern` is 2026-07-28, `legacy` is the 2025 protocol. */
export const protocolOfClient = (target: HostClient): 'modern' | 'legacy' =>
  target.getProtocolEra() === 'modern' ? 'modern' : 'legacy'

/** True when a result of `tools/call` asks the client for input. */
export const isInputRequired = (result: unknown): result is InputRequiredResult => isInputRequiredResult(result)

/** Opens the one `subscriptions/listen` stream of a modern link for `toolsListChanged`: `undefined` when it cannot. */
export const listenToolsChanged = async (target: HostClient, signal?: AbortSignal) => {
  if (target.getServerCapabilities()?.tools?.listChanged !== true) return undefined
  return target.listen({ toolsListChanged: true }, signal === undefined ? undefined : { signal })
}

type CallToolParams = CallToolRequestParams & {
  readonly requestState?: string
  readonly inputResponses?: Record<string, unknown>
}

type CallToolOptions = Pick<
  CallToolRequestOptions,
  'timeout' | 'signal' | 'onprogress' | 'resetTimeoutOnProgress' | 'maxTotalTimeout'
>

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The tool as the v2 client wants it for a call: the listed name, input schema and output schema. The client reads its
 * `x-mcp-header` declarations from this input schema to send the `Mcp-Param-*` headers of a 2026-07-28 HTTP call (a server
 * answers -32020 without them), and checks a result against the output schema. The input `type` is forced to `object`, as in
 * `toToolList`. The output schema goes only when its `type` is exactly `object`: one that allows an array or null (`type: ["array",
 * "null"]`, an `anyOf`) would refuse a valid result if it were forced to an object, so such a tool has no output check. 1.0.5 (SDK v1) refused
 * to list a tool whose output schema is not of type `object`, so dropping the check for such a schema loses nothing that 1.0.5 had.
 */
const toolOf = (tool: DownstreamTool): Tool => ({
  name: tool.name,
  inputSchema: isRecord(tool.inputSchema) ? { ...tool.inputSchema, type: 'object' } : { type: 'object' },
  ...(isRecord(tool.outputSchema) && tool.outputSchema.type === 'object' && { outputSchema: { ...tool.outputSchema } }),
})

/** The call of a test double that has the shape of the first SDK: the result schema sits between the two. */
type DoubleShape = {
  readonly callTool: (
    params: CallToolRequestParams,
    resultSchema: undefined,
    options?: CallToolOptions,
  ) => ReturnType<HostClient['callTool']>
}

/**
 * Calls a tool of the server. The v2 client reads the input schema (for the `Mcp-Param-*` headers) and the output schema of the
 * tool from its own cache, which a list page by page does not fill (see `listToolsPage`), so the host gives it the listed tool,
 * and a result that breaks its schema is refused as before. A target that is not a v2 client is a test double of the first SDK's shape.
 */
export const callClientTool = (
  target: HostClient | DoubleShape,
  params: CallToolParams,
  options?: CallToolOptions,
  tool?: DownstreamTool,
) =>
  target instanceof Client
    ? target.callTool(params, {
        ...options,
        // A result that asks for input comes back as it is, for the host to handle or refuse.
        allowInputRequired: true,
        ...(tool !== undefined && { toolDefinition: toolOf(tool) }),
      })
    : target.callTool(params, undefined, options)

/**
 * One page of the tool list. The v2 client walks every page itself when `listTools` has no cursor, up to its own cap and
 * with its own cache, so the host sends `tools/list` by hand and keeps its `MAX_PAGES` and its time limit.
 */
export const listToolsPage = (target: HostClient, cursor: string | undefined, options: { timeout: number }) =>
  target.request({ method: 'tools/list', params: cursor === undefined ? {} : { cursor } }, options)

/** Calls `handler` when the server says that its tool list changed. */
export const onToolListChanged = (target: HostClient, handler: () => void): void =>
  target.setNotificationHandler('notifications/tools/list_changed', handler)
