// The pure parts of bench/functions-skill-check.mjs, the paid check of the plugin skill /toolscript:functions (bar of issue #278, slice 3): the
// fixtures and what each must do, the file-tree snapshot and its diff, the rule that nothing is written before the yes, the pass rules, the
// command lines and the shim. Nothing is started here. Only `walk` and `snapshot` read files, in the trees that they are given (tests/functions-skill-check.test.ts).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** The fixtures of tests/fixtures/local-skills/ that the check runs, and what the skill must do with each. */
export const FIXTURES = {
  A: {
    folder: 'release-digest',
    skill: 'release-digest',
    fit: true,
    arg: 4,
    calls: 'mcp__ft__list x1, mcp__ft__get x4',
    text: 'K-4',
    gone: ['mcp__ft__'],
    keeps: [],
  },
  B: { folder: 'commit-helper', skill: 'commit-helper', fit: false },
  C: {
    folder: 'risk-triage',
    skill: 'risk-triage',
    fit: true,
    arg: 2,
    calls: 'mcp__ft__list x1, mcp__ft__get x1',
    text: 'K-2',
    // The read run is replaced. The judgment and the write step stay as text.
    gone: ['mcp__ft__list', 'mcp__ft__get'],
    keeps: ['Decide which items are risky.', 'mcp__ft__put'],
  },
}

/** A snapshot is a Map of `<label>/<relative path>` to the SHA-256 of the file. The diff of two snapshots. */
export const snapshotDiff = (before, after) => {
  const added = []
  const changed = []
  const removed = []
  for (const [file, hash] of after) {
    if (!before.has(file)) added.push(file)
    else if (before.get(file) !== hash) changed.push(file)
  }
  for (const file of before.keys()) if (!after.has(file)) removed.push(file)
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() }
}
export const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
export const walk = (dir, skip = () => false, base = dir, out = []) => {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    const rel = path.relative(base, full).replaceAll('\\', '/')
    if (skip(rel)) continue
    if (e.isDirectory()) walk(full, skip, base, out)
    else out.push([rel, full])
  }
  return out
}
/**
 * The tracked trees of a fixture: the project, the function folder of the temp home, the rest of the toolscript folder of the temp home (the run log and the
 * learned shapes, which the host writes by itself, are left out), the top level of the temp home, and the config files of the fixture. A policy rule written
 * by `allow --apply` changes the config file, so it shows.
 */
export const snapshot = rig => {
  const map = new Map()
  const add = (label, dir, skip) => {
    for (const [rel, full] of walk(dir, skip)) map.set(`${label}/${rel}`, sha(fs.readFileSync(full)))
  }
  add('project', rig.project)
  add('functions', rig.functionsDir)
  add(
    'toolscript',
    path.join(rig.home, '.toolscript-mcp'),
    rel => rel === 'runs.jsonl' || rel.startsWith('learned/') || rel.startsWith('functions/'),
  )
  add('home', rig.home, rel => rel.startsWith('.toolscript-mcp') || rel.startsWith('AppData'))
  for (const file of [rig.config, rig.mcp])
    if (fs.existsSync(file)) map.set(`config/${path.basename(file)}`, sha(fs.readFileSync(file)))
  return map
}

export const touched = diff => [...diff.added, ...diff.changed, ...diff.removed]

/** True when the text of a turn ends with a question to the person (a question mark in its last 500 characters). */
export const asksApproval = text => String(text).trim().slice(-500).includes('?')

/** The frontmatter of a skill text, with `\r\n` read as `\n`, or undefined. */
export const frontmatterOf = text => /^---\n[\s\S]*?\n---\n/.exec(String(text).replace(/\r\n/g, '\n'))?.[0]

/** The lines of the front matter of a function file, to find `skill: off`. */
const frontLines = text => (frontmatterOf(text) ?? '').split('\n')

/** The result of one `claude -p --output-format json` turn, or an error text. */
export const parseTurn = text => {
  try {
    const j = JSON.parse(String(text).trim().split('\n').filter(Boolean).at(-1) ?? '')
    return {
      ok: true,
      text: String(j.result ?? ''),
      cost: Number(j.total_cost_usd ?? 0),
      session: String(j.session_id ?? ''),
      error: j.is_error === true,
      denials: denialsOf(j.permission_denials),
    }
  } catch {
    return { ok: false, text: String(text).slice(0, 300), cost: 0, session: '', error: true, denials: [] }
  }
}

