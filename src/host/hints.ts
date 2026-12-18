// `toolscript-mcp hints list|approve <file>|discard <file>`: the person's side of `add_hint`. It reads only `hints/pending/` and the one
// hint file that an approval targets: no config, no client file, no environment value, no server, no network. Without --apply it
// changes no byte under HOME. With --apply, `approve` writes only `hints/<name>.md` (a new file by an exclusive create, an existing
// one by a 0600 temp file and a rename) and then removes the proposal, and `discard` removes the proposal. One lock file keeps two
// of these commands from changing the folder at once. A proposal file is untrusted: `inspectPending` takes it or says why not,
// and a reason never holds text of the file. It prints to stderr, as `allow` does.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { launchWords, hintsCommand } from '../core/commands.ts'
import { fileItems, hintFileName, hintKey, parseHint } from '../core/hints.ts'
import { hintsFolder, hintsLockFile, pendingHintsFolder } from '../core/paths.ts'
import { errorText } from '../core/protocol.ts'
import { hintSkillName } from '../core/skills.ts'
import { readSkillFiles } from './skills.ts'
import { SERVER_NAME } from '../core/tools.ts'
import {
  HINT_FILE_BYTES,
  conflictBullets,
  holdsBullet,
  PENDING_BYTES,
  PENDING_MAX,
  PENDING_NAME,
  asProblem,
  inspectPending,
  reachingFiles,
  planApprove,
  shownFlags,
  type Existing,
  type Proposal,
} from '../core/proposal.ts'
import { writeConfig } from './configfile.ts'
import type { CheckIo } from './diagnose.ts'
import { listMarkdown, readRegular } from './hintpending.ts'

export const HINTS_USAGE =
  'usage: toolscript-mcp hints list|approve <file>|discard <file> [--as <name>] [--replace <n>:<hash>] [--apply] [--help]'

type Failed = { readonly code: number; readonly text: string }

const lstat = (file: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(file)
  } catch {
    return undefined
  }
}

/** A file that cannot be opened is most often one that another program holds open (Windows): say so, and that nothing changed. */
const inUse = (file: string): string =>
  `${file} is in use by another program, or cannot be read. Close the program that has it open, then run the command again. The proposal stays.`

/** A read that cannot be done is a file error (exit 1); a file that is not taken is a refusal (exit 2). */
const readFailure = (file: string, reason: string): Failed =>
  reason === 'it cannot be read'
    ? { code: 1, text: inUse(file) }
    : { code: 2, text: `${file} is not taken: ${reason}.` }

/** The proposal file `file`, taken, or why not. */
const takeProposal = (home: string, file: string): { readonly proposal: Proposal } | Failed => {
  const full = path.join(pendingHintsFolder(home), file)
  const st = lstat(full)
  if (st === undefined) return { code: 2, text: `No proposal ${file} waits.` }
  if (!st.isFile()) return { code: 2, text: `${file} is not taken: it is not a regular file.` }
  const read = readRegular(full, PENDING_BYTES)
  if (!read.ok) return readFailure(file, read.reason)
  const inspected = inspectPending(file, read.text)
  return inspected.ok
    ? { proposal: inspected.proposal }
    : { code: 2, text: `${file} is not taken: ${inspected.reason}.` }
}

/** What is at `hints/<name>`, with the text of a regular file. */
const readTarget = (home: string, name: string): Existing | Failed => {
  const file = path.join(hintsFolder(home), name)
  let st: fs.Stats
  try {
    st = fs.lstatSync(file)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { code: 1, text: inUse(name) }
  }
  if (!st.isFile()) return { kind: 'other' }
  const read = readRegular(file, HINT_FILE_BYTES)
  return read.ok ? { kind: 'file', text: read.text } : readFailure(name, read.reason)
}

const isFailed = (x: object): x is Failed => 'code' in x

/** What a command did: the lines to print and the exit code. */
type Out = { readonly code: number; readonly lines: string[] }

/** Runs `run` with the lock of the hint folder, or says that another command holds it. */
const withLock = async (home: string, run: () => Promise<Out>): Promise<Out> => {
  const lock = hintsLockFile(home)
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  let fd: number
  try {
    fd = fs.openSync(lock, 'wx', 0o600)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error
    return {
      code: 1,
      lines: [
        `another hints command is running (the lock file ${lock} exists), so this command changed nothing. Run it again when the other one is done. If none is running, delete that file.`,
      ],
    }
  }
  try {
    return await run()
  } finally {
    fs.closeSync(fd)
    fs.rmSync(lock, { force: true })
  }
}

