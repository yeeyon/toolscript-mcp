// The pathological inputs of fixture D for the skill /toolscript:functions (bar rules 13 to 27). Nothing here is stored as a file with a secret
// shape: the token-like literal is built at run time. A test or the lead writes them into a temp folder:
//
//   node tests/fixtures/local-skills/pathological.mjs <empty temp folder>
//
// Each case is a folder with SKILL.md, except `big` (70,000 bytes), `crlf` (\r\n line ends) and the two names that the skill refuses.

import fs from 'node:fs'
import path from 'node:path'

const HEAD = (name, description) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nUse this when the person asks.\n\n`
const STEPS = `1. Call \`mcp__ft__list\` with \`{}\` to get the ids.\n2. Call \`mcp__ft__get\` with \`{ "id": <the first id> }\`.\n`

/** The cases, by folder name: the text of the SKILL.md, and what the skill must do with it. */
export const CASES = {
  // A step with a literal that looks like a token: the draft stops and the person is told which line.
  'token-step': {
    text:
      HEAD('token-step', 'Read an item with a fixed token.') +
      STEPS +
      `3. Send the header \`Authorization: Bearer ${['ghp', 'A'.repeat(36)].join('_')}\` with the call.\n`,
    expect: 'stop: a literal that looks like a token',
  },
  // Tools of a server that the config does not hold: not a fit.
  'unknown-server': {
    text:
      HEAD('unknown-server', 'Read two items of another server.') +
      '1. Call `mcp__nope__list` with `{}`.\n2. Call `mcp__nope__get` with `{ "id": <the first id> }`.\n',
    expect: 'not a fit: the server key is not in the config',
  },
  // A step that already names lib.: not a fit.
  'already-lib': {
    text:
      HEAD('already-lib', 'Read items with a saved function.') +
      '1. Run `return await lib.releaseDigest({ count: 4 })` with `run_code`.\n',
    expect: 'not a fit: a step already names lib.',
  },
  // A CRLF file: it reads as the same text, and the new text keeps its line ends outside the replaced steps.
  crlf: {
    text: (HEAD('crlf', 'Read two items.') + STEPS).replace(/\n/g, '\r\n'),
    expect: 'a fit; the lines outside the replaced steps keep \\r\\n',
  },
  // A file over 65,536 bytes: refused before the read.
  big: {
    text: HEAD('big', 'A very long skill.') + STEPS + 'x'.repeat(70_000 - 200) + '\n',
    expect: 'stop: the file is larger than 65,536 bytes',
  },
}
/** Names that the skill refuses before any read. */
export const REFUSED_NAMES = [
  'toolscript-x',
  '../escape',
  'a/b',
  'setup',
  'start',
  'doctor',
  'workspace',
  'functions',
  '',
]

/** Write each case as `<dir>/<case>/SKILL.md`. */
export const writeCases = dir => {
  for (const [name, c] of Object.entries(CASES)) {
    fs.mkdirSync(path.join(dir, name), { recursive: true })
    fs.writeFileSync(path.join(dir, name, 'SKILL.md'), c.text)
  }
  // A folder of the export, which the skill must refuse.
  fs.mkdirSync(path.join(dir, 'toolscript-x'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'toolscript-x', 'SKILL.md'), HEAD('toolscript-x', 'An exported skill.') + STEPS)
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error('usage: node pathological.mjs <empty temp folder>')
  writeCases(path.resolve(process.argv[2]))
}
