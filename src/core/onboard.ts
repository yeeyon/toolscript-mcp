// The pure parts of `toolscript-mcp onboard` (issue #216): the checkpoint file and its shape check, the marker line that
// stamps a run, the decision of `onboard verify` from the run log, and the plan of the next step from what the host found.
// It reads no file and starts nothing. The host (src/host/onboard.ts) reads the checkpoint, the clients and the run log.
// Every line printed here holds fixed words, server keys, a scope, the path of the config and counts: never an env or header
// value, an argument, a URL path, a token, a tool result or text of a server or of a client file.

import { serverKey, type ServerKey } from './config.ts'
import type { CommandStart } from './commands.ts'
import { isAttemptId, isFuture, type LogEntry, type ReadRun } from './runlog.ts'
import { splitToolName } from './protocol.ts'

export const ONBOARD_USAGE =
  'usage: toolscript-mcp onboard [verify | reset] [--server <key>] [--config <path>] [--help]\n' +
  '       toolscript-mcp onboard tasks [--apply --take <name,name> --plan <hash>] [--config <path>] [--help]'

/** The largest checkpoint that is read. */
export const CHECKPOINT_MAX = 4096

/**
 * The states on disk. `configured` is the issue's "awaiting restart" and "awaiting verification" as one: no file can know that
 * a restart happened, so no state claims it. Only a stamped run (`onboard verify`) makes `ready`.
 */
export const STATES = ['discovered', 'configured', 'ready'] as const
export type OnboardState = (typeof STATES)[number]

const SCOPES = ['local', 'project', 'user'] as const
export type OnboardScope = (typeof SCOPES)[number]

export type Checkpoint = {
  readonly version: 1
  /** A UUID made by the first `onboard`. The marker line and the run log line carry it. */
  readonly attempt: string
  readonly state: OnboardState
  readonly client: 'claude-code'
  readonly server?: string
  readonly scope?: OnboardScope
  readonly config: string
  /** Optional only for old checkpoints and for discovery. No arguments or config values are stored here. */
  readonly configHash?: string
  readonly registrationHash?: string
  readonly started: string
  readonly updated: string
  /** For `ready`: the id and the time of the run that proved it. */
  readonly run?: string
  readonly readyAt?: string
}

const KEYS = new Set([
  'version',
  'attempt',
  'state',
  'client',
  'server',
  'scope',
  'config',
  'configHash',
  'registrationHash',
  'started',
  'updated',
  'run',
  'readyAt',
])
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isTime = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v))

/**
 * The checkpoint in `text`, or undefined when it is not one. The file is read as written by anyone: a larger file, an unknown
 * key, a wrong type or a state that lacks its fields is no checkpoint.
 */
export const parseCheckpoint = (text: string): Checkpoint | undefined => {
  // The host refuses a file over CHECKPOINT_MAX bytes before it reads it; this is the same cap in characters.
  if (text.length > CHECKPOINT_MAX) return undefined
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isObject(v) || Object.keys(v).some(k => !KEYS.has(k))) return undefined
  const { version, attempt, state, client, server, scope, config, started, updated, run, readyAt } = v
  if (version !== 1 || !isAttemptId(attempt) || client !== 'claude-code') return undefined
  if (
    !STATES.includes(state as OnboardState) ||
    typeof config !== 'string' ||
    config.length === 0 ||
    config.length > 1024
  )
    return undefined
  if (!isTime(started) || !isTime(updated)) return undefined
  if (server !== undefined && (typeof server !== 'string' || serverKey(server) === undefined)) return undefined
  if (scope !== undefined && !SCOPES.includes(scope as OnboardScope)) return undefined
  if (v.configHash !== undefined || v.registrationHash !== undefined) {
    if (state === 'discovered') return undefined
    for (const hash of [v.configHash, v.registrationHash])
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash)) return undefined
  }
  const ready = state === 'ready'
  if (ready !== (run !== undefined) || ready !== (readyAt !== undefined)) return undefined
  if (run !== undefined && (typeof run !== 'string' || !/^[\w-]{1,64}$/u.test(run))) return undefined
  if (readyAt !== undefined && !isTime(readyAt)) return undefined
  if ((state === 'configured' || ready) && (server === undefined || scope === undefined)) return undefined
  return v as unknown as Checkpoint
}