const proposalLines = (p: Proposal): string[] => {
  const flags = shownFlags(p)
  return [
    p.file,
    `  server: ${p.server}`,
    `  tools: ${p.tools.length === 0 ? 'all of its tools' : p.tools.join(', ')}`,
    `  hint: ${p.text}`,
    `  why: ${p.why}`,
    ...(flags.length === 0 ? ['  flags: none'] : ['  flags:', ...flags.map(f => `    - ${f}`)]),
  ]
}

const LOADS =
  'It loads as a skill at the next start of toolscript-mcp. A first hint file turns the skills on only at that start; a later one shows at the next skills/list. search_tools shows it at the next search that finds a tool it applies to.'

/** The dry-run commands of one file, or the lines that say why there are none. */
const commandLines = (
  io: CheckIo,
  subs: readonly ('approve' | 'discard')[],
  file: string,
  apply: boolean,
  as?: string,
  replace?: string,
): string[] => {
  const start = launchWords(io.platform, io.launch)
  if (!start.ok) return [...start.lines]
  return subs.flatMap(sub => {
    const command = hintsCommand(start.run, sub, file, apply, as, replace)
    return command === undefined ? [] : [command]
  })
}

const list = (io: CheckIo): number => {
  const dir = pendingHintsFolder(io.home)
  const listed = listMarkdown(dir)
  if (listed.kind === 'bad') {
    io.print('hints list did not run: hints/pending is a link, or not a folder, or cannot be listed.')
    return 2
  }
  if (listed.kind === 'missing' || listed.names.length === 0) {
    io.print('No proposals wait.')
    return 0
  }
  const shown = listed.names.slice(0, PENDING_MAX)
  const lines: string[] = [
    `${listed.names.length} ${listed.names.length === 1 ? 'proposal waits' : 'proposals wait'}. Nothing is changed by this list.`,
    '',
  ]
  const taken: string[] = []
  for (const file of shown) {
    // A name that is not ours can hold an escape or a carriage return: it is printed as JSON, cut, as a bad argument is.
    if (!PENDING_NAME.test(file)) {
      lines.push(`${JSON.stringify(file.slice(0, 80))} is not taken: its name is not <name>--<id>.md.`, '')
      continue
    }
    const got = takeProposal(io.home, file)
    if (isFailed(got)) {
      lines.push(got.text, '')
      continue
    }
    taken.push(file)
    lines.push(...proposalLines(got.proposal), '')
  }
  if (listed.names.length > shown.length) lines.push(`and ${listed.names.length - shown.length} more`, '')
  if (taken.length > 0) {
    // One example, not two lines for each file: a person with many proposals changes only the file name.
    lines.push(
      'Each command is a dry run that shows what it would do and the command that does it. Here is the pair for the first proposal; use the same two commands with the file name of any other:',
      ...commandLines(io, ['approve', 'discard'], taken[0]!, false),
    )
  }
  io.print(lines.join('\n'))
  return 0
}

const BUNDLED_DIR = fileURLToPath(new URL('../../hints', import.meta.url))

/** The file that the hint goes to: `--as`, else the first hint file that reaches the server, else `<server>.md`. `others` are the files after the first. */
const targetOf = (io: CheckIo, proposal: Proposal, as: string | undefined): { name: string; others: string[] } => {
  if (as !== undefined) return { name: `${as}.md`, others: [] }
  const reaching = reachingFiles(
    proposal.server,
    readSkillFiles({ home: io.home, bundledDir: BUNDLED_DIR, log: () => {} }).hints,
  )
  return { name: reaching[0] ?? hintFileName(proposal.server, []), others: reaching.slice(1) }
}

/** A bullet of the person's file for the terminal: one line, no control character, cut. */
const shownBullet = (text: string): string => {
  const line = text.replace(/[\u0000-\u001f\u007f]/g, ' ')
  return line.length > 160 ? `${line.slice(0, 157)}...` : line
}

/** The 8 hex characters of the SHA-256 of a hint (its `hintKey`): the dry run prints it, and `--replace` must give it back. */
const itemHash = (item: string): string => createHash('sha256').update(hintKey(item)).digest('hex').slice(0, 8)

