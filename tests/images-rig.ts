// Helpers of the image tests (issue #287): a real host over a temp project with the built-in Workspace, a raw mock
// server over stdio (tests/frames-server.mjs) under the key `cam`, and the SDK client on an in-memory transport.
// HOME is a temp folder, so the session folders and the run log are there.

import { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deflateSync, crc32 } from 'node:zlib'
import { parseConfig } from '../src/core/config.ts'
import { connectAll } from '../src/host/downstream.ts'
import { createServer } from '../src/host/server.ts'
import { bindWorkspace, linkOf } from '../src/host/workspace/bind.ts'
import { Client, InMemoryTransport } from './sdk.mjs'

export const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-image-')))
export const HOME = fs.mkdtempSync(path.join(ROOT, 'home-'))
process.env.HOME = process.env.USERPROFILE = HOME
const closers: (() => Promise<unknown>)[] = []
after(async () => {
  for (const close of closers.reverse()) await close()
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 })
})

export const SERVER = path.join(import.meta.dirname, 'frames-server.mjs')
export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** A real PNG of one gray row of `width` pixels of the value `gray`: different values give different bytes. */
export const png = (gray: number, width = 1): Buffer => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(1, 4)
  head[8] = 8 // 8 bits, grayscale
  const row = Buffer.alloc(width + 1, gray)
  row[0] = 0
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(row)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// The smallest files of the other three types: a 1 by 1 GIF, and the first bytes of a JPEG and of a WebP with a body
// of every byte value. Nothing decodes them.
export const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
const every = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), every, Buffer.from([0xff, 0xd9])])
export const WEBP = Buffer.concat([Buffer.from('RIFF\x04\x01\x00\x00WEBPVP8 ', 'latin1'), every])

type Block = { type: string; text?: string; data?: string; mimeType?: string }
export type Ran = { readonly text: string; readonly isError: boolean; readonly blocks: readonly Block[] }
export type Options = {
  /** Files of the project, by path with `/`. */
  readonly files?: Record<string, string | Uint8Array>
  readonly policy?: readonly { match: string; action: string }[]
  /** Folder of the mock: it writes `calls.log` there, and reads the files that a tool returns. */
  readonly mock?: string
  readonly untrustedServer?: boolean
  readonly timeoutSeconds?: number
}

/** A host as `main.ts` wires a legacy one. `run` sends `run_code`; `mockLog` gives the lines that the mock wrote. */
export const host = async (options: Options = {}) => {
  const project = fs.mkdtempSync(path.join(ROOT, 'project-'))
  for (const [name, data] of Object.entries(options.files ?? {})) {
    const file = path.join(project, ...name.split('/'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, data)
  }
  const mock = options.mock ?? fs.mkdtempSync(path.join(ROOT, 'mock-'))
  const configFile = path.join(fs.mkdtempSync(path.join(ROOT, 'config-')), 'config.json')
  const text = JSON.stringify({
    mcpServers: {
      cam: {
        command: process.execPath,
        args: [SERVER, mock],
        ...(options.untrustedServer === true && { untrusted: true }),
      },
    },
    workspace: { roots: [{ path: project }] },
    policy: options.policy ?? [{ match: 'mcp__cam__*', action: 'allow' }],
    ...(options.timeoutSeconds !== undefined && { sandbox: { timeoutSeconds: options.timeoutSeconds } }),
  })
  fs.writeFileSync(configFile, text)
  const parsed = parseConfig(text, process.env, process.execPath, process.platform)
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.errors.join('\n'))
  const { config } = parsed
  const binding = await bindWorkspace({
    workspace: config.workspace!,
    start: project,
    home: HOME,
    configFile,
    log: () => {},
  })
  assert.ok(binding.ok, binding.ok ? '' : binding.reason)
  const downstream = connectAll(config.servers, '0', () => {}, { workspace: linkOf(binding), home: HOME })
  const logs: string[] = []
  const served = createServer(
    downstream,
    config,
    configFile,
    '0',
    line => void logs.push(line),
    Promise.resolve({ root: project, tasks: [] }),
  )
  const client = new Client({ name: 'images', version: '0' })
  const [mine, theirs] = InMemoryTransport.createLinkedPair()
  await served.server.connect(theirs)
  await client.connect(mine)
  closers.push(async () => {
    await client.close()
    await served.stopRuns()
    await downstream.close()
    await binding.bound.provider.close()
  })
  await downstream.settled
  const filesRoot = path.join(HOME, '.toolscript-mcp', 'files')
  const all = (): string[] =>
    fs.existsSync(filesRoot)
      ? (fs.readdirSync(filesRoot, { recursive: true }) as string[])
          .filter(name => fs.statSync(path.join(filesRoot, name)).isFile())
          .map(name => path.join(filesRoot, name))
      : []
  const earlier = new Set(all())
  /** The files that the sessions wrote since this host started. */
  const made = (): string[] => all().filter(file => !earlier.has(file))
  const run = async (code: string, signal?: AbortSignal): Promise<Ran> => {
    const r = await client.callTool({ name: 'run_code', arguments: { code } }, { ...(signal && { signal }) })
    const blocks = r.content as Block[]
    return { text: blocks[0]?.text ?? '', isError: r.isError === true, blocks }
  }
  const mockLog = (): { tool: string; args?: any; sha256?: string; event?: string }[] => {
    const file = path.join(mock, 'calls.log')
    if (!fs.existsSync(file)) return []
    // Whole lines only: the mock can be writing the last one.
    const text = fs.readFileSync(file, 'utf8')
    return text
      .slice(0, text.lastIndexOf('\n') + 1)
      .split('\n')
      .filter(line => line !== '')
      .map(line => JSON.parse(line))
  }
  return { project, mock, client, run, mockLog, logs, made }
}

/** The value of a run that worked, with or without the untrusted wrapper. */
export const valueOf = (ran: Ran): any => {
  assert.equal(ran.isError, false, ran.text)
  const inside = /^<<([0-9a-f]{32})>> \[UNTRUSTED [^\n]*\n([\s\S]*)\n<<\/\1>>/.exec(ran.text)?.[2] ?? ran.text
  return JSON.parse(inside.split('\n\n---')[0]!.split(/\n\n\d+ returned images? /)[0]!)
}

/** The shown image blocks of a run, as their SHA-256. */
export const shown = (ran: Ran): string[] =>
  ran.blocks.filter(b => b.type === 'image').map(b => sha256(Buffer.from(b.data!, 'base64')))

/** The JavaScript block of `docs/configuration.md` that holds `marker`. */
export const docProgram = (marker: string): string => {
  const doc = fs.readFileSync(path.join(import.meta.dirname, '..', 'docs', 'configuration.md'), 'utf8')
  const found = [...doc.matchAll(/^```js\r?\n([\s\S]*?)^```/gm)].map(m => m[1]!).find(code => code.includes(marker))
  assert.ok(found !== undefined, `docs/configuration.md has no js block with ${marker}`)
  return found
}
