// The pieces of the arm toolscript-export (bench of playbook skills, bar rule 22), kept apart from the terminal driver: the programs of
// the POC as saved functions in the fresh home of a run, the real `toolscript-mcp skills export --to project --apply` of the head
// build into the cwd of the arm, and the strict signal that a function ran (the `functions` field of the run log).
//
// This file starts one process (the export) and writes only into the folders that it is given.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { homeEnv } from './arms.mjs'

const FUNCTIONS_SOURCE = fileURLToPath(new URL('./functions', import.meta.url))

/**
 * The saved function of each fit task, and the arguments that a model fills in from the prompt of the task: the call block of the
 * exported skill has these parameter names, and the free check sends the block with these values.
 */
export const FUNCTION_OF = {
  archive: { name: 'opsHighestCount', skill: 'ops-highest-count', args: { project: "'OPS'", priority: "'Highest'" } },
  oldlogs: {
    name: 'logsErrorsOnDay',
    skill: 'logs-errors-on-day',
    args: { day: "'2026-10-01'", service: "'payments'" },
  },
  sev1: {
    name: 'sev1Ticket',
    skill: 'sev1-ticket',
    args: { title: "'Payments outage'", description: "'SEV1 outage'" },
  },
  triage: { name: 'releaseTriage', skill: 'release-triage', args: { project: "'OPS'", channel: "'#release'" } },
  deploytriage: { name: 'deployTriage', skill: 'deploy-triage', args: { date: "'2026-10-09'", project: "'OPS'" } },
}

/** The folder of saved functions in a home. */
export const functionsDir = home => path.join(home, '.toolscript-mcp', 'functions')

/** The function files of bench/functions/, as [file name, text]. */
export const functionFiles = () =>
  fs
    .readdirSync(FUNCTIONS_SOURCE)
    .filter(f => f.endsWith('.md'))
    .sort()
    .map(f => [f, fs.readFileSync(path.join(FUNCTIONS_SOURCE, f), 'utf8')])

/** Put the function files in the function folder of a fresh home. */
export const writeFunctions = home => {
  fs.mkdirSync(functionsDir(home), { recursive: true })
  for (const [file, text] of functionFiles()) fs.writeFileSync(path.join(functionsDir(home), file), text)
}

/**
 * The real export of the head build: `skills export --to project --apply` with `cwd` as the current folder and `home` as HOME, so
 * it reads the function folder and writes the manifest of that home and the skills of `<cwd>/.claude/skills`. Returns the result of the
 * process. No TOOLSCRIPT_* variable of the operator reaches it.
 */
export const exportInto = ({ build, home, cwd }) => {
  const env = { ...process.env, ...homeEnv(home) }
  for (const k of Object.keys(env)) if (k.startsWith('TOOLSCRIPT_')) delete env[k]
  return spawnSync(process.execPath, [build.main, 'skills', 'export', '--to', 'project', '--apply'], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  })
}

/** The names of the functions that ran in a home, from the `functions` field of its run log; empty with no log. */
export const functionsRan = home => {
  const file = path.join(home, '.toolscript-mcp', 'runs.jsonl')
  if (!fs.existsSync(file)) return []
  const names = new Set()
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    try {
      for (const n of JSON.parse(line).functions ?? []) names.add(String(n))
    } catch {
      // not a JSON line
    }
  }
  return [...names].sort()
}

/** The two columns of a row from the home of a run: the functions that ran, and whether any did (rule 25). */
export const functionFields = home => {
  const functions = functionsRan(home)
  return { functions, functionRan: functions.length > 0 }
}

/** The call block of an exported SKILL.md (its one js block), or undefined. */
export const callBlockOf = text => /```js\n([\s\S]*?)\n```/.exec(text)?.[1]

/** The call block with each `name: …` filled with the value of `args`; a name with no value stays, so the check fails on it. */
export const fillCall = (block, args) =>
  block.replace(/\b([A-Za-z_$][\w$]*): …/g, (whole, name) => (name in args ? `${name}: ${args[name]}` : whole))
