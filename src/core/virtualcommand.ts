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

/** A word that starts toolscript-mcp: the package, with or without a version, or a path through a folder of its name. */
const OURS = /(?:^|[\\/])toolscript-mcp(?:@[^\\/]*)?(?:$|[\\/])/

export type ClientEntry = {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** What a client entry that starts toolscript-mcp selects: `--virtual`, else its variable. Undefined for another entry. */
export const selectedView = ({ command, args, env }: ClientEntry): { readonly view?: string } | undefined => {
  // `cmd /c` and `sh -c` hold the whole command line in one argument.
  const words = [command, ...args].flatMap(a => a.split(/\s+/)).map(w => w.replace(/^["']+|["']+$/g, ''))
  if (!words.some(w => OURS.test(w))) return undefined
  const at = words.findIndex(w => w === '--virtual' || w.startsWith('--virtual='))
  const flag = at < 0 ? undefined : words[at] === '--virtual' ? words[at + 1] : words[at]!.slice('--virtual='.length)
  return { view: flag ?? env.TOOLSCRIPT_VIRTUAL }
}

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

const counted = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** The lines of one view of `virtual list`. `tools`: undefined when a server of the view has no stored tool list. */
export const viewLines = (
  view: Virtual,
  description: string | undefined,
  tools: number | undefined,
  entries: readonly string[],
): string[] => [
  [
    view.name,
    counted(view.servers.size, 'server'),
    tools === undefined ? '? tools' : counted(tools, 'tool'),
    ...(description ? [printableText(description)] : []),
  ].join('  '),
  ...entries.map(entry => `  - used by ${entry}`),
]
