// `toolscript-mcp doctor` checks a whole setup and prints one line per finding: its status, the check and the detail.
// This file holds the shape of a line and the parts of the checks that need no IO: the Node version, a server state,
// the policy against the listed tools and the stale OAuth stores. src/host/doctor.ts runs the checks.

import { catalogOf, interactiveTools, protocolWords, type ServerState, type SettledState } from './catalog.ts'
import { loginReason, type Config, type ServerKey, type StdioServer } from './config.ts'
import { SKILL_OFF } from './functions.ts'
import { LAZY_IDLE_MS, isLazy } from './lazy.ts'
import { classify, type Class } from './share.ts'
import { wordsOf } from './virtualcommand.ts'
import { splitToolName } from './protocol.ts'
import { ownDescription } from './skills.ts'
import { narrowStates, type Virtual } from './virtual.ts'
import {
  decide,
  matches,
  printable,
  ruleText,
  shownName,
  type Bridges,
  type Guards,
  type Policy,
  type Rule,
} from './policy.ts'

/** `info` is a fact to know, `warn` a problem that leaves the setup working, `fail` a problem that stops it. */
export type Status = 'ok' | 'info' | 'warn' | 'fail'

/** The checks in the order that doctor prints them. */
export const CHECK_NAMES = [
  'node',
  'config',
  'servers',
  'workspace',
  'protocol',
  'inline',
  'skills',
  'skills-export',
  'functions',
  'hints',
  'share',
  'broker',
  'lazy',
  'child-guard',
  'policy',
  'sandbox',
  'run-log',
  'files',
] as const
export type CheckName = (typeof CHECK_NAMES)[number]

/** What one check found. A check gives one finding or more. */
export type Finding = { readonly status: Status; readonly detail: string }

export type Check = Finding & { readonly name: CheckName }

export const ok = (detail: string): Finding => ({ status: 'ok', detail })
export const info = (detail: string): Finding => ({ status: 'info', detail })
export const warn = (detail: string): Finding => ({ status: 'warn', detail })
export const fail = (detail: string): Finding => ({ status: 'fail', detail })

/** `warn  policy   <detail>`. Every character outside printable ASCII shows as a `\u` escape. */
export const checkLine = ({ status, name, detail }: Check): string =>
  `${status.padEnd(4)}  ${name.padEnd(7)}  ${printable(detail)}`

/** 1 when a check failed, else 0. */
export const doctorExit = (checks: readonly Check[]): number => (checks.some(c => c.status === 'fail') ? 1 : 0)

/** The oldest Node that runs the sandbox: the launcher passes `--permission`. */
const MIN_NODE = [22, 13] as const

/** True for `v22.13.0` or later, false for an older version, undefined when `version` is not a Node version. */
export const recentNode = (version: string): boolean | undefined => {
  const m = /^v(\d+)\.(\d+)\.\d+/.exec(version.trim())
  if (m === null) return undefined
  const [major, minor] = [Number(m[1]), Number(m[2])]
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
}

/** The finding for the version of one Node binary: `what` names the binary. */
export const nodeFinding = (what: string, version: string): Finding => {
  const recent = recentNode(version)
  const shown = shownName(version.trim())
  if (recent === undefined) return fail(`${what} printed ${shown}, which is not a Node version`)
  return recent ? ok(`${what} ${shown}`) : fail(`${what} ${shown} is older than 22.13, which the sandbox needs`)
}

const baseName = (command: string): string =>
  command
    .split(/[\\/]/)
    .at(-1)!
    .toLowerCase()
    .replace(/\.(cmd|exe)$/, '')

/** The command and its arguments with a `cmd /c` wrapper taken off. */
const unwrapped = (server: StdioServer): readonly string[] => {
  const plain = [server.command, ...server.args]
  if (baseName(server.command) !== 'cmd') return plain
  const words = wordsOf(server.command, server.args)
  const flag = words.findIndex(w => w.toLowerCase() === '/c')
  return flag < 0 ? plain : words.slice(flag + 1)
}

