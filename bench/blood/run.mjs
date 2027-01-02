import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stage } from './build.mjs'
import { compare } from './check.mjs'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-blood-'))
try {
  const dirs = ['current', 'optimized', 'blood'].map(arm => {
    const dir = path.join(temp, arm)
    stage(dir, arm, process.argv[2])
    return dir
  })
  await compare(dirs)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
