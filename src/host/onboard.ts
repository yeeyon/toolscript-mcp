// `toolscript-mcp onboard` (issue #216, P0): the state of the setup, one next step, and a check that the restart worked. It
// changes one file only, the checkpoint (`~/.toolscript-mcp/onboard.json`), and the lock files that guard it while it is replaced
// or removed (`onboard.json.lock` and its `.claim` files, which only exist for a moment); every other change is a ready command of an existing
// command that it prints. It starts no server and no child. It prints to stderr, as `init` and `runs` do: fixed words, server
// keys, a scope, the path of the config and counts, never an env or header value, an argument, a URL path, a token, a tool
// result or text of a client file or of a server.

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { commandStart } from '../core/commands.ts'
import { configPath, serverKey } from '../core/config.ts'
import { NO_FILE, registeredToolscript, scopedFiles, scopedServers } from '../core/init.ts'
import {
  advance,
  CHECKPOINT_MAX,
  checkpointText,
  newCheckpoint,
  missLines,
  ONBOARD_USAGE,
  parseCheckpoint,
  planOnboard,
  readyLine,
  UNVERIFIED_LINE,
  verifyRuns,
  type Checkpoint,
  type Found,
  type OnboardState,
  type OnboardScope,
} from '../core/onboard.ts'
import { onboardFile } from '../core/paths.ts'
import { errorText } from '../core/protocol.ts'
import { writeConfig } from './configfile.ts'
import { readRunLog, type CheckIo } from './diagnose.ts'
import { dropLock, takeLock } from './oauthlock.ts'
import { projectFolders, readClient } from './init.ts'
import { runOnboardTasks } from './onboardtasks.ts'
import { loadConfig } from './start.ts'

export { ONBOARD_USAGE }