/** The package word of `uvx`: the value of `--from`, else the first word after `--python`. Empty after another option. */
const uvxSpec = (args: readonly string[]): string => {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--from') return args[i + 1] ?? ''
    if (arg.startsWith('--from=')) return arg.slice('--from='.length)
    if (arg === '--python' || arg === '-p') i++
    else if (!arg.startsWith('--python=')) return arg.startsWith('-') ? '' : arg
  }
  return ''
}

/**
 * Check the configured package only. Never echo a specifier: it can contain credentials.
 * Recognize npx and uvx launches, also through `cmd /c`, and leave other wrappers and options with ambiguous operands alone.
 */
export const referenceFindings = (key: ServerKey, server: StdioServer): Finding[] => {
  const [first = '', ...args] = unwrapped(server)
  const command = baseName(first)
  if (command === 'npx') {
    const spec = args.find(arg => !['-y', '--yes', '--'].includes(arg))
    const files = /^@modelcontextprotocol\/server-filesystem(?:@(.+))?$/.exec(spec ?? '')
    if (!files) return []
    // The old calendar versions sort above the fixed semantic version.
    const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(files[1] ?? '')
    if (version) {
      const major = Number(version[1])
      if (major < 2025 && (major > 2 || (major === 2 && Number(version[2]) >= 6))) return []
    }
    return [
      warn(`${key}: pin Filesystem to 2.6.0 or later for the 4 MiB text read limit. Replace date versions explicitly`),
    ]
  }
  if (command !== 'uvx') return []
  const spec = uvxSpec(args)
  const pkg = /^mcp-server-(git|fetch)(?=@|[=~<>!]|$)/.exec(spec)
  if (!pkg) return []
  const pin = /^(?:@|==)(\d{4})\.(0?[1-9]|1[0-2])\.(0?[1-9]|[12]\d|3[01])$/.exec(spec.slice(pkg[0].length))
  const date = pin ? Number(pin[1]) * 10000 + Number(pin[2]) * 100 + Number(pin[3]) : 0
  if (pkg[1] === 'git') {
    const findings = [
      warn(`${key}: use Git only with trusted repositories. From 2026.12.11, repository settings can run programs`),
    ]
    if (date < 20261225)
      findings.push(warn(`${key}: pin Git to 2026.12.25 or later to keep remote URL credentials out of tool errors`))
    return findings
  }
  if (date >= 20261211) return []
  return [warn(`${key}: pin Fetch to 2026.12.11 or later for the response size and memory limits`)]
}

/**
 * The finding for one server once it connected or failed. `login` is its login command, `untrusted` its mark in the
 * config. The reason of a failed server is as connectAll gives it: secrets hidden, and no text of an untrusted server.
 */
export const serverFinding = (state: SettledState, untrusted: boolean, login: string): Finding => {
  const server = untrusted ? `${state.key} (untrusted)` : state.key
  if (state.status === 'connected')
    return ok(`${server}: connected, ${state.tools.length} tools${protocolWords(state)}`)
  return state.reason.startsWith(loginReason(login))
    ? fail(`${server}: needs an OAuth login. Run this command in a terminal: ${login}`)
    : fail(`${server}: cannot connect: ${state.reason}`)
}

/**
 * True only when each name that the glob `later` matches, the glob `earlier` matches too. A false can still be such a
 * pair: the test is conservative. Each `*` of `later` becomes a character that `earlier` does not hold. If `earlier`
 * matches that text, each such character falls in a `*` of `earlier`, and that `*` matches any text in its place.
 */
export const hiddenBy = (earlier: string, later: string): boolean => {
  let code = 0xe000
  while (earlier.includes(String.fromCharCode(code))) code++
  return matches(earlier, later.replaceAll('*', String.fromCharCode(code)))
}

/** The server that each name of the glob names, when the text before its first `*` holds `mcp__<server>__`. */
const pinnedServer = (match: string): string | undefined => {
  const prefix = match.split('*')[0]!
  const at = prefix.startsWith('mcp__') ? prefix.indexOf('__', 'mcp__'.length) : -1
  return at > 'mcp__'.length ? prefix.slice('mcp__'.length, at) : undefined
}

