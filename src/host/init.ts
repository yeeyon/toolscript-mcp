// `toolscript-mcp init`: reads the MCP servers of the clients, writes the
// toolscript-mcp config with mode 0600 and prints what to change in each
// client. It never writes a client file. It prints to stderr, as the server
// does: the text is for a person, and the config file is the output.

import fs from 'node:fs'
import { sameId } from './fileid.ts'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { configPath, SECRET_NAMES, SECRET_PARTS, SECRET_WORD_LENGTH, type Env, type Launch } from '../core/config.ts'
import {
  addedConfigText,
  addNames,
  addReport,
  approvals,
  clientFiles,
  configText,
  importServers,
  initReport,
  listReport,
  mainCheckoutOf,
  NO_CONFIG,
  oldConfigReport,
  parseOldConfig,
  planAdd,
  scopedFiles,
  scopedServers,
  settingsFiles,
  sourceName,
  type ClientFile,
  type ClientRead,
  type ProjectFolders,
} from '../core/init.ts'
import { errorText } from '../core/protocol.ts'
import { mayOpen } from './netpath.ts'
import { readCodexClient } from './codex.ts'
import { writeConfig } from './configfile.ts'

export const INIT_USAGE = [
  'usage: toolscript-mcp init [--config <path>] [--force] [--dry-run] [--help]',
  '       toolscript-mcp init --list [--project <dir>] [--config <path>]',
  '       toolscript-mcp init --add <name>[,<name>...] [--from <client>[:<scope>]] [--unapproved] [--project <dir>] [--config <path>]',
].join('\n')

const list = (words: readonly string[]) => `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`

/** What the dry run shows as `***`: the rules of hideUrlSecrets and hideArgSecrets. */
const HIDDEN = [
  'These show as ***:',
  '- the values of env and headers',
  '- in a URL: the user and password, each query value or part, each ;name=value path value, the fragment, and each path segment that is a long word',
  `- the value of a name that holds ${list(SECRET_NAMES)}, or the part ${list(SECRET_PARTS)}: --name value, --name=value, --name= value, NAME=value, Name: value, Server=db;Password=value`,
  '- in a JSON argument: each value under a key with such a name, also nested, except a label such as name or user, and the secrets in the other strings',
  '- the value after -t or -p, unless it is a number, a port such as 8080:80, a path or an @scope package',
  '- the password of user:password after -u, --user or --proxy-user, unless a side is a number or both sides are the same, as in a docker user and group',
  '- after -H, the value of a header with such a name, and the secrets in other header values',
  '- the word after Bearer or Basic',
  `- a long word: ${SECRET_WORD_LENGTH} or more letters, digits, _ and - with letters and digits, or with upper and lower case also . / + = : ~ %, when it does not start as a path`,
  'An argument of several words, such as a sh -c script, gets these rules word by word.',
  'Other arguments show as they are. If one of them holds a secret, do not share this output.',
]

type FileRead = { kind: 'text'; text: string } | { kind: 'missing' } | { kind: 'unreadable'; error: string }

/**
 * A file of a client, read only when it is a regular file. `.mcp.json` comes from each folder up to the root, and a
 * FIFO there blocks a plain read: the open does not wait, and the check runs on the open file.
 *
 * `projectStart`: the start folder, given for a file that comes with a repository. On Windows such a file is then not
 * opened when it, or a link on its way, leads to a computer other than that of the start folder (netpath.ts): a person who
 * works on a share chose that one computer. The files of the person's home can be on a share for good reason.
 */
const readRegular = async (file: string, projectStart?: string): Promise<FileRead> => {
  if (projectStart !== undefined && process.platform === 'win32' && !mayOpen(projectStart, file))
    return { kind: 'unreadable', error: 'it leads to another computer, which is not contacted' }
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
    if (!(await handle.stat()).isFile()) return { kind: 'unreadable', error: 'not a regular file' }
    return { kind: 'text', text: await handle.readFile('utf8') }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unreadable', error: errorText(err) }
  } finally {
    await handle?.close()
  }
}

/** A client file, read in the way of its client: Codex goes through its CLI first. `start`: the folder of the session. */
export const readClient = async (file: ClientFile, env: Env, home: string, start: string): Promise<ClientRead> => {
  if (file.client === 'codex') return readCodexClient(file, env, home, start, readRegular)
  const at = { ...file, path: path.resolve(file.path) }
  return { ...at, ...(await readRegular(at.path, at.scope === 'project' ? start : undefined)) }
}