/** What the demo server's first task answers (demo/data.mjs: tests/onboard.test.ts keeps the two equal). */
export const DEMO_COUNTS = 'ada 7, bruno 6, chen 5, dara 4, emil 3, farah 1'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/** Bind the stamp to the file and bytes loaded at startup, never to a second read of a changing file. */
export const pendingAttempt = (home: string, file: string, configText: string): string | undefined => {
  // One open and at most the cap and one byte read from it: no stat before the read, so the file cannot change between them.
  let fd: number | undefined
  try {
    fd = fs.openSync(onboardFile(home), 'r')
    const buffer = Buffer.alloc(CHECKPOINT_MAX + 1)
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0)
    if (read > CHECKPOINT_MAX) return undefined
    const cp = parseCheckpoint(buffer.subarray(0, read).toString('utf8'))
    return cp?.state === 'configured' && cp.config === path.resolve(file) && cp.configHash === digest(configText)
      ? cp.attempt
      : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

type Read = { readonly cp?: Checkpoint; readonly bad?: string }

/** The checkpoint, or none. A file that is larger than the cap, or is not a checkpoint, is none plus one line. */
const readCheckpoint = async (home: string): Promise<Read> => {
  const file = onboardFile(home)
  let handle: fs.promises.FileHandle | undefined
  try {
    // One open and at most the cap and one byte read from it, as in `pendingAttempt`.
    handle = await fs.promises.open(file, 'r')
    const buffer = Buffer.alloc(CHECKPOINT_MAX + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > CHECKPOINT_MAX)
      return { bad: 'the checkpoint is larger than 4 KiB, so onboard ignores it. onboard replaces it.' }
    const cp = parseCheckpoint(buffer.subarray(0, bytesRead).toString('utf8'))
    return cp === undefined
      ? { bad: 'the checkpoint is not valid, so onboard ignores it. onboard replaces it.' }
      : { cp }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return {}
    return { bad: 'cannot read the checkpoint: ' + code + '. onboard replaces it.' }
  } finally {
    await handle?.close().catch(() => {})
  }
}

const writeCheckpoint = async (home: string, cp: Checkpoint, replace: boolean): Promise<void> => {
  const file = onboardFile(home)
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  } catch (err) {
    // Not the code of the error: an EEXIST here (the folder is a file) would be read as "the checkpoint exists".
    throw new Error('cannot make the folder of the checkpoint: ' + (err as NodeJS.ErrnoException).code)
  }
  // Windows refuses a rename onto a file that another process has open for a moment: a replace tries again a few times.
  for (let attempt = 1; ; attempt++) {
    try {
      return await writeConfig(file, checkpointText(cp), replace)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (!replace || attempt >= 20 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err
      await new Promise(resolve => setTimeout(resolve, 20 + attempt * 10))
    }
  }
}

const LOCK_WAIT_MS = 20_000
// The locked section is a read and a write or a remove: about 3 s at worst (the retry loop of `writeCheckpoint` sleeps about 2.3 s,
// plus the I/O), so 8 s is about 3 times that and a waiter never takes over a live holder. It is below the wait, so a lock left by a
// killed holder (or a reused pid) is taken over within one wait. The wait is long because 20 runs at once have no fairness.
const LOCK_STALE_MS = 8_000

/** Runs `fn` under the lock file of the checkpoint. */
const withLock = async <T>(home: string, fn: () => Promise<T>): Promise<T> => {
  const held = await takeLock(onboardFile(home), Date.now() + LOCK_WAIT_MS, LOCK_STALE_MS, undefined, 'onboard stops.')
  if (held === 'busy') throw new Error('another onboard holds the lock of the checkpoint')
  if (held === 'none') throw new Error('cannot make the lock of the checkpoint')
  try {
    return await fn()
  } finally {
    await dropLock(held)
  }
}

/**
 * Moves the checkpoint of `cp` to `to` and returns what is on disk after. Runs of one attempt each write from their own copy, so
 * the file is read again under the lock and a state that another run wrote is never lowered. A file of another attempt (after
 * a reset and a new onboard) is left as it is, and a missing file (a reset in between) stays missing: it is undefined here. Only a
 * bad file is written over, so this never races the exclusive create of `ensureCheckpoint`.
 */
export const advanceCheckpoint = (
  home: string,
  cp: Checkpoint,
  to: OnboardState,
  fields: Parameters<typeof advance>[2],
): Promise<Checkpoint | undefined> =>
  withLock(home, async () => {
    const seen = await readCheckpoint(home)
    if (seen.cp === undefined && seen.bad === undefined) return undefined
    if (seen.cp !== undefined && seen.cp.attempt !== cp.attempt) return seen.cp
    const base = seen.cp ?? cp
    const next = advance(base, to, fields, new Date())
    if (next !== base || seen.cp === undefined) await writeCheckpoint(home, next, true)
    return next
  })

/** True when what `advanceCheckpoint` returned is the ready state of the attempt `cp`, not a missing file or another attempt. */
export const markedReady = (written: Checkpoint | undefined, cp: Checkpoint): boolean =>
  written !== undefined && written.attempt === cp.attempt && written.state === 'ready'

/**
 * The checkpoint of the attempt: `fresh` when this call made it, else the one that another onboard made first. The create is
 * exclusive, so one attempt wins. Replace a bad checkpoint by rename under the lock. Removing it first would let a
 * concurrent exclusive create win while the lock holder is still repairing it. Recheck under the lock in case another
 * run already repaired or reset it. Tests can start a second run at `beforeReplace`.
 */
export const ensureCheckpoint = async (
  home: string,
  fresh: Checkpoint,
  beforeReplace: () => Promise<void> = async () => {},
): Promise<Checkpoint> => {
  for (let round = 0; round < 5; round++) {
    try {
      await writeCheckpoint(home, fresh, false)
      return fresh
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    const seen = await readCheckpoint(home)
    if (seen.cp !== undefined) return seen.cp
    if (seen.bad === undefined) continue
    const repaired = await withLock(home, async () => {
      const current = await readCheckpoint(home)
      if (current.bad === undefined) return current.cp
      await beforeReplace()
      await writeCheckpoint(home, fresh, true)
      return fresh
    })
    if (repaired !== undefined) return repaired
  }
  throw new Error('the checkpoint keeps changing under onboard')
}

type Detected = Found & Pick<Checkpoint, 'configHash' | 'registrationHash'>

/** What Claude Code, the clients and the config say. It reads files and starts nothing. */
const detect = async (io: CheckIo, file: string): Promise<Detected> => {
  const loaded = loadConfig(file, io.env, io.platform)
  const config = loaded.ok ? 'ok' : loaded.missing ? 'missing' : 'invalid'
  const servers = loaded.ok ? [...loaded.config.servers.keys()] : []
  const project = await projectFolders(path.resolve(process.cwd()))
  const reads = await Promise.all(
    scopedFiles(io.env, io.platform, io.home, project).map(f => readClient(f, io.env, io.home, project.start)),
  )
  // Whether Claude Code runs a project entry does not matter here: an entry of toolscript in the project scope stops onboarding.
  const files = scopedServers(reads, io.platform, project.start, () => 'approved')
  const problems: string[] = []
  const entries = new Set<OnboardScope>()
  const names = new Set<string>()
  const scopedNames = new Set<string>()
  for (const f of files) {
    const where = f.file.client + (f.file.scope === undefined ? '' : ' (' + f.file.scope + ' scope)')
    if (f.problem !== undefined && f.problem !== NO_FILE)
      problems.push(
        'a file of ' +
          where +
          ' cannot be read as a list of MCP servers. Fix or remove that file, then run onboard again.',
      )
    for (const c of f.candidates) {
      if (c.name === 'toolscript') {
        if (f.file.client === 'claude-code' && f.file.scope !== undefined) entries.add(f.file.scope)
      } else if (f.file.client === 'claude-code' && (f.file.scope === 'local' || f.file.scope === 'project'))
        scopedNames.add(c.name)
      else names.add(c.name)
    }
  }
  if (entries.has('project'))
    problems.push(
      'the entry "toolscript" is in the project scope of Claude Code, which each person must approve. Move it to the user scope with claude mcp remove and claude mcp add --scope user, then run onboard again.',
    )
  if (entries.size > 1)
    problems.push(
      'the name "toolscript" is in more than one scope of Claude Code (' +
        [...entries].join(', ') +
        '). Remove all but one, then run onboard again.',
    )
  let registrationHash: string | undefined
  if (entries.size === 1 && !entries.has('project')) {
    const read = reads.find(r => r.client === 'claude-code' && r.scope === [...entries][0])
    const launch = read && registeredToolscript(read, io.platform)
    if (read && launch) {
      const args = launch.args ?? []
      const flags = args.filter(a => a === '--config' || a.startsWith('--config='))
      const opt = flags[0]
      const flag = opt === '--config' ? args[args.indexOf(opt) + 1] : opt?.slice('--config='.length)
      const target = configPath(flag, { ...io.env, ...launch.env }, io.platform, io.home)
      if (flags.length <= 1 && (opt === undefined || flag) && path.resolve(target) === file) {
        registrationHash = digest(JSON.stringify([read.scope, read.path, read.project, launch]))
      }
    }
    if (registrationHash === undefined)
      problems.push(
        'The Claude Code entry for toolscript must start a local server with the selected config. Check its --config argument.',
      )
  }
  const known = new Set<string>(servers)
  const importable = [...names].filter(n => !known.has(n)).length
  const scoped = [...scopedNames].filter(n => !known.has(n) && !names.has(n)).length
  return {
    config,
    servers,
    entries: [...entries],
    importable,
    scoped,
    problems,
    ...(loaded.ok && { configHash: digest(loaded.text) }),
    ...(registrationHash && { registrationHash }),
  }
}

const demoPath = (platform: string): string | undefined => {
  const file = path.resolve(import.meta.dirname, '..', '..', 'demo', 'server.mjs')
  const shown = platform === 'win32' ? file.replaceAll('\\', '/') : file
  return /^(?:[A-Za-z]:)?\/[\w ().~/'@+-]*$/u.test(shown) ? '"' + shown + '"' : undefined
}

const options = {
  config: { type: 'string' },
  server: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const

/** Runs `onboard`, `onboard verify`, `onboard reset` or `onboard tasks` and returns the exit code. */
export const runOnboard = async (args: readonly string[], io: CheckIo): Promise<number> => {
  // `tasks` takes its own flags and reads no config and no checkpoint.
  if (args[0] === 'tasks') return runOnboardTasks(args.slice(1), io)
  let values: { config?: string; server?: string; help?: boolean }
  let positionals: string[]
  try {
    ;({ values, positionals } = parseArgs({ args: [...args], options, allowPositionals: true }))
  } catch (err) {
    io.print(errorText(err) + '\n' + ONBOARD_USAGE)
    return 2
  }
  if (values.help) {
    io.print(ONBOARD_USAGE)
    return 0
  }
  const sub = positionals[0]
  if (positionals.length > 1 || (sub !== undefined && sub !== 'verify' && sub !== 'reset')) {
    io.print('onboard takes verify or reset, nothing else.\n' + ONBOARD_USAGE)
    return 2
  }
  const asked = values.server === undefined ? undefined : serverKey(values.server)
  if (values.server !== undefined && asked === undefined) {
    io.print('--server takes a server key.\n' + ONBOARD_USAGE)
    return 2
  }
  const file = path.resolve(configPath(values.config, io.env, io.platform, io.home))
  const { cp, bad } = await readCheckpoint(io.home)
  const note = bad === undefined ? [] : [bad]

  if (sub === 'reset') {
    try {
      await fs.promises.rm(onboardFile(io.home), { force: true })
    } catch (err) {
      io.print('cannot remove the checkpoint: ' + errorText(err))
      return 1
    }
    io.print(
      cp === undefined && bad === undefined
        ? 'there is no checkpoint.'
        : 'removed the checkpoint of onboard. Nothing else was changed.',
    )
    return 0
  }

  // The attempt checks one server. Another one is a new attempt, and onboard never says that it checks a server that it does not.
  if (asked !== undefined && cp?.server !== undefined && asked !== cp.server) {
    io.print(
      'this attempt checks "' +
        cp.server +
        '", not "' +
        asked +
        '". To check "' +
        asked +
        '", run onboard reset, then onboard --server ' +
        asked +
        '.',
    )
    return 1
  }

  if (cp !== undefined && cp.config !== file) {
    io.print('This attempt uses a different config. Select the original config or run onboard reset.')
    return 1
  }
  if (sub === 'verify' && (!cp || cp.state === 'discovered')) return verify(io, cp, note)
  const found = await detect(io, file)
  if (cp && cp.state !== 'discovered') {
    if (
      !cp.configHash ||
      cp.configHash !== found.configHash ||
      !cp.registrationHash ||
      cp.registrationHash !== found.registrationHash ||
      cp.scope !== found.entries[0] ||
      found.problems.length ||
      !found.servers.includes(cp.server!)
    ) {
      io.print(
        'The setup has changed or lacks verification data. Check the config and registration, run onboard reset, then run onboard again.',
      )
      return 1
    }
    if (cp.state === 'ready') {
      io.print(readyLine(cp) + ' To start over, run onboard reset.')
      return 0
    }
    if (sub === 'verify') return verify(io, cp, note)
  }
  const start = commandStart(file, io.platform, io.launch, 'onboard')
  // No checkpoint is made for a case that stops onboarding, so a half set up machine keeps no attempt.
  let current = cp
  if (found.problems.length === 0 && start.ok) {
    try {
      if (current === undefined) {
        current = await ensureCheckpoint(io.home, newCheckpoint(randomUUID(), file, new Date()))
      }
    } catch (err) {
      io.print('cannot write the checkpoint: ' + errorText(err))
      return 1
    }
  }
  if (current && current.config !== file) {
    io.print('Another attempt uses a different config. Select the original config or run onboard reset.')
    return 1
  }
  const plan = planOnboard({
    found,
    cp: current ?? newCheckpoint('00000000-0000-4000-8000-000000000000', file, new Date()),
    ...(asked !== undefined && { asked }),
    start,
    configFile: file,
    platform: io.platform,
    demo: demoPath(io.platform),
  })
  const extra =
    plan.server === 'demo' && plan.state === 'configured'
      ? ['For the demo server, a task: Count the open pull requests per author.']
      : []
  io.print([...note, ...plan.lines, ...extra].join('\n'))
  if (current !== undefined && plan.state !== undefined) {
    const fields = {
      ...(plan.state === 'configured' &&
        found.configHash &&
        found.registrationHash && {
          configHash: found.configHash,
          registrationHash: found.registrationHash,
        }),
      ...(plan.server !== undefined && { server: plan.server }),
      ...(plan.scope !== undefined && { scope: plan.scope }),
    }
    if (advance(current, plan.state, fields, new Date()) !== current) {
      try {
        await advanceCheckpoint(io.home, current, plan.state, fields)
      } catch (err) {
        io.print('cannot write the checkpoint: ' + errorText(err))
        return 1
      }
    }
  }
  return plan.exit
}

/** `onboard verify`: ready only for a run that carries the stamp of this attempt and worked. */
const verify = async (io: CheckIo, cp: Checkpoint | undefined, note: readonly string[]): Promise<number> => {
  if (cp === undefined) {
    io.print([...note, 'no checkpoint: run onboard first.'].join('\n'))
    return 1
  }
  if (cp.state !== 'configured' || cp.server === undefined) {
    io.print(
      [
        ...note,
        'not ready: the setup is not complete yet (state: ' + cp.state + '). Run onboard and do its step.',
      ].join('\n'),
    )
    return 1
  }
  let entries
  try {
    entries = await readRunLog(io.home)
  } catch (err) {
    io.print('cannot read the run log: ' + errorText(err))
    return 1
  }
  const verdict = verifyRuns(entries, cp, new Date())
  if (!verdict.ok) {
    const lines: string[] = []
    // With no run of the attempt, a config that turns the log off is the cause to name first.
    if (verdict.miss.kind === 'none') {
      const loaded = loadConfig(cp.config, io.env, io.platform)
      if (loaded.ok && !loaded.config.log) {
        io.print(UNVERIFIED_LINE)
        return 1
      }
    }
    const start = commandStart(cp.config, io.platform, io.launch, 'onboard')
    const runs =
      start.ok && serverKey(cp.server) !== undefined
        ? start.run + ' runs --server ' + cp.server + ' --config ' + start.config
        : undefined
    lines.push(...missLines(verdict.miss, cp, runs))
    io.print(lines.join('\n'))
    return 1
  }
  let written
  try {
    written = await advanceCheckpoint(io.home, cp, 'ready', { run: verdict.run, readyAt: verdict.time })
  } catch (err) {
    io.print('cannot write the checkpoint: ' + errorText(err))
    return 1
  }
  if (!markedReady(written, cp)) {
    io.print('the attempt changed while onboard verified it, so nothing was marked ready. Run onboard verify again.')
    return 1
  }
  io.print(
    [readyLine(cp), ...(cp.server === 'demo' ? ['The demo task should have answered: ' + DEMO_COUNTS + '.'] : [])].join(
      '\n',
    ),
  )
  return 0
}