/**
 * True when `earlier` decides each tool that `later` matches, so `later` never decides one. An allow rule decides a
 * tool of a bridge only when its match starts with `mcp__<bridge>__` (`counts` in policy.ts).
 */
const hides = (earlier: Rule, later: Rule, bridges: Bridges): boolean => {
  if (!hiddenBy(earlier.match, later.match)) return false
  if (earlier.action !== 'allow') return true
  const server = pinnedServer(later.match)
  return [...bridges].every(b => earlier.match.startsWith(`mcp__${b}__`) || (server !== undefined && server !== b))
}

/** The bridges whose tools an allow rule can match but never allows, because its match does not name the bridge. */
const skippedBridges = (rule: Rule, bridges: Bridges): string[] => {
  if (rule.action !== 'allow' || !rule.match.includes('*')) return []
  const prefix = rule.match.split('*')[0]!
  return [...bridges].filter(b => !rule.match.startsWith(`mcp__${b}__`) && `mcp__${b}__`.startsWith(prefix))
}

// Whether a glob can match a name that starts with `prefix`: its text before the first `*` agrees with it.
const canStart = (glob: string, prefix: string): boolean => {
  const [first = '', ...rest] = glob.split('*')
  return first.startsWith(prefix) || (rest.length > 0 && prefix.startsWith(first))
}

/** The rules and the globs of a virtual server that match no tool of the servers that connected. */
const viewFindings = (states: readonly ServerState[], view: Virtual | undefined): Finding[] => {
  if (view === undefined) return []
  const names = catalogOf(states).map(t => t.name)
  const connected = (key: string): boolean => states.some(s => s.key === key && s.status === 'connected')
  // A rule can speak of a server that did not connect: then nothing says that it matches nothing.
  const rules = states.every(s => s.status === 'connected')
    ? view.policy
        .filter(rule => !names.some(name => matches(rule.match, name)))
        .map(rule => warn(`${ruleText(rule)} matches no tool of the servers: check the name, or remove the rule`))
    : []
  // A server is named as the config of the view writes it, and its tools are asked by its key.
  const globs = [...view.servers].flatMap(([name, { from, tools }]) => {
    if (tools === undefined || !connected(from)) return []
    const own = catalogOf(states.filter(s => s.key === from)).map(t => splitToolName(t.name)?.name ?? '')
    return tools
      .filter(glob => !own.some(tool => matches(glob, tool)))
      .map(glob =>
        warn(
          `virtual.${view.name}.servers.${shownName(name)}.tools: ${printable(JSON.stringify(glob))} matches no tool of the server: check the name (the case counts)`,
        ),
      )
  })
  return [...rules, ...globs]
}

/**
 * The findings of the policy: each rule that an earlier rule hides, each allow rule that matches no listed tool (only
 * when every server connected), each allow rule that skips a bridge, and each tool that needs a person at each run.
 */