export const checkpointText = (cp: Checkpoint): string => `${JSON.stringify(cp, null, 2)}\n`

const rank = (s: OnboardState): number => STATES.indexOf(s)

/**
 * The checkpoint after a change of state. A state is never lowered, and the same state changes nothing, so a second
 * `onboard` leaves the file byte-equal. A higher state takes the new fields and a new `updated`.
 */
export const advance = (
  cp: Checkpoint,
  to: OnboardState,
  fields: Partial<Pick<Checkpoint, 'server' | 'scope' | 'run' | 'readyAt' | 'configHash' | 'registrationHash'>>,
  now: Date,
): Checkpoint => (rank(to) <= rank(cp.state) ? cp : { ...cp, ...fields, state: to, updated: now.toISOString() })

export const newCheckpoint = (attempt: string, config: string, now: Date): Checkpoint => ({
  version: 1,
  attempt,
  state: 'discovered',
  client: 'claude-code',
  config,
  started: now.toISOString(),
  updated: now.toISOString(),
})

/** The first line of the program that proves an attempt. */
export const markerLine = (attempt: string): string => `// toolscript-onboard ${attempt}`

/** True when a line of `code` is exactly the marker line of `attempt` (spaces and a carriage return around it aside). */
export const hasMarker = (code: string, attempt: string): boolean => {
  const want = markerLine(attempt)
  return code.split('\n').some(line => line.trim() === want)
}

/** Why a run does not prove the attempt. `none`: no run holds the stamp of the attempt. */
export type Miss =
  | { readonly kind: 'none' }
  | { readonly kind: 'future' }
  | { readonly kind: 'unfinished'; readonly ending: string }
  | { readonly kind: 'no-call' }
  | { readonly kind: 'failed'; readonly error?: string }
  | { readonly kind: 'omitted' }
  | { readonly kind: 'tail' }

export type Verdict =
  | { readonly ok: true; readonly run: string; readonly time: string }
  | { readonly ok: false; readonly miss: Miss }

const serverOf = (tool: string | undefined): string | undefined =>
  tool === undefined ? undefined : splitToolName(tool)?.server

/** The first reason that `run` (at `at` in `entries`) does not prove the attempt of `cp`, or undefined when it does. */
const missOf = (
  run: ReadRun,
  at: number,
  entries: readonly LogEntry[],
  cp: Checkpoint,
  now: Date,
): Miss | undefined => {
  if (isFuture(run, now)) return { kind: 'future' }
  if (run.ending !== 'done') return { kind: 'unfinished', ending: run.ending }
  // An unreadable call without a server can be a call of the server: it counts as one that did not work.
  const calls = run.calls.filter(c => serverOf(c.tool) === cp.server || ('unreadable' in c && c.tool === undefined))
  if (!calls.some(c => serverOf(c.tool) === cp.server)) return { kind: 'no-call' }
  const bad = calls.find(c => !c.ok)
  if (bad !== undefined)
    return { kind: 'failed', ...('error' in bad && bad.error !== undefined ? { error: bad.error } : {}) }
  if (run.omitted !== undefined && run.omitted > 0) return { kind: 'omitted' }
  // A line after it that cannot be read, or is dated in the future, can be a newer run of the same attempt.
  if (entries.slice(at + 1).some(e => e === 'unreadable' || isFuture(e, now))) return { kind: 'tail' }
  return undefined
}

/**
 * Whether the run log proves the attempt of `cp`: a run whose stamp equals the attempt, that ended `done`, called a tool of
 * its server, every call of that server worked, and no unreadable or future line follows it. The stamp is the only link: a
 * run without it (an older run, an unrelated run of the same server in the same minute) counts for nothing, and `--since`
 * plays no part. The newest run that proves it decides; when none does, the miss of the newest stamped run is the answer.
 */
