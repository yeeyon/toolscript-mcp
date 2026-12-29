// `toolscript-mcp virtual list` and `virtual check [name]` (issue #203). They read the whole config, the stored tool lists, the
// client files and, for an entry that runs an installed copy, its package.json. `check` also reads the function folder, for the
// tools of a view. They start no server, connect to none and
// write nothing.

import { parseArgs } from 'node:util'
import { configPath, invalidReason, type Config, type ServerKey } from '../core/config.ts'
import { pinState } from '../core/onboardtasks.ts'
import { printableText } from '../core/policy.ts'
import { errorText } from '../core/protocol.ts'
import {
  counted,
  installedCopies,
  selectedView,
  viewLines,
  viewWarnings,
  VIRTUAL_SINCE,
  VIRTUAL_USAGE,
  type ClientEntry,
} from '../core/virtualcommand.ts'
import { inViewKey, realKeys, type Virtual } from '../core/virtual.ts'
import { viewToolFaults } from './viewtools.ts'
import { WORKSPACE_KEY } from '../core/workspace.ts'
import type { CheckIo } from './diagnose.ts'
import { reachesNetwork } from './netpath.ts'
import { clientLaunches } from './onboardtasks.ts'
import { readRegular } from './regularfile.ts'
import { loadConfig } from './start.ts'
import { loadToolsCache, toolsKey } from './toolscache.ts'

const MAX_PACKAGE_BYTES = 65_536

/** The version of the package of toolscript-mcp in `folder`, or undefined. An entry names it: see netpath.ts. */
const versionIn = (folder: string): string | undefined => {
  const file = `${folder}/package.json`
  if (process.platform === 'win32' && reachesNetwork(file)) return undefined
  const read = readRegular(file, MAX_PACKAGE_BYTES)
  if (!read.ok) return undefined
  try {
    const { name, version } = JSON.parse(read.text) as { name?: unknown; version?: unknown }
    return name === 'toolscript-mcp' && typeof version === 'string' ? version : undefined
  } catch {
    return undefined
  }
}

/** The version that an entry runs when it cannot take the views, `unknown` when that cannot be told, else undefined. */
const tooOld = (launch: ClientEntry): { readonly old: string } | 'unknown' | undefined => {
  const words = [launch.command, ...launch.args]
  if (words.some(w => w.includes('toolscript-mcp@'))) return pinState(launch.command, launch.args, VIRTUAL_SINCE)
  const folders = installedCopies(launch)
  if (folders === undefined) return undefined
  const version = folders.map(versionIn).find(v => v !== undefined)
  if (version === undefined) return 'unknown'
  return pinState('toolscript-mcp@' + version, [], VIRTUAL_SINCE)
}

/** The client entries whose start a view config would refuse, and those that cannot be told. */
const entryFindings = (config: Config, launches: Awaited<ReturnType<typeof clientLaunches>>['launches']) => {
  const problems: string[] = []
  const unchecked: string[] = []
  for (const { launch, who } of launches) {
    const selected = selectedView(launch)
    if (selected?.twice) problems.push(`${who} gives --virtual more than one time, which a start refuses`)
    else if (selected?.view?.includes('${')) unchecked.push(`the view that ${who} selects: it holds a variable`)
    else if (selected?.view !== undefined && !config.virtuals?.has(selected.view))
      problems.push(`${who} selects a virtual server that the config does not have, so it does not start`)
    // An older version refuses the whole file, whatever it selects. With no view, it takes the file.
    if ((config.virtuals?.size ?? 0) === 0) continue
    const pin = tooOld(launch)
    if (pin === 'unknown') unchecked.push(`the version that ${who} runs`)
    else if (pin !== undefined)
      problems.push(
        `${who} runs toolscript-mcp@${printableText(pin.old)}, which refuses a config with "virtual". Change it to ${VIRTUAL_SINCE} or later, or to no version`,
      )
  }
  return { problems, unchecked }
}