export const policyFindings = (
  policy: Policy,
  guards: Guards,
  states: readonly ServerState[],
  /** The virtual server of the process: its own rules and globs are checked too, and no line names a tool outside it. */
  view?: Virtual,
): Finding[] => {
  const { bridges } = guards
  // The names that the servers list, and those of them that the view has. With no view the two are the same.
  const names = catalogOf(states).map(t => t.name)
  const shown = catalogOf(narrowStates(states, view)).map(t => t.name)
  const seen = new Set(shown)
  const out = names.filter(name => !seen.has(name))
  // A rule that matches only tools outside the view names one of them, maybe: it has no line here.
  const outOnly = (rule: Rule): boolean =>
    view !== undefined && out.some(name => matches(rule.match, name)) && !shown.some(name => matches(rule.match, name))
  const hidden = policy.flatMap((later, j) => {
    const earlier = policy.slice(0, j).find(rule => hides(rule, later, bridges))
    return earlier === undefined || outOnly(later) || outOnly(earlier)
      ? []
      : [
          warn(
            `${ruleText(later)} never decides a tool: the earlier ${ruleText(earlier)} matches each tool that it matches`,
          ),
        ]
  })
  const allConnected = states.every(s => s.status === 'connected')
  const unused = allConnected
    ? policy
        .filter(rule => rule.action === 'allow' && !names.some(name => matches(rule.match, name)))
        .filter(rule => ![...(view?.hidden ?? [])].some(key => canStart(rule.match, `mcp__${key}__`)))
        .map(rule =>
          warn(
            `${ruleText(rule)} matches no tool of the servers: check the name, or remove the rule if the tool is gone`,
          ),
        )
    : policy.some(rule => rule.action === 'allow')
      ? [info('skipped the check for allow rules that match no tool, because a server did not connect')]
      : []
  const bridged = policy.flatMap(rule =>
    skippedBridges(rule, bridges).map(b =>
      warn(
        `${ruleText(rule)} does not allow the tools of the Claude Code bridge ${b}: only an allow rule that starts with mcp__${b}__ does`,
      ),
    ),
  )
  // A deny rule wins over the mark, as in the tools command.
  const person = [...interactiveTools(narrowStates(states, view))]
    .filter(name => decide(policy, guards, name).action !== 'deny')
    .map(name =>
      info(
        `${shownName(name)} needs a person at each run: its server marks it, and an allow rule does not replace that`,
      ),
    )
  const found = [...hidden, ...unused, ...viewFindings(states, view), ...bridged, ...person]
  if (found.some(f => f.status === 'warn')) return found
  const summary =
    policy.length === 0
      ? ok('no rules: a program asks the person before it calls a tool')
      : ok(`${policy.length} rules`)
  return [summary, ...found]
}

/** The file name of an OAuth store: the server key, `-`, 16 hex digits of the URL hash and `.json`. */
const STORE_FILE = /^(.+)-[0-9a-f]{16}\.json$/

/** The server keys of the OAuth store files in `files` that are not in `used`, in file order and once each. */
export const staleStoreKeys = (files: readonly string[], used: ReadonlySet<string>): string[] => [
  ...new Set(files.flatMap(f => (used.has(f) ? [] : (STORE_FILE.exec(f)?.slice(1, 2) ?? [])))),
]

/** The first line of the share check: the switch and its source. */
const shareSwitch = ({ on, source }: Config['share']): string => {
  const how = { default: ' (the default)', config: ' ("share": ' + on + ')', env: ` (TOOLSCRIPT_SHARE=${on ? 1 : 0})` }
  return `sharing is ${on ? 'on' : 'off'}${how[source]}`
}

/** The line of one server: the class that it gets when sharing is on, the rule that decided and the way out. */
const shareLine = (key: ServerKey, c: Class): string => {
  const name = shownName(key)
  if (c.class === 'shared')
    return c.rule === 4
      ? `${name}: shared by all sessions: it has a cwd`
      : `${name}: shared by all sessions: "share": true, so it starts in the home folder`
  if (c.class === 'folder')
    return c.rule === 2
      ? `${name}: one copy per folder: "share": "folder"`
      : `${name}: one copy per folder: no cwd and no "share" key. Set "share": true when it reads no file of its folder`
  if (c.rule !== 3)
    return c.rule === 1
      ? `${name}: one copy per session: it is a Claude Code bridge`
      : `${name}: one copy per session: "share": false`
  return `${name}: one copy per session: it keeps state between calls (${c.word}). Set "share": true to share it`
}

/**
 * The lazy check: one line for each lazy server, and one line when the switch is off while a server would be lazy.
 * `cached` gives the number of tools of the cached list of a server, or undefined when none is cached. No path, argument
 * or env text. Starts no server.
 */