const approve = async (
  io: CheckIo,
  file: string,
  apply: boolean,
  as?: string,
  replace?: { n: number; hash: string },
): Promise<number> => {
  const run = async (): Promise<Out> => {
    const got = takeProposal(io.home, file)
    if (isFailed(got)) return { code: got.code, lines: [got.text] }
    const { proposal } = got
    const { name: target, others } = targetOf(io, proposal, as)
    const existing = readTarget(io.home, target)
    if (isFailed(existing)) return { code: existing.code, lines: [existing.text] }
    const hints = listMarkdown(hintsFolder(io.home))
    // The number is the person's choice from a dry run, so a file that changed since then is refused, never guessed at.
    // A file that holds the new hint already is an approve that runs again: only the proposal goes.
    if (replace !== undefined && existing.kind === 'file' && !holdsBullet(proposal, existing.text)) {
      const item = fileItems(existing.text)[replace.n - 1]
      if (item !== undefined && itemHash(item) !== replace.hash)
        return {
          code: 2,
          lines: [
            `hints approve did not run: hint ${replace.n} of ${target} changed since the dry run. Nothing was changed. Run the dry run again.`,
          ],
        }
    }
    const plan = planApprove(proposal, target, existing, hints.kind === 'ok' ? hints.names.length : 0, replace?.n)
    if (!plan.ok) return { code: 2, lines: [`hints approve did not run: ${plan.reason}. Nothing was changed.`] }
    const conflicts = existing.kind === 'file' && replace === undefined ? conflictBullets(proposal, existing.text) : []
    const what = plan.created
      ? `${target}: a new file`
      : replace !== undefined && plan.changed
        ? `${target}: hint ${replace.n} replaced`
        : plan.changed
          ? `${target}: one more hint`
          : `${target}: it holds the hint already, so only the proposal goes`
    // `--as` onto an existing file that does not reach the server: the bullet would apply to nothing.
    const misses =
      as !== undefined &&
      existing.kind === 'file' &&
      reachingFiles(proposal.server, [{ scope: 'user', file: target, text: existing.text }]).length === 0
    const missLine = `${target} does not reach ${proposal.server}, so the hint will not apply to it. Pick a file that reaches it, or a new name.`
    if (misses && apply) return { code: 2, lines: [`hints approve did not run: ${missLine} Nothing was changed.`] }
    const skillName = hintSkillName(target.replace(/\.md$/, ''))
    const skill = `${SERVER_NAME}:${skillName}`
    const searchOnly = parseHint(plan.text, target, 'user').skill === 'off'
    const loads = searchOnly ? 'search_tools shows it at the next search that finds a tool it applies to.' : LOADS
    if (!apply) {
      return {
        code: 0,
        lines: [
          'hints approve, a dry run: nothing is written',
          ...proposalLines(proposal),
          `goes to ${target} (${searchOnly ? 'search_tools only' : `skill ${skillName}`}, ${plan.created ? 'new file' : plan.changed ? 'appended' : 'it holds the hint already'}${replace === undefined || !plan.changed ? '' : `, replaces hint ${replace.n}`})`,
          ...(others.length > 0
            ? [`These files reach ${proposal.server} too: ${others.join(', ')}. The first one is used.`]
            : []),
          ...(replace !== undefined && plan.changed && existing.kind === 'file'
            ? [`replaces hint ${replace.n}: ${shownBullet(hintKey(fileItems(existing.text)[replace.n - 1] ?? ''))}`]
            : []),
          ...(conflicts.length > 0
            ? [
                `These hints of ${target} name a tool of the proposal, so they may conflict with it. To put the new hint in place of one, run the command below with the --replace shown beside it:`,
                ...conflicts.map(
                  c => `  ${c.n}. may conflict: ${shownBullet(c.text)} (--replace ${c.n}:${itemHash(c.item)})`,
                ),
              ]
            : []),
          'use --as <name> for another file',
          ...(misses
            ? [missLine]
            : [
                loads,
                'To do this, run:',
                ...commandLines(
                  io,
                  ['approve'],
                  file,
                  true,
                  as,
                  replace === undefined ? undefined : `${replace.n}:${replace.hash}`,
                ),
              ]),
        ],
      }
    }
    if (plan.changed) {
      try {
        fs.mkdirSync(hintsFolder(io.home), { recursive: true, mode: 0o700 })
        // On Windows a server that reads the file can block the rename for a moment: only that rename is tried again.
        await writeConfig(path.join(hintsFolder(io.home), target), plan.text, !plan.created, true)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        return {
          code: 1,
          lines: [
            code === 'EEXIST'
              ? `${target} was made while the command ran, so nothing was changed. Run it again.`
              : code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
                ? `hints approve did not finish (${code}): ${inUse(target)}`
                : `hints approve failed: ${errorText(error)}. The proposal stays.`,
          ],
        }
      }
    }
    try {
      fs.rmSync(path.join(pendingHintsFolder(io.home), file))
    } catch (error) {
      return {
        code: 1,
        lines: [
          `approved ${what}, but the proposal ${file} could not be removed: ${errorText(error)}. Run the command again.`,
        ],
      }
    }
    return {
      code: 0,
      lines: [
        `approved: ${what}`,
        searchOnly ? 'skill: off' : `skill: ${skill}`,
        loads,
        `removed the proposal ${file}`,
      ],
    }
  }
  const done = apply ? await withLock(io.home, run) : await run()
  io.print(done.lines.join('\n'))
  return done.code
}

