// Where toolscript-mcp keeps its files: the folder .toolscript-mcp in HOME
// (the person's) and in the project root. Every path into it is made here, so
// the loaders and the hint-file guard always name the same folders.
// tests/code.check.mjs fails when another file in src/core types one out.

/** The server key of toolscript-mcp in a client config. Here, a leaf, so `config.ts` needs no import of `tools.ts`. */
export const SERVER_NAME = 'toolscript'

const APP = '.toolscript-mcp'
const HINTS = 'hints'
const FUNCTIONS = 'functions'
const LEARNED = 'learned'
const OAUTH = 'oauth'
const BROKER = 'broker'
const LOCKS = 'locks'
const CHILD_GUARD = 'guard'

/**
 * An absolute path with empty, `.` and `..` parts resolved. A Windows path
 * with a drive (`C:\Users\u` or `C:/Users/u`) keeps its drive and comes back
 * with forward slashes.
 */
export const normalizePath = (path: string): string => {
  const drive = /^[A-Za-z]:(?=[\\/]|$)/.exec(path)?.[0]
  const rest = drive === undefined ? path : path.slice(drive.length).replaceAll('\\', '/')
  const parts: string[] = []
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `${drive ?? ''}/${parts.join('/')}`
}

/**
 * A path in toolscript-mcp's folder under `root`: HOME or the project root. It
 * is normalized, as isUnder needs: HOME can end in a slash or hold a double one.
 */
export const appPath = (root: string, ...parts: string[]): string => normalizePath([root, APP, ...parts].join('/'))

/** The hint folder under HOME or the project root. */
export const hintsFolder = (root: string): string => appPath(root, HINTS)

/** The folder of the proposals of hints under HOME: `add_hint` writes only here, and `toolscript-mcp hints` reads it. */
export const pendingHintsFolder = (home: string): string => appPath(home, HINTS, 'pending')

/** The lock file of `toolscript-mcp hints approve|discard --apply`: one of them changes the hint folder at a time. */
export const hintsLockFile = (home: string): string => appPath(home, 'hints.lock')

/** The folder of the session folders of `saveFile` under HOME. */
export const filesFolder = (home: string): string => appPath(home, 'files')

/** The saved-function folder under HOME. */
export const functionsFolder = (home: string): string => appPath(home, FUNCTIONS)

/** The run log under HOME, and the one old file that rotation keeps. */
export const runLogFile = (home: string): string => appPath(home, 'runs.jsonl')
export const oldRunLogFile = (home: string): string => appPath(home, 'runs.1.jsonl')

/** The checkpoint of `toolscript-mcp onboard` under HOME (issue #216). */
export const onboardFile = (home: string): string => appPath(home, 'onboard.json')

/** The manifest of `toolscript-mcp skills export` under HOME: the skill files that it wrote, with their SHA-256. */
export const skillsExportFile = (home: string): string => appPath(home, 'skills-export.json')

/** The folder of the OAuth stores under HOME. */
export const oauthFolder = (home: string): string => appPath(home, OAUTH)

/**
 * The OAuth store of one HTTP server under HOME. `urlHash` is a hash of its URL, so a changed URL never gets the
 * tokens of the old one. A server key holds only letters, digits, `-` and `_`, so it is a safe file name.
 */
export const oauthFile = (home: string, key: string, urlHash: string): string =>
  `${oauthFolder(home)}/${key}-${urlHash}.json`

/**
 * The folder of the learned files under HOME: the result shapes and the tool lists of lazy servers. They are alone in it,
 * so the guard on the folder covers nothing else.
 */
export const shapesFolder = (home: string): string => appPath(home, LEARNED)

/** The learned result shapes under HOME: what `search_tools` shows as `returned earlier`, kept across sessions. */
export const shapesFile = (home: string): string => `${shapesFolder(home)}/shapes.json`

/**
 * The last `tools/list` of each lazy server under HOME (issue #63, slice 5), keyed by a hash of its launch. It is for
 * display only: `search_tools` shows a server that is asleep with it, and no check reads it.
 */
export const toolsFile = (home: string): string => `${shapesFolder(home)}/tools.json`

/**
 * The saved `gain` history under HOME (issue #359): the days of the runs that left the run log.
 */
export const gainFile = (home: string): string => `${shapesFolder(home)}/gain.json`

/**
 * The name that `takeLock` takes for the lock of the gain history: the lock file is `gain.lock` beside the run log, so a
 * rotation of a log with no old file makes no `learned` folder. A fold and `gain --reset` take it.
 */
export const gainLockName = (home: string): string => appPath(home, 'gain')

/** The lock file that `takeLock` makes for `gainLockName`: it adds `.lock`. */
export const gainLockFile = (home: string): string => `${gainLockName(home)}.lock`

/**
 * The folder of the shared-server broker under HOME (issue #63): its key file, its log and, outside Windows, its
 * socket. The key file is alone in it with them, so a guard on the folder covers nothing else.
 */
export const brokerFolder = (home: string): string => appPath(home, BROKER)

/**
 * The folder of the lock files of the Workspace editing tools under HOME (issue #144): one `<hash>.lock` for each file
 * that a change holds. They are alone in it, so the guard on the folder covers nothing else.
 */
export const locksFolder = (home: string): string => appPath(home, LOCKS)

/**
 * The folder of the compiled Windows child guard under HOME (`runtime/child-guard.cs`): one program for each hash of its
 * source. A program that a nested call could replace would run with the rights of the person, so the guard covers it.
 */
export const childGuardFolder = (home: string): string => appPath(home, CHILD_GUARD)

/**
 * The text that names a guarded folder in any root: `.toolscript-mcp/hints` and the four others, never the bare
 * `.toolscript-mcp`, which also holds `files/`, the run log and the config. `src/core/guard.ts` looks for them in
 * the text of a call, where `~`, `$HOME` or a relative path hides the root.
 */
export const GUARD_MARKERS: readonly string[] = [HINTS, FUNCTIONS, LEARNED, OAUTH, BROKER, LOCKS, CHILD_GUARD].map(
  name => `${APP}/${name}`,
)

/**
 * The folders whose files steer the model, or hold its secrets, as written: the person's and the
 * project's hints (the project's even while projectHints is off, so none can
 * be planted to load later), the person's saved functions, the person's
 * learned shapes and the person's OAuth stores. A nested call may not name them
 * (`src/core/guard.ts`). An empty root has none.
 * The plugin's own folder holds its code and its bundled hints: it is guarded
 * where Claude Code installed it, under HOME. A folder loaded with --plugin-dir
 * is the person's own checkout, which they edit.
 */
export const guardedDirs = (home: string, project: string, pluginRoot = ''): string[] => {
  const plugin = normalizePath(pluginRoot)
  const plugins = normalizePath(`${home}/.claude/plugins`)
  return [
    ...(home
      ? [
          hintsFolder(home),
          functionsFolder(home),
          shapesFolder(home),
          oauthFolder(home),
          brokerFolder(home),
          locksFolder(home),
          childGuardFolder(home),
        ]
      : []),
    ...(project ? [hintsFolder(project)] : []),
    ...(home && plugin.startsWith(`${plugins}/`) ? [plugin] : []),
  ]
}