/** The text of a settings file, or undefined when init cannot read it. */
const settingsText = async (file: string, projectStart?: string): Promise<string | undefined> => {
  const read = await readRegular(path.resolve(file), projectStart)
  return read.kind === 'text' ? read.text : undefined
}

/** The bytes of `file`, or undefined when there is no such file. */
const readIfAny = (file: string): Promise<Buffer | undefined> =>
  fs.promises.readFile(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined
    throw err
  })

type Options = {
  config?: string
  force?: boolean
  'dry-run'?: boolean
  list?: boolean
  add?: string[]
  from?: string
  unapproved?: boolean
  project?: string
  help?: boolean
}

const misuseOf = (o: Options): string | undefined => {
  const pick = o.list === true || o.add !== undefined
  if (o.list && o.add) return '--list and --add do not go together.'
  if (pick && (o.force || o['dry-run'])) return '--force and --dry-run do not go with --list or --add.'
  if (o.from !== undefined && !o.add) return '--from goes only with --add.'
  if (o.unapproved && !o.add) return '--unapproved goes only with --add.'
  if (o.project !== undefined && !pick) return '--project goes only with --list or --add.'
  return undefined
}

/** `start` and each parent folder up to the root. */
const upFrom = (start: string): string[] =>
  path.dirname(start) === start ? [start] : [start, ...upFrom(path.dirname(start))]

/**
 * The folders of Claude Code for a session started in `start`. The nearest folder up with `.git` decides the local
 * scope, and Claude Code 2.1 reads the `.mcp.json` of every folder up from `start`.
 */
export const projectFolders = async (start: string): Promise<ProjectFolders> => {
  const shared = upFrom(start)
  for (const dir of shared) {
    const dotGit = path.join(dir, '.git')
    // A marker that leads to another computer is one, and is not opened.
    if (process.platform === 'win32' && !mayOpen(start, dotGit)) return { start, local: dir, shared }
    // Open first. A directory can fail to open on Windows, and a FIFO must not wait for a writer.
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants
    const handle = await fs.promises
      .open(dotGit, O_RDONLY | (O_NONBLOCK ?? 0) | (O_NOFOLLOW ?? 0))
      .catch(() => undefined)
    if (!handle) {
      // Preserve the local scope for a directory or unreadable marker. Never reopen it by name.
      const entry = await fs.promises.lstat(dotGit).catch(() => undefined)
      if (entry?.isDirectory() || entry?.isFile()) return { start, local: dir, shared }
      continue
    }
    let main: string | undefined
    try {
      const stat = await handle.stat({ bigint: true })
      if (O_NOFOLLOW === undefined) {
        const entry = await fs.promises.lstat(dotGit, { bigint: true })
        if (entry.isSymbolicLink() || stat.ino === 0n || !sameId(stat, entry)) continue
      }
      if (stat.isDirectory()) return { start, local: dir, shared }
      if (!stat.isFile()) continue
      // Git writes a single short line. Ignore a truncated marker or one that grew during the read.
      if (stat.size <= 65536n) {
        const buf = Buffer.alloc(Number(stat.size) + 1)
        const { bytesRead } = await handle.read(buf)
        if (bytesRead === Number(stat.size)) main = mainCheckoutOf(buf.toString('utf8', 0, bytesRead))
      }
    } catch {
      // An unreadable marker still sets the local scope to this folder.
    } finally {
      await handle.close()
    }
    return { start, local: main === undefined ? dir : path.resolve(dir, main), shared }
  }
  return { start, local: start, shared }
}