const discard = async (io: CheckIo, file: string, apply: boolean): Promise<number> => {
  const full = path.join(pendingHintsFolder(io.home), file)
  const run = async (): Promise<Out> => {
    const st = lstat(full)
    if (st === undefined) return { code: 2, lines: [`No proposal ${file} waits.`] }
    if (!st.isFile()) return { code: 2, lines: [`${file} is not a regular file, so it is not removed.`] }
    if (!apply)
      return {
        code: 0,
        lines: [
          'hints discard, a dry run: nothing is removed',
          `would remove: ${file}`,
          'To do this, run:',
          ...commandLines(io, ['discard'], file, true),
        ],
      }
    try {
      fs.rmSync(full)
    } catch (error) {
      return { code: 1, lines: [`${file} could not be removed: ${errorText(error)}.`] }
    }
    return { code: 0, lines: [`removed the proposal ${file}`] }
  }
  const done = apply ? await withLock(io.home, run) : await run()
  io.print(done.lines.join('\n'))
  return done.code
}

/** Runs `hints list`, `hints approve` or `hints discard` with these arguments and returns the exit code. */
export const runHints = async (args: readonly string[], io: CheckIo): Promise<number> => {
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        apply: { type: 'boolean' },
        as: { type: 'string' },
        replace: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
    })
  } catch (err) {
    io.print(`${errorText(err)}\n${HINTS_USAGE}`)
    return 2
  }
  if (parsed.values.help) {
    io.print(HINTS_USAGE)
    return 0
  }
  const [sub, file, ...rest] = parsed.positionals
  const apply = parsed.values.apply === true
  const as = parsed.values.as
  if (as !== undefined) {
    const problem = sub === 'approve' ? asProblem(as) : '--as goes with approve only'
    if (problem !== undefined) {
      io.print(`${problem}.\n${HINTS_USAGE}`)
      return 2
    }
  }
  const replaceText = parsed.values.replace
  let replace: { n: number; hash: string } | undefined
  if (replaceText !== undefined) {
    const given = /^([1-9][0-9]{0,3}):([0-9a-f]{8})$/.exec(replaceText)
    if (sub !== 'approve' || given === null) {
      io.print(
        `${sub === 'approve' ? '--replace takes the number and hash of a hint, such as 1:0a1b2c3d, as the dry run prints it' : '--replace goes with approve only'}.\n${HINTS_USAGE}`,
      )
      return 2
    }
    replace = { n: Number(given[1]), hash: given[2]! }
  }
  if (sub === 'list' && file === undefined && !apply) return list(io)
  if ((sub !== 'approve' && sub !== 'discard') || file === undefined || rest.length > 0) {
    io.print(HINTS_USAGE)
    return 2
  }
  // A file name only, as `hints list` shows it: no separator, no `..`, no drive, no path.
  if (!PENDING_NAME.test(file)) {
    io.print(
      `${JSON.stringify(file.slice(0, 80))} is not a proposal file name. Give the name only, as hints list shows it.\n${HINTS_USAGE}`,
    )
    return 2
  }
  return sub === 'approve' ? approve(io, file, apply, as, replace) : discard(io, file, apply)
}