export const verifyRuns = (entries: readonly LogEntry[], cp: Checkpoint, now: Date): Verdict => {
  const stamped = entries.flatMap((e, at) => (e !== 'unreadable' && e.attempt === cp.attempt ? [{ run: e, at }] : []))
  if (stamped.length === 0) return { ok: false, miss: { kind: 'none' } }
  let first: Miss | undefined
  for (const { run, at } of stamped.reverse()) {
    const miss = missOf(run, at, entries, cp, now)
    if (miss === undefined) return { ok: true, run: run.id, time: run.time }
    first ??= miss
  }
  return { ok: false, miss: first! }
}

/** The fixed lines for a miss, each with the step of the person. `runs`: the ready command that shows the reason of a failed call. */
export const missLines = (miss: Miss, cp: Checkpoint, runs: string | undefined): string[] => {
  const server = cp.server ?? 'the server'
  switch (miss.kind) {
    case 'none':
      return [
        'not ready: no run of this attempt is in the run log.',
        'Restart Claude Code, then give it a task whose run_code program starts with this line:',
        '  ' + markerLine(cp.attempt),
      ]
    case 'future':
      return [
        'not ready: the run of this attempt is dated in the future, so the clock of this machine and the run log disagree. Run onboard verify again after a new run.',
      ]
    case 'unfinished':
      return [
        'not ready: the newest run of this attempt did not finish (ending: ' + miss.ending + '). Give the task again.',
      ]
    case 'no-call':
      return [
        'not ready: the run of this attempt made no call to "' +
          server +
          '". Give a task that calls a tool of "' +
          server +
          '".',
      ]
    case 'failed':
      return [
        'not ready: a call of "' +
          server +
          '" in the run of this attempt did not work' +
          (miss.error === undefined ? '' : ' (' + miss.error + ')') +
          '.',
        ...(runs === undefined ? [] : ['To see why:', '    ' + runs]),
      ]
    case 'omitted':
      return [
        'not ready: the run log of this attempt does not list every call of the run. Give a task with fewer calls.',
      ]
    case 'tail':
      return [
        'not ready: the run log has a line after the run of this attempt that cannot be read or is dated in the future. Run onboard verify again after a new run.',
      ]
  }
}

/** What the host found without starting a server or a child. `entries`: the scopes of the `toolscript` entries of Claude Code. */
export type Found = {
  /** `missing`: no file. `invalid`: it does not parse or has errors. */
  readonly config: 'missing' | 'invalid' | 'ok'
  readonly servers: readonly string[]
  readonly entries: readonly OnboardScope[]
  /** The servers that a plain `init` imports (user scope of Claude Code and the other clients) and that the config lacks. */
  readonly importable: number
  /** The servers only of a local or project scope of Claude Code that the config lacks: `init` imports them only through `--list` and `--add`. */
  readonly scoped: number
  /** One line for each case that stops onboarding: a client file that does not parse, an entry in the project scope. */
  readonly problems: readonly string[]
}

export type Plan = {
  /** The state to write, or undefined to write nothing. */
  readonly state?: 'discovered' | 'configured'
  readonly server?: string
  readonly scope?: OnboardScope
  readonly lines: readonly string[]
  readonly exit: 0 | 1
}

/** The server that onboarding checks: the one asked for, the one of the checkpoint, `demo`, or the first of the config. */
export const chooseServer = (
  servers: readonly string[],
  asked: string | undefined,
  kept: string | undefined,
): string | undefined => [asked, kept, 'demo', servers[0]].find(s => s !== undefined && servers.includes(s))

export type PlanInput = {
  readonly found: Found
  readonly cp: Checkpoint
  readonly asked?: string
  readonly start: CommandStart
  readonly configFile: string
  readonly platform: string
  /** The demo server of this package in double quotes for a command, or undefined when a shell can change its path. */
  readonly demo?: string
}