/** `--list` and `--add`: the servers of every client file and Claude Code scope against the config in `file`. */
const pick = async (
  options: Options,
  file: string,
  env: Env,
  platform: string,
  home: string,
  print: (text: string) => void,
  launch: Launch,
): Promise<number> => {
  const project = await projectFolders(path.resolve(options.project ?? process.cwd()))
  const reads = await Promise.all(
    scopedFiles(env, platform, home, project).map(f => readClient(f, env, home, project.start)),
  )
  const settings = settingsFiles(env, home, project.start)
  const local = reads.find(r => r.scope === 'local')
  const approval = approvals(
    {
      claudeJson: local?.kind === 'text' ? local.text : undefined,
      user: await settingsText(settings.user),
      shared: await settingsText(settings.shared, project.start),
      local: await settingsText(settings.local, project.start),
    },
    project,
    platform,
  )
  const files = scopedServers(reads, platform, project.start, approval)
  const sources = [...new Set(files.flatMap(f => [f.file.client, sourceName(f.file)]))]
  if (options.from !== undefined && !sources.includes(options.from)) {
    print(`--from takes one of ${list(sources)}.\n${INIT_USAGE}`)
    return 2
  }
  let old: Buffer | undefined
  try {
    old = await readIfAny(file)
  } catch (err) {
    print(`cannot read ${file}: ${errorText(err)}`)
    return 1
  }
  const parsed = old === undefined ? undefined : parseOldConfig(old.toString('utf8'))
  if (parsed !== undefined && !parsed.ok) {
    print(`${file} is not a valid config: ${parsed.why}. init did not change it.`)
    return 1
  }
  const config = parsed?.config
  if (options.list) {
    print(listReport(files, config ?? NO_CONFIG, { start: project.start, configFile: file, platform, launch }))
    return 0
  }
  const names = addNames(options.add ?? [])
  if (names.some(n => n === '')) {
    print(`--add takes server names, separated by commas.\n${INIT_USAGE}`)
    return 2
  }
  const plan = planAdd(files, names, config ?? NO_CONFIG, {
    from: options.from,
    unapproved: options.unapproved === true,
  })
  if (!plan.ok) {
    print([...plan.errors, `init did not change ${file}.`].join('\n'))
    return 1
  }
  const bak = `${file}.bak`
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    if (old !== undefined) await writeConfig(bak, old, true)
    await writeConfig(file, addedConfigText(config, plan.added), old !== undefined)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      print(`${file} appeared while init ran. init did not change it. Run init --add again.`)
      return 1
    }
    print(`cannot write ${file}: ${errorText(err)}`)
    return 1
  }
  const mode = platform === 'win32' ? '' : ' (mode 0600)'
  const kept = old === undefined ? [] : [`${bak} holds the old config${mode}.`]
  print([`Wrote ${file}.`, ...kept, '', ...addReport(plan.added, file, platform, launch)].join('\n'))
  return 0
}

/** Runs init with these arguments and returns the exit code. `home` and `env` name every file it reads. */
export const runInit = async (
  args: readonly string[],
  env: Env,
  platform: string,
  home: string,
  print: (text: string) => void,
  launch: Launch,
): Promise<number> => {
  let options: Options
  try {
    options = parseArgs({
      args: [...args],
      options: {
        config: { type: 'string' },
        force: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        list: { type: 'boolean' },
        add: { type: 'string', multiple: true },
        from: { type: 'string' },
        unapproved: { type: 'boolean' },
        project: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values
  } catch (err) {
    print(`${errorText(err)}\n${INIT_USAGE}`)
    return 2
  }
  if (options.help) {
    print(INIT_USAGE)
    return 0
  }
  const misuse = misuseOf(options)
  if (misuse !== undefined) {
    print(`${misuse}\n${INIT_USAGE}`)
    return 2
  }
  const file = path.resolve(configPath(options.config, env, platform, home))
  if (options.list || options.add) return pick(options, file, env, platform, home, print, launch)
  const start = path.resolve(process.cwd())
  const imported = importServers(
    await Promise.all(clientFiles(env, platform, home).map(f => readClient(f, env, home, start))),
    platform,
  )
  const report = initReport(imported, file, platform, launch)
  if (imported.servers.size === 0) {
    print(report)
    return 1
  }

  const bak = `${file}.bak`
  let old: Buffer | undefined
  try {
    old = options.force ? await readIfAny(file) : undefined
  } catch (err) {
    print(`cannot read ${file}: ${errorText(err)}`)
    return 1
  }
  const oldReport =
    old === undefined ? [] : oldConfigReport(old.toString('utf8'), imported.servers, bak, imported.policy)

  if (options['dry-run']) {
    const existing =
      old !== undefined
        ? [`${file} exists. init would replace it and keep the old file as ${bak}.`, ...oldReport]
        : !options.force && fs.existsSync(file)
          ? [`${file} exists, so init refuses to replace it without --force.`]
          : []
    print(
      [
        `Dry run: init writes nothing. It would write this config to ${file}.`,
        ...existing,
        ...HIDDEN,
        '',
        configText(imported.servers, true, imported.policy),
        report,
      ].join('\n'),
    )
    return 0
  }

  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    if (old !== undefined) await writeConfig(bak, old, true)
    await writeConfig(file, configText(imported.servers, false, imported.policy), options.force === true)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      print(`${file} exists. init did not change it. To replace it, run init again with --force.`)
      return 1
    }
    print(`cannot write ${file}: ${errorText(err)}`)
    return 1
  }
  // Windows does not apply the mode.
  const mode = platform === 'win32' ? '' : ' (mode 0600)'
  const kept = old === undefined ? [] : [`${bak} holds the old config${mode}.`, ...oldReport]
  print([`Wrote ${file}.`, ...kept, '', report].join('\n'))
  return 0
}
