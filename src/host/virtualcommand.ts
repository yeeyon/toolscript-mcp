// `toolscript-mcp virtual list` and `virtual check [name]` (issue #203). They read the whole config, the stored tool lists and
// the client files. They start no server, connect to none and write nothing.

import { parseArgs } from 'node:util'
import { configPath, type ServerKey } from '../core/config.ts'
import { oldPin } from '../core/onboardtasks.ts'
import { errorText } from '../core/protocol.ts'
import { selectedView, viewLines, viewWarnings, VIRTUAL_SINCE, VIRTUAL_USAGE } from '../core/virtualcommand.ts'
import type { CheckIo } from './diagnose.ts'
import { clientLaunches } from './onboardtasks.ts'
import { loadConfig } from './start.ts'
import { loadToolsCache, toolsKey } from './toolscache.ts'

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
  if (views.length === 0) {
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
  const launches = await clientLaunches({
    root: process.cwd(),
    file,
    env: io.env,
    platform: io.platform,
    home: io.home,
  })

  if (sub === 'list') {
    const lines = views.flatMap(view => {
      const counts = [...view.servers].map(key => stored.get(key)?.length)
      const tools = counts.every((n): n is number => n !== undefined) ? counts.reduce((a, b) => a + b, 0) : undefined
      const users = launches.filter(({ launch }) => selectedView(launch)?.view === view.name).map(l => l.who)
      return viewLines(view, view.description, tools, users)
    })
    io.print(lines.join('\n'))
    return 0
  }

  // A config that loaded has no fault that a start refuses. An older version refuses the whole file, whatever it selects.
  const problems = launches.flatMap(({ launch, who }) => {
    const spec = oldPin(launch.command, launch.args, VIRTUAL_SINCE)
    return spec === undefined
      ? []
      : [
          `${who} runs toolscript-mcp@${spec}, which refuses a config with "virtual". Change it to ${VIRTUAL_SINCE} or later, or to no version`,
        ]
  })
  const warnings = views
    .filter(view => name === undefined || view.name === name)
    .flatMap(view => viewWarnings(view, config, key => stored.get(key)).map(w => `warning: ${view.name}: ${w}`))
  io.print([...problems, ...warnings, ...(problems.length === 0 ? [`${file}: no problem`] : [])].join('\n'))
  return problems.length === 0 ? 0 : 1
}