export const lazyFindings = (
  config: Config,
  cached: (key: ServerKey) => number | undefined,
  idleMs = LAZY_IDLE_MS,
): Finding[] => {
  const lazy = [...config.servers].filter(([key, server]) => isLazy(key, server, config.bridges, true))
  if (!config.lazy)
    return lazy.length === 0 && !config.idlePlan
      ? []
      : [info('lazy start is off (TOOLSCRIPT_LAZY=0): every server starts with the session')]
  const plan = config.idlePlan
  const duration = idleMs % 60000 === 0 ? `${idleMs / 60000} min` : `${idleMs / 1000} s`
  const lines = lazy.map(([key]) => {
    const tools = cached(key)
    const list = tools === undefined ? 'not cached yet (starts once at the next session)' : `cached (${tools} tools)`
    const stop = plan && !plan.eligible.has(key) ? 'stays up' : `stops after ${duration} idle`
    return info(`${shownName(key)}: starts on first use and ${stop}, tool list ${list}`)
  })
  if (plan) {
    if (!plan.eligible.size) lines.push(info('no direct server can stop on idle'))
    for (const key of plan.eligible) {
      if (!isLazy(key, config.servers.get(key)!, config.bridges, true))
        lines.push(info(`${shownName(key)}: stateless, stops after ${duration} idle and restarts on a call`))
    }
    for (const [key, reason] of plan.blocked) lines.push(warn(`${shownName(key)}: idle stop disabled (${reason})`))
    if (plan.unknown) lines.push(warn(`TOOLSCRIPT_STATELESS_SERVERS: ${plan.unknown} unknown keys`))
  }
  return lines
}

/** The share check, from the config alone: nothing without a stdio server. */
export const shareFindings = (config: Config): Finding[] => {
  const lines = [...config.servers].flatMap(([key, server]) => {
    const c = classify(key, server, config.bridges)
    return c === undefined ? [] : [info(shareLine(key, c))]
  })
  return lines.length === 0 ? [] : [info(shareSwitch(config.share)), ...lines]
}

/**
 * The protocol line (#154): the host value and where it came from, and the servers kept on `legacy`. Fixed words and
 * server keys only, so no text of either variable reaches the line. It changes no wire yet.
 */
export const protocolFindings = (config: Config): Finding[] => {
  const p = config.protocol
  const kept = [...(p?.legacy ?? [])].filter(key => key === 'workspace' || config.servers.has(key as ServerKey)).sort()
  // The default (`auto`) with no list is no news: a setup that sets neither variable gets no line.
  if (p === undefined || (p.source === 'default' && kept.length === 0)) return []
  const how = p.source === 'env' ? ' (TOOLSCRIPT_PROTOCOL)' : ' (the default)'
  const list =
    kept.length === 0 ? '' : `; kept on legacy by TOOLSCRIPT_LEGACY_SERVERS: ${kept.map(shownName).join(', ')}`
  return [info(`host value ${p.value}${how}${list}`)]
}

/** The reasons why Skills are off on this host, in fixed words, or none when the host may serve them. */
const skillsOffReasons = (config: Pick<Config, 'protocol' | 'skills'>): string[] => [
  ...(config.protocol?.value === 'auto'
    ? []
    : ['TOOLSCRIPT_PROTOCOL is not auto, so every connection uses the old protocol']),
  ...(config.skills === false ? ['TOOLSCRIPT_SKILLS=0'] : []),
]

/** Whether the host reads the skill files at all: only on `auto` with Skills not turned off. */
export const skillsMayServe = (config: Pick<Config, 'protocol' | 'skills'>): boolean =>
  skillsOffReasons(config).length === 0

/**
 * The Skills line (#92, S4): on with the number and the names of the skills (S1 builds a name from a file-name stem, so no path
 * and no text of a file is in the line), or off with its reason. `names` is the list that S1 gives for the servers of the config,
 * read only when `skillsMayServe`.
 */
