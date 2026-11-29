// The pure parts of bench/skills-probe.mjs: the cells, the reading of the log that bench/tee.mjs writes, what the screens
// showed, the redaction of secrets and the plan that `--dry-run` prints. No file, no process, no SDK: tests/skills-probe.test.ts
// runs it.

import { scrubHome } from './scrub.mjs'

/** The id of the Skills extension (the SEP-2640 name). */
export const SKILLS_ID = 'io.modelcontextprotocol/skills'

/** The guess for one Haiku turn in USD. It is not a bound: the cap of the command is a gate on this estimate and a time limit. */
export const TURN_ESTIMATE_USD = 0.05
export const TURN_TIMEOUT_MS = 240_000

const ASK_TICKET = 'mcp__atlassian__create_ticket'

/**
 * The cells. `protocol` is `TOOLSCRIPT_PROTOCOL` on the entry; Claude Code has `MCP_PROTOCOL_NEGOTIATION=auto` in every cell, so the
 * difference is the server. `turn` is one model turn (Haiku): the cells without one call no model. `policy` and `workspace` go into
 * the config of toolscript (a temp file); `workspace` is true for a root that is the cwd of the run.
 */
export const CELLS = {
  auto: {
    protocol: 'auto',
    turn: undefined,
    about: 'auto, no model call: which methods Claude Code sends and what the screens show',
  },
  legacy: { protocol: 'legacy', turn: undefined, about: 'legacy, no model call: the same, with the opening of 1.0.5' },
  'auto-haiku': {
    protocol: 'auto',
    turn: 'Which MCP skills does the toolscript MCP server offer? Load the one about Jira and tell me its first line after the frontmatter.',
    about: 'auto, one Haiku turn that asks for the Jira hint',
  },
  approval: {
    protocol: 'auto',
    turn: 'Use the run_code tool of the toolscript MCP server to call the create_ticket tool of atlassian with the title "probe", and report what it returned.',
    policy: [
      { match: ASK_TICKET, action: 'ask' },
      { match: 'mcp__*', action: 'allow' },
    ],
    about:
      'auto, one Haiku turn, an ask rule on create_ticket: the approval through input_required (written, not run by the builder)',
  },
  roots: {
    protocol: 'auto',
    turn: 'Use the run_code tool of the toolscript MCP server to list the entries of the workspace folder, and say how many there are.',
    workspace: true,
    about:
      'auto, one Haiku turn, a Workspace root: the roots request on the first call (written, not run by the builder)',
  },
}
export const CELL_NAMES = Object.keys(CELLS)

/** One JSON line of the log of tee.mjs as an object, or undefined when it is not one. */
export const parseLog = text =>
  text
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })

/**
 * What a run showed, from the lines of the log: the first method, the era, the methods in the order of their first message, the
 * client extensions as the union over ALL messages (Claude Code sends the Skills extension only in the capabilities of
 * `skills/list`, so the first message says `tasks` only), and which skills and resources methods were sent.
 */
export const summarize = lines => {
  const ins = lines.filter(l => l.dir === 'in' && typeof l.method === 'string')
  const outs = lines.filter(l => l.dir === 'out' && l.for !== undefined)
  const methods = [...new Set(ins.map(l => l.method))]
  const extensions = new Set()
  for (const l of ins) for (const key of Object.keys(l.clientCapabilities?.extensions ?? {})) extensions.add(key)
  const answer = method => outs.find(l => l.for === method)
  const discover = answer('server/discover')
  const first = ins[0]?.method
  const era =
    first === 'server/discover'
      ? discover?.error === undefined
        ? 'modern'
        : 'legacy after a refused server/discover'
      : first === 'initialize'
        ? 'legacy'
        : first === undefined
          ? 'no message'
          : 'other'
  const sent = method => ins.some(l => l.method === method)
  return {
    firstMethod: first ?? null,
    era,
    methods,
    clientExtensions: [...extensions].sort(),
    skillsList: sent('skills/list'),
    skillsGet: sent('skills/get'),
    resourcesList: sent('resources/list'),
    resourcesRead: ins.filter(l => l.method === 'resources/read').map(l => l.uri),
    subscriptionsListen: sent('subscriptions/listen'),
    toolsCall: ins.filter(l => l.method === 'tools/call').length,
    inputRequired: outs.filter(l => l.for === 'tools/call' && l.resultType === 'input_required').length,
    serverCapabilities: (discover ?? answer('initialize'))?.capabilities ?? null,
    skillsOffered: (answer('skills/list')?.skills ?? []).length,
  }
}

/** The lines of a screen that show the slash entries of `server` (`/toolscript:jira-hints`, `/toolscript`), trimmed. */
export const slashLines = (screen, server) =>
  screen
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.includes(`/${server}`))

/** The lines of a screen of `/mcp` that name the protocol of the server. */
export const protocolRows = screen =>
  screen
    .split('\n')
    .map(l => l.trim())
    .filter(l => /\bprotocol\b/i.test(l))

/** `text` with each secret replaced by `<redacted>`, and the home folder of the operator written as `~`. */
export const redact = (text, secrets = []) => {
  let out = scrubHome(String(text))
  for (const secret of secrets.filter(s => typeof s === 'string' && s.length >= 8))
    out = out.split(secret).join('<redacted>')
  return out
}

/** The text of `--dry-run`: what would run, the files that it would write and the spend, and nothing else. */
export const planText = ({ cell, head, out, claudeConfig, maxSpend, apiKey }) => {
  const c = CELLS[cell]
  const turns = c.turn === undefined ? 0 : 1
  const estimate = turns * TURN_ESTIMATE_USD
  return [
    `cell ${cell}: ${c.about}`,
    `build: ${head} (dist/host/main.js), TOOLSCRIPT_PROTOCOL=${c.protocol}, Claude Code with MCP_PROTOCOL_NEGOTIATION=auto`,
    `run folder: ${out}/run-${cell}-<time> (temp HOME, config, cwd, server.log, the screens)`,
    `Claude Code config: ${claudeConfig === undefined ? 'a new temp folder (no login: a cell needs --claude-config <folder with a login> or --api-key-file)' : claudeConfig}`,
    `credential: ${apiKey ? 'an API key from a file, only in the environment of the child, redacted from every output' : 'the login of the Claude Code config'}`,
    `model turns: ${turns}${turns === 0 ? ' (no model call, no spend)' : ` (Haiku, one prompt, at most ${TURN_TIMEOUT_MS / 1000} s)`}`,
    `spend: estimate $${estimate.toFixed(2)} (a guess, not a bound), cap $${maxSpend.toFixed(2)}${estimate > maxSpend ? ': over the cap, the run would be refused' : ''}`,
  ].join('\n')
}
