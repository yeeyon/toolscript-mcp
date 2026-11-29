// The serving of skills on a modern (2026-07-28) server instance (issue #92, S2): the `resources` capability and the
// `io.modelcontextprotocol/skills` extension, `skills/list`, `skills/get`, `resources/list` and `resources/read`. This is the
// only file that imports `@modelcontextprotocol/server/ext/skills` (its entries, digests and method names).
//
// The SDK's own `SkillsExtension.attach` wants an `McpServer`, and the host builds a `Server` (see `sdk/server.ts`), so the
// handlers are set here on the `Server` itself, with the same wire as the SDK's: the entry of a skill is the SDK's `skillEntry`,
// so its digest and size are of the bytes that `resources/read` gives.
//
// What is served is S1's list and nothing else: one file for each skill, `skill://toolscript/<name>/SKILL.md`, found by an
// exact lookup in a map made from the list of that request. A URI is never parsed into a path and never reaches a file.

import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  type Resource,
  type Server,
  type StandardSchemaV1,
} from '@modelcontextprotocol/server'
import {
  SKILLS_EXTENSION_ID,
  SKILLS_GET_METHOD,
  SKILLS_LIST_METHOD,
  skillEntry,
  type Skill as SkillEntry,
} from '@modelcontextprotocol/server/ext/skills'
import type { Skill } from '../../core/skills.ts'

/** Where the files of the skills sit under `skill://`: the organisational prefix of the SDK's URI form. */
const PREFIX = 'toolscript'
const MIME = 'text/markdown'
/** The longest URI that an error answer repeats. A longer one is cut, so a request cannot make a long answer. */
const SHOWN_URI = 200

export type SkillsServing = {
  /** Serves the skills on `server`, before it connects. One instance serves any number of servers. */
  readonly attach: (server: Server) => void
}

type Served = { readonly entry: SkillEntry; readonly skill: Skill }

// A schema for the params of a method of the extension that the SDK does not know as a spec method.
const paramsOf = <T>(check: (value: unknown) => T | undefined, expected: string): StandardSchemaV1<unknown, T> => ({
  '~standard': {
    version: 1,
    vendor: 'toolscript-mcp',
    validate: value => {
      const parsed = check(value)
      return parsed === undefined ? { issues: [{ message: expected }] } : { value: parsed }
    },
  },
})
const uriParams = paramsOf(
  value =>
    typeof value === 'object' && value !== null && 'uri' in value && typeof value.uri === 'string'
      ? { uri: value.uri }
      : undefined,
  'uri must be a string',
)
// `skills/list` has a cursor that this server never gives: one page.
const listParams = paramsOf(
  value => (typeof value === 'object' || value === undefined ? {} : undefined),
  'params must be an object',
)

/**
 * `load` gives the skills of this moment (S1's list): it runs at each request, so a hint that the person approved shows with
 * no restart. `log` gets one fixed line for a skill that is dropped, with its name only.
 */
export const createSkillsServing = ({
  load,
  log,
}: {
  readonly load: () => readonly Skill[]
  readonly log: (line: string) => void
}): SkillsServing => {
  const served = async (): Promise<Map<string, Served>> => {
    const found = new Map<string, Served>()
    for (const skill of load()) {
      try {
        const entry = await skillEntry(`${PREFIX}/${skill.name}`, { 'SKILL.md': skill.text })
        found.set(entry.uri, { entry, skill })
      } catch {
        log(`toolscript-mcp: skills: dropped ${JSON.stringify(skill.name)}: not a valid skill entry`)
      }
    }
    return found
  }
  const shown = (uri: string): string => (uri.length > SHOWN_URI ? `${uri.slice(0, SHOWN_URI)}…` : uri)
  // The cache hint of the SDK's default: no caching, private.
  const cache = { ttlMs: 0, cacheScope: 'private' } as const

  return {
    attach: server => {
      server.registerCapabilities({ resources: {}, extensions: { [SKILLS_EXTENSION_ID]: {} } })
      server.setRequestHandler(SKILLS_LIST_METHOD, { params: listParams }, async () => ({
        skills: [...(await served()).values()].map(s => s.entry),
        ...cache,
      }))
      server.setRequestHandler(SKILLS_GET_METHOD, { params: uriParams }, async ({ uri }) => {
        const found = (await served()).get(uri)
        if (found === undefined)
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No skill is served at ${shown(uri)}`)
        return { skill: found.entry, ...cache }
      })
      server.setRequestHandler('resources/list', async () => ({
        resources: [...(await served()).values()].map(
          ({ entry, skill }): Resource => ({
            uri: entry.uri,
            name: skill.name,
            description: skill.description,
            mimeType: MIME,
          }),
        ),
      }))
      server.setRequestHandler('resources/read', async request => {
        const { uri } = request.params
        const found = (await served()).get(uri)
        if (found === undefined) throw new ResourceNotFoundError(shown(uri))
        return { contents: [{ uri: found.entry.uri, mimeType: MIME, text: found.skill.text }] }
      })
    },
  }
}
