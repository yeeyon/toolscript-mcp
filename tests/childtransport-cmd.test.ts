import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChildTransport } from '../src/host/childtransport.ts'

// GHSA-ghv9-86vm-4v8m: cross-spawn before 7.1.2 let an argument of a .cmd or .bat command run another command through cmd.exe.
const WIN = process.platform === 'win32'
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript cmd spawn-'))
after(() => fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }))

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** The .cmd shim, a text file written here, that runs `node` on a fake server which records its argv as JSON. */
const shim = (name: string): { cmd: string; record: string } => {
  const record = path.join(DIR, `${name}.argv.json`)
  const server = path.join(DIR, `${name}.mjs`)
  fs.writeFileSync(
    server,
    `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)))\nsetInterval(() => {}, 1000)\n`,
  )
  const cmd = path.join(DIR, `${name}.cmd`)
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${server}" %*\r\n`)
  return { cmd, record }
}

describe('a stdio server whose command is a .cmd file (Windows)', { skip: !WIN }, () => {
  test('every argument reaches the server as written and none runs a command', async () => {
    const { cmd, record } = shim('args')
    const args = ['a&b', 'a|b', '%PATH%', '!PATH!', 'a^b', 'say "hi"', '"&echo PWNED>pwned.txt&"', 'x y', 'a<b>c']
    const transport = new ChildTransport({ command: cmd, args, env: {}, cwd: DIR })
    await transport.start()
    for (let i = 0; i < 200 && !fs.existsSync(record); i++) await sleep(25)
    await transport.close()
    await sleep(500) // taskkill ends the tree after the close
    assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), args)
    assert.ok(!fs.existsSync(path.join(DIR, 'pwned.txt')), 'no argument ran a command')
  })

  test('an argument with a line break fails the start with a reason, and no command runs', async () => {
    const { cmd, record } = shim('newline')
    const transport = new ChildTransport({
      command: cmd,
      args: ['ok', 'a\r\necho PWNED>pwned.txt'],
      env: {},
      cwd: DIR,
    })
    await assert.rejects(transport.start(), /cannot contain line breaks/u)
    assert.ok(!fs.existsSync(record), 'the server did not start')
    assert.ok(!fs.existsSync(path.join(DIR, 'pwned.txt')), 'no argument ran a command')
  })
})
