import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stage } from './build.mjs'
import { compare } from './check.mjs'
import { measure } from './measure.mjs'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-blood-'))
try {
  const dirs = ['current', 'optimized', 'blood'].map(arm => {
    const dir = path.join(temp, arm)
    stage(dir, arm, process.argv[2])
    return dir
  })
  await compare(dirs)
  const report = await measure(dirs)
  if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(report) + '\n', { flag: 'wx' })
  const cwd = dirs[2]
  fs.cpSync(new URL('../../tests/', import.meta.url), path.join(cwd, 'tests'), { recursive: true })
  const checks = ['tests/catalog.test.ts', 'tests/search-page.test.ts']
  execFileSync(process.execPath, ['--test', ...checks], { cwd, stdio: 'inherit' })
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