/** The state of the setup and the next step, as lines. A command is alone on its line, indented by 4 spaces. */
export const planOnboard = ({ found, cp, asked, start, configFile, platform, demo }: PlanInput): Plan => {
  const stop = (...lines: string[]): Plan => ({ lines, exit: 1 })
  if (found.problems.length > 0) return stop(...found.problems, 'onboard changed nothing.')
  if (!start.ok) return stop(...start.lines)
  const head = 'toolscript-mcp onboard: config ' + configFile + ', ' + found.servers.length + ' servers'
  if (found.config === 'invalid')
    return stop(
      'the config ' +
        configFile +
        ' does not parse or has errors. onboard did not change it. To see what is wrong, run:',
      '    ' + start.run + ' doctor --config ' + start.config,
    )
  const cmd = platform === 'win32' && start.run.startsWith('npx ') ? 'cmd /c ' : ''
  if (found.config === 'missing') {
    const init = '    ' + start.run + ' init --config ' + start.config
    if (found.importable > 0)
      return {
        state: 'discovered',
        exit: 0,
        lines: [
          'toolscript-mcp onboard: the config ' +
            configFile +
            ' does not exist. Claude Code has ' +
            found.importable +
            ' servers that init can import.',
          'Step: write the config. init writes only the config and keeps every client entry:',
          init,
          'Then run onboard again.',
        ],
      }
    if (found.scoped > 0)
      return {
        state: 'discovered',
        exit: 0,
        lines: [
          'toolscript-mcp onboard: the config ' +
            configFile +
            ' does not exist. Claude Code has ' +
            found.scoped +
            ' servers in a local or project scope. A plain init imports only user-scope servers.',
          'Step 1 of 2: list the servers and the command that adds one to the config:',
          '    ' + start.run + ' init --list --config ' + start.config,
          'Step 2 of 2: run the command that init prints under "Commands that add a server:" for the server to use. Then run onboard again.',
        ],
      }
    if (demo === undefined)
      return stop(
        'toolscript-mcp onboard: no MCP server is set up in Claude Code, and the demo server of this package is in a path that a shell can change.',
        'Start toolscript-mcp with npx, or add a server of your own with claude mcp add, then run onboard again.',
      )
    return {
      state: 'discovered',
      exit: 0,
      lines: [
        'toolscript-mcp onboard: no MCP server is set up in Claude Code. The demo server needs no account.',
        'Step 1 of 2: add the demo server to Claude Code:',
        '    claude mcp add --scope user demo "--" node ' + demo,
        'Step 2 of 2: write the config from it:',
        init,
        'Then run onboard again.',
      ],
    }
  }
  if (found.entries.length === 0)
    return {
      state: 'discovered',
      exit: 0,
      lines: [
        head,
        'Claude Code does not start toolscript-mcp yet. Step: add it' +
          (cmd === '' ? '' : ' (run this one in PowerShell or cmd.exe)') +
          ':',
        '    claude mcp add --scope user toolscript "--" ' + cmd + start.run + ' --config ' + start.config,
        'Then run onboard again.',
      ],
    }
  const scope = found.entries[0]!
  const server = chooseServer(found.servers, asked, cp.server)
  if (server === undefined || serverKey(server) === undefined)
    return stop(
      'the config ' +
        configFile +
        ' has no server to check' +
        (asked === undefined ? '' : ' named "' + asked + '"') +
        '. Its servers: ' +
        (found.servers.join(', ') || 'none'),
    )
  return {
    state: 'configured',
    server,
    scope,
    exit: 0,
    lines: [
      head + '. Claude Code starts toolscript-mcp from the ' + scope + ' scope. onboard will check "' + server + '".',
      'Step: restart Claude Code. A session that started before this attempt cannot prove it.',
      'In the new session, give a task that calls a tool of "' +
        server +
        '" in one run_code program. The first line of the program must be exactly:',
      '  ' + markerLine(cp.attempt),
      'Then run:',
      '    ' + start.run + ' onboard verify --config ' + start.config,
    ],
  }
}

/** What `onboard verify` prints when the config turns the run log off, so no run can prove the restart. */
export const UNVERIFIED_LINE =
  'unverified: "log" is false in the config, so no run is recorded and no run can prove the restart. Set it to true, run onboard reset, then run onboard again.'

export const readyLine = (cp: Checkpoint): string =>
  'ready: "' +
  (cp.server ?? '') +
  '" ran through toolscript-mcp with the selected config. The client identity is unverified.'
