// The handover chain of an OAuth store file as the tests read it from disk (no src/host code): the tokens of the store
// file, then the handover file named for each refresh token, as the readers of src/host/oauth.ts follow them.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { handoverName } from '../src/core/handover.ts'

type Tokens = { refresh_token?: string }

/** The tokens that count for the store file `file` and the names of the handover files that lead to them. */
export const handoverChain = (file: string): { names: string[]; tokens: Tokens | undefined } => {
  const names: string[] = []
  let tokens: Tokens | undefined
  try {
    tokens = (JSON.parse(fs.readFileSync(file, 'utf8')) as { tokens?: Tokens }).tokens
  } catch {
    return { names, tokens: undefined }
  }
  while (tokens?.refresh_token !== undefined && names.length < 16) {
    const name = handoverName(path.basename(file), createHash('sha256').update(tokens.refresh_token).digest('hex'))
    const next = path.join(path.dirname(file), name)
    if (!fs.existsSync(next) || names.includes(name)) break
    names.push(name)
    tokens = JSON.parse(fs.readFileSync(next, 'utf8')) as Tokens
  }
  return { names, tokens }
}

/** The names in the folder `dir` that are the live handover chain of one of its store files. */
export const liveHandovers = (dir: string): Set<string> =>
  new Set(
    fs
      .readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .flatMap(name => handoverChain(path.join(dir, name)).names),
  )
