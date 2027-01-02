// Stage disposable builds with exactly the same dependencies and bundler.
// The benchmark never overwrites the user's dist, source, or npm package.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const base = 'f83e2e82c0ecdc16108621e4d05eb8db2883a961'
const root = fileURLToPath(new URL('../../', import.meta.url))
export const load = (dir, file) => import(pathToFileURL(path.join(dir, file)).href)
export const stage = (dir, arm, wasm) => {
  fs.mkdirSync(dir)
  if (arm === 'current') {
    const archive = execFileSync('git', ['archive', base, 'src', 'scripts', 'package.json', 'runtime', 'hints'], {
      cwd: root,
      maxBuffer: 32 * 1024 * 1024,
    })
    execFileSync('tar', ['-xf', '-'], { cwd: dir, input: archive })
  } else {
    for (const part of ['src', 'scripts', 'package.json', 'runtime', 'hints']) {
      fs.cpSync(path.join(root, part), path.join(dir, part), { recursive: true })
    }
  }
  // Keep the same physical module layout for the bundle's SDK and licence checks.
  fs.cpSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), {
    recursive: true,
    verbatimSymlinks: true,
  })
  if (arm === 'blood') {
    const target = path.join(dir, 'bench/blood')
    fs.mkdirSync(target, { recursive: true })
    fs.copyFileSync(wasm, path.join(target, 'search.wasm'))
    fs.copyFileSync(path.join(root, 'bench/blood/rank.mjs'), path.join(target, 'rank.mjs'))
    // Wire the alternate scorer only in this throwaway build. The production
    // core stays pure and exposes no API for injecting a module or a file path.
    const helpers = 'rankQuery, words, trimStop, stem, ABBREVIATIONS, wholeWordRe, FILLER, splitName, nameWords'
    fs.appendFileSync(
      path.join(dir, 'src/core/protocol.ts'),
      '\nexport const rankParts = { ' + helpers + ', coveredBy, joinedIn }\n',
    )
    const file = path.join(dir, 'src/core/catalog.ts')
    const ts = fs.readFileSync(file, 'utf8')
    const replace = ', rankTools, type ArgSpec'
    assert.equal(ts.split(replace).length, 2, 'Recheck ranker imports before benchmarking')
    const adapter = "import { rankTools } from '../../bench/blood/rank.mjs'\n"
    fs.writeFileSync(file, adapter + ts.replace(replace, ', type ArgSpec'))
  }
  execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, stdio: 'inherit' })
  const bundle = fs.readFileSync(path.join(dir, 'dist/host/main.js'), 'utf8')
  assert.equal(bundle.includes('rank_tools('), arm === 'blood')
}
