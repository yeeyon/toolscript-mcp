// The pure parts of `toolscript-mcp virtual list|check` (issue #203): which view a client entry selects, which tools of a view
// get a warning, and the printed lines. Every name, word and description here is untrusted text.

import type { Config, ServerKey } from './config.ts'
import { printableText } from './policy.ts'
import type { Virtual } from './virtual.ts'
import { WORKSPACE_KEY } from './workspace.ts'

export const VIRTUAL_USAGE =
  'usage: toolscript-mcp virtual list [--config <path>]\n       toolscript-mcp virtual check [<name>] [--config <path>]'

/** The first version that takes the key `virtual` in a config. An older one refuses the whole file. */
export const VIRTUAL_SINCE = '1.1.7'

// A word that starts toolscript-mcp: the package, with or without a version, a shim of npm, or a path through its folder.
const OURS = /(?:^|[\\/=])toolscript-mcp(?:\.(?:cmd|ps1|exe))?(?:@[^\\/]*)?(?:$|[\\/])/i

export type ClientEntry = {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

// `cmd /c` and `sh -c` hold the whole command line in one argument.
const wordsOf = (command: string, args: readonly string[]): string[] =>
  [command, ...args].flatMap(a => a.split(/\s+/)).map(w => w.replace(/^["']+|["']+$/g, ''))

export const isToolscriptEntry = ({ command, args }: Pick<ClientEntry, 'command' | 'args'>): boolean =>
  wordsOf(command, args).some(w => OURS.test(w))

/**
 * What a client entry that starts toolscript-mcp selects: `--virtual`, else its variable. `twice`: it gives the flag more
 * than one time, which a start refuses. Undefined for another entry.
 */
export const selectedView = (entry: ClientEntry): { readonly view?: string; readonly twice?: true } | undefined => {
  if (!isToolscriptEntry(entry)) return undefined
  const words = wordsOf(entry.command, entry.args)
  const flags = words.flatMap((w, at) =>
    w === '--virtual' ? [words[at + 1] ?? ''] : w.startsWith('--virtual=') ? [w.slice('--virtual='.length)] : [],
  )
  return flags.length > 1 ? { twice: true } : { view: flags[0] ?? entry.env.TOOLSCRIPT_VIRTUAL }
}

const SHIM = /(?:^|[\\/])toolscript-mcp(?:\.(?:cmd|ps1|exe))?$/i
const MAIN = /^(.*[\\/]toolscript-mcp)[\\/]dist[\\/]host[\\/]main\.js$/i
const ABSOLUTE = /^(?:[\\/]|[A-Za-z]:[\\/])/

/**
 * The folders where the copy of toolscript-mcp that an entry runs can be, when it names no version: the package of a path
 * to its main.js, or of a shim of npm. Empty: it runs an installed copy that cannot be told. Undefined: it runs no
 * installed copy, as `npx toolscript-mcp`.
 */
export const installedCopies = ({
  command,
  args,
}: Pick<ClientEntry, 'command' | 'args'>): readonly string[] | undefined => {
  const words = wordsOf(command, args)
  for (const word of words) {
    const main = MAIN.exec(word)?.[1]
    if (main !== undefined) return ABSOLUTE.test(word) ? [main] : []
  }
  // The word that runs: the command, or the first word of a command line of a shell.
  const shell = words.findIndex(w => w === '/c' || w === '-c')
  const run = shell < 0 ? words[0]! : (words[shell + 1] ?? '')
  if (!SHIM.test(run)) return undefined
  if (!ABSOLUTE.test(run)) return []
  const dir = run.replace(SHIM, '')
  return ['node_modules', '../node_modules', '..', '../lib/node_modules'].map(up =>
    up === '..' ? `${dir}/../toolscript-mcp` : `${dir}/${up}/toolscript-mcp`,
  )
}

/** A UNC or device path: `\\host\...`, `//host/...`, `\\?\...`, `\\.\...`. Only its text may be compared. */
export const isNetworkPath = (file: string): boolean => /^[\\/]{2}|^\\\?\?\\/.test(file)

// Whole names only: a part such as `fetch` in `fetch_issue` says nothing of what the tool reaches.
const SHELL_OR_HTTP =
  /^(?:bash|shell|powershell|pwsh|cmd|terminal|exec|execute_command|run_command|run_shell_command|run_terminal_command|start_process|curl|fetch|fetch_url|web_fetch|http_request)$/i

/**
 * What in a view can reach past its own servers: a bridge, a task of the built-in Workspace, and a tool with the name of a
 * shell or an HTTP request. `toolsOf` gives the stored names of a server, so a server with no stored list shows none.
 */
export const viewWarnings = (
  view: Virtual,
  config: Config,
  toolsOf: (key: ServerKey) => readonly string[] | undefined,
): string[] =>
  [...view.servers].flatMap(key => {
    if (config.bridges.has(key))
      return [`it holds the bridge ${key}, whose tools run shell commands and write files with your rights`]
    if (key === WORKSPACE_KEY)
      return config.workspace?.roots.some(root => (root.tasks?.length ?? 0) > 0)
        ? ['it holds the Workspace tasks (run_task), which run project code with your rights']
        : []
    const risky = (toolsOf(key) ?? []).filter(name => SHELL_OR_HTTP.test(name))
    return risky.length === 0
      ? []
      : [`${key} has tools that run a shell command or send any request: ${risky.map(printableText).join(', ')}`]
  })

export const counted = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** The lines of one view of `virtual list`. `counts`: the tools of each server, undefined with no stored tool list. */
export const viewLines = (
  view: Virtual,
  counts: readonly (number | undefined)[],
  entries: readonly string[],
): string[] => {
  const known = counts.filter(n => n !== undefined)
  const missing = counts.length - known.length
  const tools =
    known.length === 0
      ? 'tools not counted'
      : counted(
          known.reduce((a, b) => a + b, 0),
          'tool',
        ) + (missing > 0 ? `, ${counted(missing, 'server')} not counted` : '')
  return [
    [
      view.name,
      counted(view.servers.size, 'server'),
      tools,
      ...(view.description ? [printableText(view.description)] : []),
    ].join('  '),
    ...entries.map(entry => `  - used by ${entry}`),
  ]
}