/** What the config and the stored lists say of each view of `views`. A view of which no server can start is a problem. */
const viewFindings = (config: Config, views: readonly Virtual[], stored: ReadonlyMap<ServerKey, readonly string[]>) => {
  const problems: string[] = []
  const unchecked = new Set<string>()
  for (const view of views) {
    const keys = realKeys(view)
    const invalid = keys.flatMap(key => {
      const entry = config.servers.get(key)!
      return entry.kind === 'invalid' ? [{ key, reason: printableText(invalidReason(entry.errors)) }] : []
    })
    if (invalid.length === view.servers.size) {
      const one = invalid.length === 1
      problems.push(
        `${view.name}: ${one ? 'its only server' : 'each of its servers'} ${invalid.map(i => i.key).join(', ')} has errors in the config: ${invalid[0]!.reason}`,
      )
    } else for (const { key, reason } of invalid) unchecked.add(`the server ${key}, which has errors: ${reason}`)
    for (const key of keys) {
      const judged = config.bridges.has(key) || key === WORKSPACE_KEY || config.servers.get(key)!.kind === 'invalid'
      if (!judged && !stored.has(key)) unchecked.add(`the tools of ${key}: no stored tool list`)
    }
  }
  const warnings = views.flatMap(view =>
    viewWarnings(view, config, key => stored.get(key)).map(w => `warning: ${view.name}: ${w}`),
  )
  return { problems, unchecked: [...unchecked], warnings }
}

/** Runs `virtual` with these arguments and returns the exit code. */
export const runVirtual = async (args: readonly string[], io: CheckIo): Promise<number> => {
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
    })
  } catch (err) {
    io.print(`${errorText(err)}\n${VIRTUAL_USAGE}`)
    return 2
  }
  if (parsed.values.help) {
    io.print(VIRTUAL_USAGE)
    return 0
  }
  const [sub, name, ...rest] = parsed.positionals
  if ((sub !== 'list' && sub !== 'check') || rest.length > 0 || (sub === 'list' && name !== undefined)) {
    io.print(VIRTUAL_USAGE)
    return 2
  }
  const file = configPath(parsed.values.config, io.env, io.platform, io.home)
  const loaded = loadConfig(file, io.env, io.platform)
  if (!loaded.ok) {
    io.print(loaded.lines.join('\n'))
    return 1
  }
  const { config } = loaded
  const views = [...(config.virtuals?.values() ?? [])]
  if (name !== undefined && !views.some(v => v.name === name)) {
    io.print(`the config ${file} has no virtual server ${JSON.stringify(name)}`)
    return 1
  }
  if (sub === 'list' && views.length === 0) {
    io.print(`the config ${file} has no virtual server`)
    return 0
  }

  // The names of the tools of each server that has a stored list: only a lazy server has one.
  const cache = await loadToolsCache(io.home, io.print)
  const stored = new Map<ServerKey, readonly string[]>()
  for (const [key, entry] of config.servers) {
    const list = entry.kind === 'stdio' ? cache.get(toolsKey(entry)) : undefined
    if (list !== undefined)
      stored.set(
        key,
        list.tools.map(t => t.name),
      )
  }
  const { launches, unjudged, unread } = await clientLaunches({
    root: process.cwd(),
    file,
    env: io.env,
    platform: io.platform,
    home: io.home,
  })

  if (sub === 'list') {
    const lines = views.flatMap(view =>
      viewLines(
        view,
        realKeys(view).map(key => stored.get(key)?.filter(tool => inViewKey(view, key, tool)).length),
        launches.filter(({ launch }) => selectedView(launch)?.view === view.name).map(l => l.who),
      ),
    )
    io.print([...lines, ...unread.map(u => `not read: ${u}`)].join('\n'))
    return 0
  }

  const entries = entryFindings(config, launches)
  const found = viewFindings(
    config,
    views.filter(view => name === undefined || view.name === name),
    stored,
  )
  const faults = viewToolFaults(
    config,
    io.home,
    views.flatMap(view => (name === undefined || view.name === name ? [view.name] : [])),
  )
  const problems = [...entries.problems, ...found.problems, ...faults]
  const unchecked = [...unread, ...unjudged, ...entries.unchecked, ...found.unchecked]
  const counts = [
    'no problem found',
    ...(unchecked.length > 0 ? [`${counted(unchecked.length, 'thing')} not checked`] : []),
    ...(found.warnings.length > 0 ? [counted(found.warnings.length, 'warning')] : []),
  ]
  io.print(
    [
      ...problems,
      ...found.warnings,
      ...unchecked.map(u => `not checked: ${u}`),
      ...(problems.length === 0 ? [`${file}: ${counts.join(', ')}`] : []),
    ].join('\n'),
  )
  return problems.length === 0 ? 0 : 1
}