export const skillsFindings = (
  config: Pick<Config, 'protocol' | 'skills' | 'skillCaps'>,
  names: readonly string[],
  functions: readonly {
    readonly name: string
    readonly skill?: string
    readonly reason?: string
    readonly cut?: true
  }[] = [],
  mergedHints: readonly string[] = [],
): Finding[] => {
  const { skillCaps } = config
  const caps =
    skillCaps === undefined
      ? []
      : [info(`list caps: TOOLSCRIPT_SKILLS_MAX=${skillCaps.max}, TOOLSCRIPT_SKILLS_CHARS=${skillCaps.chars}`)]
  const reasons = skillsOffReasons(config)
  if (reasons.length > 0) return [info(`off: ${reasons.join('; ')}`), ...caps]
  if (names.length === 0)
    return [info('off: no hint file and no saved function applies to a server of this config'), ...caps]
  const own = functions.filter(f => f.skill !== undefined).length
  const rest = functions.filter(f => f.skill === undefined && f.cut !== true)
  const cut = functions.filter(f => f.cut === true)
  return [
    info(
      `on: ${names.length} ${names.length === 1 ? 'skill' : 'skills'} on a 2026-07-28 connection: ${names.join(', ')}`,
    ),
    ...caps,
    ...(mergedHints.length === 0 ? [] : [info(`hint skills in more-hints: ${mergedHints.join(', ')}`)]),
    // Function names are the person's own JavaScript names, and a reason is one of our fixed texts: no text of a file is in the line.
    ...(functions.length === 0
      ? []
      : [
          info(
            `functions: ${own} of ${functions.length} have a skill of their own${rest.length === 0 ? '' : `; in more-hints: ${rest.map(f => `${f.name} (${f.reason})`).join(', ')}`}${cut.length === 0 ? '' : `; left out of every skill, more-hints is full: ${cut.map(f => f.name).join(', ')}`}`,
          ),
        ]),
  ]
}

/** The most function names that the `functions` line gives. */
const FUNCTIONS_NAMED = 20

/**
 * The `functions` line: the count, then each function in name order as `<name> (<description state>, <export state>)`. It holds names and
 * fixed texts only: never a description, code or path. `exported` is the set of function names that a manifest entry names, or undefined
 * when the manifest cannot be read. `skipped` is the number of files that the reader or the parse left out. With no function and no
 * skipped file there is no line.
 */
export const functionsFindings = (
  functions: readonly { readonly name: string; readonly description: string; readonly skill?: 'off' }[],
  exported: ReadonlySet<string> | undefined,
  skipped: number,
): Finding[] => {
  if (functions.length === 0 && skipped === 0) return []
  const sorted = [...functions].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const state = (name: string): string =>
    exported === undefined ? 'export unknown' : exported.has(name) ? 'exported' : 'not exported'
  const named = sorted.slice(0, FUNCTIONS_NAMED).map(f => {
    // `skill: off` takes the place of both states: such a function has no skill, and the next export removes it.
    if (f.skill === 'off') return `${f.name} (${SKILL_OFF})`
    const own = ownDescription(f.description)
    return `${f.name} (${own.ok ? 'own description' : `no description of its own: ${own.reason}`}, ${state(f.name)})`
  })
  const more = sorted.length > named.length ? [`and ${sorted.length - named.length} more`] : []
  const count = `${functions.length} saved ${functions.length === 1 ? 'function' : 'functions'}`
  const list = named.length === 0 ? '' : `: ${[...named, ...more].join(', ')}`
  const left = skipped === 0 ? '' : `; ${skipped} ${skipped === 1 ? 'file' : 'files'} skipped`
  return [info(`${count}${list}${left}`)]
}

/** What a person does when something else holds the name of the broker. It names no path but the broker folder. */
export const takenNameWayOut = (platform: string): string =>
  platform === 'win32'
    ? 'Something that is not the broker may hold its pipe name. Close the sessions of toolscript-mcp, then delete the ' +
      'file "key" in the folder "broker" of the folder ".toolscript-mcp" in your home folder: a new key gives a new pipe name'
    : 'Something that is not the broker may hold its socket. Close the sessions of toolscript-mcp, then delete the ' +
      'file "key" in the folder "broker" of the folder ".toolscript-mcp" in your home folder (a new key gives a new socket name). When ' +
      'the socket is in /tmp/tsm- and your user id, remove that folder, or use a shorter home path'

/** The failures of the handshake that a squatter on the name causes: the peer is no broker, or it did not answer. */
const SQUATTER =
  /did not answer as a broker|did not prove the key|did not answer the handshake|more than 4 KB|refused the proof/

/** The `fail` line of the broker check: the reason, and for a peer that is not a broker, the way out. */
export const brokerFail = (reason: string, platform: string): Finding =>
  fail(SQUATTER.test(reason) ? `${reason}. ${takenNameWayOut(platform)}` : reason)

