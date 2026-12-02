// A child process of tests/proposal-fs.test.ts: runs `toolscript-mcp hints` with a temp home, as the CLI does, and prints its exit code.
import { runHints } from '../src/host/hints.ts'

const [home, ...args] = process.argv.slice(2)
const lines: string[] = []
const code = await runHints(args, {
  env: {},
  platform: process.platform,
  home: home!,
  version: '0',
  launch: { kind: 'node', main: '/x/main.js' },
  print: t => lines.push(t),
})
process.stdout.write(`${JSON.stringify({ code, text: lines.join('\n') })}\n`)