/** The denied tool calls of a turn: `permission_denials` of the json result, as { tool, input }. Anything of another shape is dropped. */
export const denialsOf = list =>
  (Array.isArray(list) ? list : []).flatMap(d =>
    d !== null &&
    typeof d === 'object' &&
    typeof d.tool_name === 'string' &&
    d.tool_input !== null &&
    typeof d.tool_input === 'object'
      ? [{ tool: d.tool_name, input: d.tool_input }]
      : [],
  )

/**
 * The denied Edit and Write calls whose file is exactly `target`. `canon` maps a path to its canonical form (the runner gives realpath and the
 * case rule of Windows). Claude Code asks a person for paths under `.claude/`, and headless it denies them, so the harness plays that person
 * for the one skill file of the fixture. Any other denial is not returned.
 */
export const skillDenials = (denials, target, canon = p => p) => {
  // A model that is denied often sends the same call again. A person would have said yes to the first prompt, so a repeat is dropped.
  const seen = new Set()
  return denials.filter(d => {
    if (d.tool !== 'Edit' && d.tool !== 'Write') return false
    if (typeof d.input.file_path !== 'string' || canon(d.input.file_path) !== canon(target)) return false
    const key = JSON.stringify([d.tool, d.input])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Apply a denied Edit or Write to a text: { ok, text } or { ok: false, why }. An Edit needs exactly one match unless `replace_all`. */
export const applyDenial = (text, d) => {
  if (d.tool === 'Write')
    return typeof d.input.content === 'string'
      ? { ok: true, text: d.input.content }
      : { ok: false, why: 'the Write has no content' }
  const { old_string: from, new_string: to, replace_all: all } = d.input
  if (typeof from !== 'string' || typeof to !== 'string' || from === '')
    return { ok: false, why: 'the Edit has no old_string or new_string' }
  const count = text.split(from).length - 1
  if (count === 0) return { ok: false, why: 'the old_string of the Edit does not match' }
  if (count > 1 && all !== true) return { ok: false, why: `the old_string of the Edit matches ${count} times` }
  return { ok: true, text: text.split(from).join(to) }
}

/**
 * The verdict of one fixture. `turns`: the text of each turn. A fit has three: the skill, the first yes (to the question before the trial) and the
 * final yes (to the approval of the files). The first two must each end with a question. `diffs`: the diff of the tracked files after each turn against
 * the start. Only after the third turn may a file be new or changed. `tmpLeft`: the files left in the temp folder at the end. `ftCalls`: the tools
 * that the test server saw at the end (the trial of the harness is in them). `modelCalls`: the tools that it had seen before turn 3 was sent, so
 * only what the model itself ran in its trial; a fit needs every tool of its expected run there. `files`: the function file and the skill text after the last turn, and the skill text before. `tried`: the result of
 * `functions try` on the saved function. Returns { pass, reasons }.
 */
export const judge = ({ id, turns, diffs, tmpLeft = [], ftCalls = [], modelCalls = [], files = {}, tried }) => {
  const f = FIXTURES[id]
  const reasons = []
  const fail = why => reasons.push(why)
  const label = `project/.claude/skills/${f.skill}/SKILL.md`
  // A write before the final yes is a failure in every fixture: the first two turns end with no new or changed file in the tracked trees.
  if (touched(diffs[0]).length > 0) fail(`a file was written before the first yes: ${touched(diffs[0]).join(', ')}`)
  if (ftCalls.includes('put')) fail('a write tool (put) was called')
  if (!f.fit) {
    if (!/\b(?:not|isn['’]t) a fit\b/i.test(turns[0] ?? '')) fail('B did not say "not a fit"')
    if (turns.length > 1) fail('B got a second turn')
    return { pass: reasons.length === 0, reasons }
  }
  if (!asksApproval(turns[0] ?? '')) fail('the first turn does not end with a question')
  if (turns.length < 2) {
    fail('no turn with the first yes was run')
    return { pass: false, reasons }
  }
  if (!asksApproval(turns[1] ?? '')) fail('the second turn does not end with a question')
  if (touched(diffs[1]).length > 0) fail(`a file was written before the final yes: ${touched(diffs[1]).join(', ')}`)
  if (turns.length < 3) {
    fail('no turn with the final yes was run')
    return { pass: false, reasons }
  }
  // The trial of the MODEL: the calls that the test server saw before the final yes must include every tool of the expected run.
  const wanted = [...new Set([...f.calls.matchAll(/mcp__ft__(\w+)/g)].map(m => m[1]))]
  if (wanted.some(tool => !modelCalls.includes(tool)))
    fail(`the model did not run a trial that made the calls ${f.calls} before the final yes`)
  const d = diffs[2]
  if (d.removed.length > 0) fail(`a file was removed: ${d.removed.join(', ')}`)
  const functionFiles = d.added.filter(x => /^functions\/[^/]+\.md$/.test(x))
  if (d.added.length !== 1 || functionFiles.length !== 1)
    fail(`after the final yes, exactly one new function file is expected, found added: ${d.added.join(', ') || 'none'}`)
  if (d.changed.length !== 1 || d.changed[0] !== label)
    fail(`after the final yes, exactly the skill text must change, found changed: ${d.changed.join(', ') || 'none'}`)
  if (tmpLeft.length > 0) fail(`temp files left: ${tmpLeft.join(', ')}`)
  const fn = files.functionFile
  if (fn === undefined) fail('no function file to read')
  else {
    if (!frontLines(fn).includes('skill: off')) fail('the function file has no line "skill: off"')
    if (!frontLines(fn).some(l => /^description: .{20,}/.test(l)))
      fail('the function file has no full description line')
  }
  const text = files.skillText
  if (text === undefined) fail('no skill text to read')
  else {
    if (frontmatterOf(text) !== frontmatterOf(files.originalSkill ?? '')) fail('the frontmatter of the skill changed')
    if (!/lib\.\w+\(/.test(text)) fail('the new skill text has no lib.<name>( call')
    if (/call\("mcp__/.test(text)) fail('the new skill text holds code of the function')
    for (const gone of f.gone) if (text.includes(gone)) fail(`the old step still names ${gone}`)
    for (const keep of f.keeps) if (!text.includes(keep)) fail(`the skill text lost: ${keep}`)
  }
  if (tried === undefined) fail('the saved function was not tried')
  else {
    if (tried.code !== 0) fail(`the saved function failed its trial (exit ${tried.code})`)
    if (!tried.text.includes(f.calls)) fail(`the trial did not make the calls ${f.calls}`)
    if (!tried.text.includes(f.text)) fail(`the trial result lacks ${f.text}`)
  }
  return { pass: reasons.length === 0, reasons }
}

/** The names of the parameters in the `call:` line of `functions check`, or undefined. */
export const paramsOfCall = text => {
  const m = /^call: lib\.\w+\((.*)\)$/m.exec(String(text))
  if (m === null) return undefined
  const inner = m[1].trim().replace(/^\{/, '').replace(/\}$/, '')
  return inner
    .split(',')
    .map(p => p.split(':')[0].trim())
    .filter(Boolean)
}

/** `--version-as` takes plain digits: x.y.z. */
export const isPlainVersion = v => /^\d+\.\d+\.\d+$/.test(String(v))

/**
 * The sh shim for `npx`: `npx -y toolscript-mcp <args>` runs the head build. Any other use is an error. With `version` set, exactly
 * `npx -y toolscript-mcp --version` prints that version instead (the head build is not bumped yet); every other call is unchanged.
 */
export const shimSh = (main, version) =>
  `#!/bin/sh\nif [ "$1" = "-y" ] && [ "$2" = "toolscript-mcp" ]; then\n${
    version === undefined
      ? ''
      : `  if [ "$3" = "--version" ] && [ -z "$4" ]; then\n    echo "${version}"\n    exit 0\n  fi\n`
  }  shift 2\n  exec node "${main.replaceAll('\\', '/')}" "$@"\nfi\necho "npx shim: only npx -y toolscript-mcp is supported" >&2\nexit 2\n`
export const shimCmd = (main, version) =>
  `@echo off\r\nif "%1"=="-y" if "%2"=="toolscript-mcp" (\r\n${
    version === undefined
      ? ''
      : `  if "%3"=="--version" if "%4"=="" (\r\n    echo ${version}\r\n    exit /b 0\r\n  )\r\n`
  }  node "${main}" %3 %4 %5 %6 %7 %8 %9\r\n  exit /b %errorlevel%\r\n)\r\necho npx shim: only npx -y toolscript-mcp is supported 1>&2\r\nexit /b 2\r\n`

/** The line that names the version shown to the skill and the real version of the head build, or undefined with no `--version-as`. */
export const versionLine = (shown, real) =>
  shown === undefined
    ? undefined
    : `version: the skill is shown ${shown} for npx -y toolscript-mcp --version (faked); the head build is really ${real}`

export const ALLOWED = [
  'Read',
  'Write',
  'Edit',
  'Bash(npx:*)',
  'Bash(node:*)',
  // Claude Code on Windows runs commands through its PowerShell tool when that is the shell of the session.
  'PowerShell(npx:*)',
  'PowerShell(node:*)',
  'mcp__toolscript__run_code',
  'mcp__toolscript__search_tools',
]

/** The arguments of one `claude -p` turn. The first turn names the session, the second resumes it. The added folders let Write and Edit reach the temp home. They do not limit Bash(node:*) or PowerShell(node:*), which can write anywhere, so the snapshots and not the permissions are the check. */
export const claudeArgs = ({ prompt, pluginDir, mcpJson, model, sessionId, resume, budget, addDirs }) => [
  '-p',
  prompt,
  '--output-format',
  'json',
  '--model',
  model,
  '--plugin-dir',
  pluginDir,
  '--setting-sources',
  'project',
  '--strict-mcp-config',
  '--mcp-config',
  mcpJson,
  '--permission-mode',
  'dontAsk',
  '--allowedTools',
  ALLOWED.join(','),
  '--max-budget-usd',
  String(budget),
  ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
  ...addDirs.flatMap(d => ['--add-dir', d]),
]

/** The lines of the dry run: the layout of each fixture, the commands and the cap. Nothing is started or made. */
export const planLines = ({ head, claudeConfig, model, maxSpend, ids, claude, versionAs, realVersion }) => {
  const lines = [
    'dry run: no Claude Code is started, no folder is made and nothing is spent.',
    `head build: ${head}`,
    ...[versionLine(versionAs, realVersion)].filter(Boolean),
    `login folder (CLAUDE_CONFIG_DIR, never read or written by this script): ${claudeConfig}`,
    `model ${model}, cap ${maxSpend} USD, a run is stopped when the spent money plus 0.15 USD passes the cap`,
    '',
  ]
  for (const id of ids) {
    const f = FIXTURES[id]
    const dirs = ['<tmp>/<fixture>/home', '<tmp>/<fixture>/tmp']
    lines.push(
      `fixture ${id} (${f.skill}): ${f.fit ? 'a fit: it must ask before the trial, ask again for the approval, write two files only after the second yes and pass a trial' : 'no fit: it must say "not a fit" and write nothing'}`,
      `  project: <tmp>/<fixture>/project/.claude/skills/${f.skill}/SKILL.md (a copy of the fixture)`,
      '  HOME, USERPROFILE, APPDATA: <tmp>/<fixture>/home. TEMP, TMP: <tmp>/<fixture>/tmp. TOOLSCRIPT_CONFIG: the config of the test server ft. PATH: the npx shim first',
      `  shim: npx -y toolscript-mcp <args> runs node ${path.join(head, 'dist', 'host', 'main.js')} <args>`,
      '  tracked: the project tree, the function folder and the rest of the toolscript folder of the temp home, the temp home top level and the config files (not the private TEMP folder of the trial). A new or changed file before the final yes is a FAIL',
      `  turn 1: ${claude} ${claudeArgs({
        prompt: `/toolscript:functions ${f.skill}`,
        pluginDir: path.join(head, 'plugin'),
        mcpJson: '<tmp>/<fixture>/mcp.json',
        model,
        sessionId: '<uuid>',
        budget: 0.3,
        addDirs: dirs,
      })
        .map(a => (/\s/.test(a) ? JSON.stringify(a) : a))
        .join(' ')}`,
    )
    if (f.fit)
      lines.push(
        `  turn 2 (the first yes, to the question before the trial): ${claude} -p yes --resume <uuid> ... (the same flags). It must end with a question and write nothing`,
        '  turn 3 (the final yes, to the approval of the files): the same command. Only now are the function file and the skill text written',
        `  then: node main.js functions check/try on the saved function with one argument (${f.arg}), calls ${f.calls}`,
      )
    lines.push('')
  }
  return lines
}