/**
 * The finding of how tasks end on this OS, from one real start of the helper that ran no task of the config. `step` is
 * the failed step of the helper, or undefined when it started. The text holds no path.
 */
export const taskEndFinding = (platform: string, step: string | undefined): Finding => {
  if (step !== undefined)
    return warn(
      `tasks end with the direct spawn (the task helper failed at the step ${step}): ` +
        (platform === 'win32'
          ? 'the taskkill tree, and a process whose parent already exited can stay'
          : 'the process group, and a process that left the group can stay, and nothing ends at a hard kill of the server'),
    )
  if (platform === 'win32') return ok('tasks end with a Job Object that the warm PowerShell helper makes for each task')
  if (platform === 'darwin')
    return ok('tasks end with the perl helper: the process group, live parent chains and the TOOLSCRIPT_TASK marker')
  return ok('tasks end with the perl helper as child subreaper: each descendant, also after setsid')
}

/** The principals that may hold the broker folder on Windows: SYSTEM and Administrators, and the user. */
const ALLOWED_SIDS = new Set(['S-1-5-18', 'S-1-5-32-544'])

/** The rights that let a principal change a folder or the files in it. */
const WRITE_RIGHTS =
  /FullControl|Modify|Write|CreateFiles|CreateDirectories|AppendData|Delete|ChangePermissions|TakeOwnership/

/**
 * The finding of the access rules of a Workspace root on Windows, from the text of `readAcl`. A principal other than the
 * user, SYSTEM and Administrators with an Allow rule that can write lets a process of that account swap a folder for a
 * link while a tool reads (the ADR names this case). The text holds no path.
 */
export const workspaceAclFinding = (text: string): Finding => {
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
  const user = lines[0]
  const rules = lines.slice(1).map(line => line.split('|'))
  if (
    user === undefined ||
    !/^S-1-/.test(user) ||
    rules.length === 0 ||
    rules.some(r => r.length < 3 || !/^S-1-/.test(r[0]!))
  )
    return info('the access rules of the root could not be read')
  const extra = new Set(
    rules
      .filter(
        ([sid, type, rights]) =>
          type === 'Allow' && sid !== user && !ALLOWED_SIDS.has(sid!) && WRITE_RIGHTS.test(rights!),
      )
      .map(([sid]) => sid!),
  )
  if (extra.size === 0) return ok('only you, SYSTEM and Administrators can write in the root')
  return warn(
    `${extra.size} other principal(s) can write in the root, so a process of theirs could swap a folder for a link while a tool reads. ` +
      'Look at the rules with `icacls` on the root. Give Workspace a root that only your account can write',
  )
}

/**
 * The finding of the access rules of the broker folder on Windows. `text` holds the SID of the user on the first line and
 * then one `SID|Allow or Deny|rights` line for each rule. A principal other than the user, SYSTEM and Administrators with
 * an Allow rule gives `warn`; a text that is not that gives `info`.
 */
export const aclFinding = (text: string): Finding => {
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
  const user = lines[0]
  const rules = lines.slice(1).map(line => line.split('|'))
  if (
    user === undefined ||
    !/^S-1-/.test(user) ||
    rules.length === 0 ||
    rules.some(r => r.length < 3 || !/^S-1-/.test(r[0]!))
  )
    return info('the access rules of the broker folder could not be read')
  const extra = new Set(
    rules.filter(([sid, type]) => type === 'Allow' && sid !== user && !ALLOWED_SIDS.has(sid!)).map(([sid]) => sid!),
  )
  if (extra.size === 0) return ok('the broker folder is open to you, SYSTEM and Administrators only')
  return warn(
    `${extra.size} other principal(s) can enter the broker folder, so they can read its key. Look at the rules with ` +
      '`icacls` on the folder "broker" of the folder ".toolscript-mcp" in your home folder. Your profile folder normally allows only you, ' +
      'SYSTEM and Administrators: remove the extra rule, or move your home folder to one that does',
  )
}
