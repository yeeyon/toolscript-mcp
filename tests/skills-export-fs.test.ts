// `toolscript-mcp skills export` and `skills remove` on a temp HOME and a temp target folder, never a real one. The command runs
// in this process through `runSkills`, with the io of a test.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { formatFunction } from '../src/core/functions.ts'
import { functionsFolder, skillsExportFile } from '../src/core/paths.ts'
import { runSkills, resolveTarget, testSeam } from '../src/host/skillsexport.ts'

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-export-')))
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }))
let n = 0

const DESC = (name: string) => `Does the ${name} job of the release cut, with the fact that makes it hard.`

const rig = () => {
  const root = path.join(ROOT, `r${n++}`)
  const home = path.join(root, 'home')
  const target = path.join(root, 'target')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(target)
  const out: string[] = []
  const io = {
    env: {},
    platform: process.platform,
    home,
    version: 'test',
    launch: { kind: 'npx' } as const,
    print: (t: string) => out.push(t),
  }
  const put = (name: string, code = 'async ({ id }) => id', description = DESC(name)) => {
    fs.mkdirSync(functionsFolder(home), { recursive: true })
    fs.writeFileSync(path.join(functionsFolder(home), `${name}.md`), formatFunction({ name, description, code }))
  }
  const run = (...args: string[]) => {
    out.length = 0
    return runSkills(args, io, root)
  }
  const exportTo = (...more: string[]) => run('export', '--to', target, ...more)
  const removeFrom = (...more: string[]) => run('remove', '--to', target, ...more)
  return { root, home, target, io, put, run, out, exportTo, removeFrom, text: () => out.join('\n') }
}
type Rig = ReturnType<typeof rig>

/** Every file and folder under `dir` with the hash of each file: the tree as bytes. */
const tree = (dir: string): Record<string, string> => {
  const found: Record<string, string> = {}
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      const r = `${rel}/${e.name}`
      if (e.isSymbolicLink()) found[r] = 'link'
      else if (e.isDirectory()) {
        found[r] = 'dir'
        walk(p, r)
      } else found[r] = createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    }
  }
  walk(dir, '')
  return found
}
const skillFile = (r: Rig, folder: string) => path.join(r.target, folder, 'SKILL.md')
const manifest = (r: Rig) =>
  fs.existsSync(skillsExportFile(r.home))
    ? (JSON.parse(fs.readFileSync(skillsExportFile(r.home), 'utf8')) as {
        targets: Record<string, Record<string, unknown>>
      })
    : undefined

describe('a dry run', () => {
  test('writes nothing, shows each action with the whole description and the --apply command', async () => {
    const r = rig()
    r.put('releaseTriage')
    r.put('slackDigest')
    const home = tree(r.home)
    assert.equal(await r.exportTo(), 0)
    assert.deepEqual(tree(r.home), home)
    assert.deepEqual(tree(r.target), {})
    assert.equal(fs.existsSync(skillsExportFile(r.home)), false)
    const text = r.text()
    assert.match(text, /a dry run: nothing is written/)
    assert.match(text, /create {4}toolscript-release-triage\n {12}description: Does the releaseTriage job/)
    assert.ok(text.includes(DESC('slackDigest')))
    assert.match(text, /total: \d+ characters of names and descriptions/)
    assert.match(text, /npx -y toolscript-mcp skills export --to "[^"]+" --apply/)
    assert.ok(text.includes('shows twice'))
  })

  test('a project target says that a repository shares it', async () => {
    const r = rig()
    r.put('releaseTriage')
    assert.equal(await r.run('export', '--to', 'project'), 0)
    assert.ok(r.text().includes('A repository shares .claude/skills'))
    assert.ok(r.text().includes(path.join(r.root, '.claude', 'skills')))
    assert.equal(fs.existsSync(path.join(r.root, '.claude')), false)
  })

  test('shows what is not exported and why', async () => {
    const r = rig()
    r.put('good')
    r.put('shorty', 'async () => 1', 'Too short.')
    assert.equal(await r.exportTo(), 0)
    assert.ok(r.text().includes('not exported: shorty (its description is shorter than 20 characters)'))
  })
})

describe('apply', () => {
  test('writes one folder and one file for each function, and the manifest', async () => {
    const r = rig()
    r.put('releaseTriage')
    r.put('slackDigest')
    assert.equal(await r.exportTo('--apply'), 0, r.text())
    const t = tree(r.target)
    assert.deepEqual(Object.keys(t).sort(), [
      '/toolscript-release-triage',
      '/toolscript-release-triage/SKILL.md',
      '/toolscript-slack-digest',
      '/toolscript-slack-digest/SKILL.md',
    ])
    const text = fs.readFileSync(skillFile(r, 'toolscript-release-triage'), 'utf8')
    assert.ok(text.startsWith('---\nname: toolscript-release-triage\n'))
    assert.ok(text.includes('return await lib.releaseTriage({ id: … })'))
    assert.ok(!text.includes('async'))
    const m = manifest(r)!
    assert.deepEqual(Object.keys(m.targets), [path.resolve(r.target)])
    assert.deepEqual(Object.keys(m.targets[path.resolve(r.target)]!), [
      'toolscript-release-triage',
      'toolscript-slack-digest',
    ])
  })

  test('apply twice writes once', async () => {
    const r = rig()
    r.put('releaseTriage')
    await r.exportTo('--apply')
    const before = { target: tree(r.target), home: tree(r.home) }
    const stamps = [skillFile(r, 'toolscript-release-triage'), skillsExportFile(r.home)].map(
      f => fs.statSync(f).mtimeMs,
    )
    assert.equal(await r.exportTo('--apply'), 0)
    assert.ok(r.text().includes('nothing to change'))
    assert.deepEqual({ target: tree(r.target), home: tree(r.home) }, before)
    assert.deepEqual(
      [skillFile(r, 'toolscript-release-triage'), skillsExportFile(r.home)].map(f => fs.statSync(f).mtimeMs),
      stamps,
    )
  })

  test('nothing is written outside the skill files and the manifest', async () => {
    const r = rig()
    r.put('releaseTriage')
    const outside = path.join(r.root, 'outside.txt')
    fs.writeFileSync(outside, 'keep')
    const homeBefore = tree(r.home)
    await r.exportTo('--apply')
    const rootTree = tree(r.root)
    const added = Object.keys(rootTree).filter(
      p => !(p.slice('/home'.length) in homeBefore) && p.startsWith('/home') && p !== '/home',
    )
    assert.deepEqual(
      added.map(p => path.basename(p)),
      ['skills-export.json'],
    )
    assert.deepEqual(
      Object.keys(rootTree)
        .filter(p => p.startsWith('/target/'))
        .sort(),
      ['/target/toolscript-release-triage', '/target/toolscript-release-triage/SKILL.md'],
    )
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep')
    assert.equal(
      Object.keys(rootTree).some(p => p.endsWith('.tmp') || p.endsWith('.lock')),
      false,
    )
  })

  test('a folder of the person is never touched, also among 20 skills of theirs', async () => {
    const r = rig()
    for (let i = 0; i < 20; i++) {
      fs.mkdirSync(path.join(r.target, `mine-${i}`))
      fs.writeFileSync(path.join(r.target, `mine-${i}`, 'SKILL.md'), `mine ${i}`)
    }
    fs.mkdirSync(path.join(r.target, 'toolscript-release-triage'))
    fs.writeFileSync(path.join(r.target, 'toolscript-release-triage', 'SKILL.md'), 'the skill of the person')
    fs.mkdirSync(path.join(r.target, 'toolscript-empty-one'))
    r.put('releaseTriage')
    r.put('emptyOne')
    const before = tree(r.target)
    assert.equal(await r.exportTo('--apply'), 0, r.text())
    assert.deepEqual(tree(r.target), before)
    assert.ok(r.text().includes('skip      toolscript-release-triage: the folder exists and is not ours'))
    assert.equal(manifest(r), undefined, 'no skill of ours, so no manifest')
    // remove never touches them either
    assert.equal(await r.removeFrom('--apply'), 0)
    assert.deepEqual(tree(r.target), before)
  })

  test('a file changed by hand is kept by export and by remove', async () => {
    const r = rig()
    r.put('releaseTriage')
    await r.exportTo('--apply')
    fs.writeFileSync(skillFile(r, 'toolscript-release-triage'), 'my own words')
    r.put('releaseTriage', 'async ({ id, more }) => id') // the skill text changes too
    assert.equal(await r.exportTo('--apply'), 0, r.text())
    assert.ok(r.text().includes('was changed by hand, so it is kept'))
    assert.equal(fs.readFileSync(skillFile(r, 'toolscript-release-triage'), 'utf8'), 'my own words')
    assert.equal(await r.removeFrom('--apply'), 0)
    assert.equal(fs.readFileSync(skillFile(r, 'toolscript-release-triage'), 'utf8'), 'my own words')
    assert.ok(r.text().includes('was changed by hand, so it is kept'))
    assert.equal(
      Object.keys(manifest(r)!.targets[path.resolve(r.target)]!).length,
      1,
      'the entry stays, so remove can run again',
    )
    // a function that is gone does not remove it either
    fs.rmSync(path.join(functionsFolder(r.home), 'releaseTriage.md'))
    await r.exportTo('--apply')
    assert.equal(fs.readFileSync(skillFile(r, 'toolscript-release-triage'), 'utf8'), 'my own words')
  })

  test('remove leaves the tree as it was before the first export', async () => {
    const r = rig()
    fs.mkdirSync(path.join(r.target, 'mine'))
    fs.writeFileSync(path.join(r.target, 'mine', 'SKILL.md'), 'mine')
    r.put('releaseTriage')
    r.put('slackDigest')
    const before = { target: tree(r.target), home: tree(r.home) }
    await r.exportTo('--apply')
    assert.notDeepEqual(tree(r.target), before.target)
    assert.equal(await r.removeFrom(), 0)
    assert.match(r.text(), /a dry run/)
    assert.equal(Object.keys(tree(r.target)).length, 6, 'a dry run of remove removes nothing')
    assert.equal(await r.removeFrom('--apply'), 0, r.text())
    assert.deepEqual({ target: tree(r.target), home: tree(r.home) }, before)
  })

  test('a folder that holds another file stays when its skill is removed, and is named', async () => {
    const r = rig()
    r.put('releaseTriage')
    await r.exportTo('--apply')
    fs.writeFileSync(path.join(r.target, 'toolscript-release-triage', 'notes.txt'), 'the notes of the person')
    assert.equal(await r.removeFrom('--apply'), 0)
    assert.equal(fs.existsSync(skillFile(r, 'toolscript-release-triage')), false)
    assert.equal(
      fs.readFileSync(path.join(r.target, 'toolscript-release-triage', 'notes.txt'), 'utf8'),
      'the notes of the person',
    )
    assert.ok(r.text().includes('the folder holds other files, so it stays'))
  })

  test('a function that is edited, renamed and deleted after the export', async () => {
    const r = rig()
    r.put('alpha')
    r.put('beta')
    r.put('gamma')
    await r.exportTo('--apply')
    r.put('alpha', 'async ({ id }) => id + 1', 'A new sentence for the alpha job, which is still a good one.')
    fs.rmSync(path.join(functionsFolder(r.home), 'beta.md'))
    fs.renameSync(path.join(functionsFolder(r.home), 'gamma.md'), path.join(functionsFolder(r.home), 'gamma-file.md'))
    fs.writeFileSync(
      path.join(functionsFolder(r.home), 'gamma-file.md'),
      formatFunction({ name: 'delta', description: DESC('delta'), code: 'async ({ id }) => id' }),
    )
    assert.equal(await r.exportTo('--apply'), 0, r.text())
    assert.deepEqual(Object.keys(tree(r.target)).sort(), [
      '/toolscript-alpha',
      '/toolscript-alpha/SKILL.md',
      '/toolscript-delta',
      '/toolscript-delta/SKILL.md',
    ])
    assert.ok(fs.readFileSync(skillFile(r, 'toolscript-alpha'), 'utf8').includes('A new sentence for the alpha job'))
    assert.deepEqual(Object.keys(manifest(r)!.targets[path.resolve(r.target)]!), [
      'toolscript-alpha',
      'toolscript-delta',
    ])
  })

  test('a person who deleted our file gets it back, and a deleted folder too', async () => {
    const r = rig()
    r.put('alpha')
    r.put('beta')
    await r.exportTo('--apply')
    fs.rmSync(skillFile(r, 'toolscript-alpha'))
    fs.rmSync(path.join(r.target, 'toolscript-beta'), { recursive: true })
    assert.equal(await r.exportTo('--apply'), 0, r.text())
    assert.equal(Object.keys(tree(r.target)).length, 4)
  })

  test('a link or a junction is refused, and nothing is written through it', async () => {
    const r = rig()
    const real = path.join(r.root, 'real')
    fs.mkdirSync(real)
    fs.writeFileSync(path.join(real, 'SKILL.md'), 'real')
    fs.symlinkSync(real, path.join(r.target, 'toolscript-alpha'), 'junction')
    r.put('alpha')
    const before = tree(real)
    assert.equal(await r.exportTo('--apply'), 0, r.text())
    assert.ok(r.text().includes('skip      toolscript-alpha: it is a link or not a folder'))
    assert.deepEqual(tree(real), before)
    assert.equal(manifest(r), undefined)
  })

  test('a SKILL.md that is a link is refused, in our own folder', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    const file = skillFile(r, 'toolscript-alpha')
    const elsewhere = path.join(r.root, 'elsewhere.md')
    fs.writeFileSync(elsewhere, 'elsewhere')
    fs.rmSync(file)
    try {
      fs.symlinkSync(elsewhere, file, 'file')
    } catch {
      return // a file link needs a right that this system does not give
    }
    r.put('alpha', 'async ({ id, more }) => id')
    await r.exportTo('--apply')
    assert.ok(r.text().includes('SKILL.md is a link'))
    assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'elsewhere')
    await r.removeFrom('--apply')
    assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'elsewhere')
  })

  test('a target that does not exist: an absolute folder is refused, user and project are made', async () => {
    const r = rig()
    r.put('alpha')
    const missing = path.join(r.root, 'missing')
    assert.equal(await r.run('export', '--to', missing, '--apply'), 1)
    assert.equal(fs.existsSync(missing), false)
    const config = path.join(r.root, 'claude-config')
    const io = { ...r.io, env: { CLAUDE_CONFIG_DIR: config } }
    assert.equal(await runSkills(['export', '--apply'], io, r.root), 0, r.text())
    assert.ok(fs.existsSync(path.join(config, 'skills', 'toolscript-alpha', 'SKILL.md')))
    assert.equal(await r.run('export', '--to', 'project', '--apply'), 0, r.text())
    assert.ok(fs.existsSync(path.join(r.root, '.claude', 'skills', 'toolscript-alpha', 'SKILL.md')))
    const m = manifest(r)!
    assert.deepEqual(
      Object.keys(m.targets).sort(),
      [path.join(config, 'skills'), path.join(r.root, '.claude', 'skills')].sort(),
    )
  })

  test('a relative --to and a target that is a file are refused', async () => {
    const r = rig()
    r.put('alpha')
    assert.equal(await r.run('export', '--to', 'relative/dir'), 2)
    const file = path.join(r.root, 'afile')
    fs.writeFileSync(file, 'x')
    assert.equal(await r.run('export', '--to', file, '--apply'), 1)
    assert.equal(fs.readFileSync(file, 'utf8'), 'x')
  })

  test('two exports at once leave one true state', async () => {
    const r = rig()
    r.put('alpha')
    r.put('beta')
    const other = { ...r.io, print: () => {} }
    const codes = await Promise.all([
      runSkills(['export', '--to', r.target, '--apply'], other, r.root),
      runSkills(['export', '--to', r.target, '--apply'], r.io, r.root),
    ])
    assert.ok(codes.includes(0), codes.join())
    assert.deepEqual(Object.keys(tree(r.target)).sort(), [
      '/toolscript-alpha',
      '/toolscript-alpha/SKILL.md',
      '/toolscript-beta',
      '/toolscript-beta/SKILL.md',
    ])
    assert.deepEqual(Object.keys(manifest(r)!.targets[path.resolve(r.target)]!), [
      'toolscript-alpha',
      'toolscript-beta',
    ])
    assert.equal(fs.existsSync(`${skillsExportFile(r.home)}.lock`), false)
    // a stale lock names itself and stops the command
    fs.writeFileSync(`${skillsExportFile(r.home)}.lock`, '')
    r.put('gamma')
    assert.equal(await r.exportTo('--apply'), 1)
    assert.ok(r.text().includes('another skills export or remove is running'))
    assert.equal(fs.existsSync(skillFile(r, 'toolscript-gamma')), false)
  })
})

describe('the folders that export made', () => {
  test('remove takes the folders that export made, and the tree is as it was', async () => {
    const r = rig()
    r.put('alpha')
    const before = tree(r.root)
    assert.equal(await r.run('export', '--to', 'project', '--apply'), 0, r.text())
    assert.ok(fs.existsSync(path.join(r.root, '.claude', 'skills', 'toolscript-alpha', 'SKILL.md')))
    assert.equal(await r.run('remove', '--to', 'project'), 0)
    assert.ok(r.text().includes('folders that export made'))
    assert.ok(fs.existsSync(path.join(r.root, '.claude', 'skills')), 'a dry run removes nothing')
    assert.equal(await r.run('remove', '--to', 'project', '--apply'), 0, r.text())
    assert.deepEqual(tree(r.root), before)
    assert.equal(fs.existsSync(path.join(r.root, '.claude')), false)
  })

  test('a folder of the person inside .claude stays, and so does the folder that holds it', async () => {
    const r = rig()
    r.put('alpha')
    await r.run('export', '--to', 'project', '--apply')
    fs.writeFileSync(path.join(r.root, '.claude', 'settings.json'), '{}')
    fs.mkdirSync(path.join(r.root, '.claude', 'skills', 'mine'))
    assert.equal(await r.run('remove', '--to', 'project', '--apply'), 0, r.text())
    assert.ok(fs.existsSync(path.join(r.root, '.claude', 'settings.json')))
    assert.ok(fs.existsSync(path.join(r.root, '.claude', 'skills', 'mine')))
    assert.ok(r.text().includes('it is not empty'))
    assert.equal(manifest(r), undefined)
  })

  test('a folder that was there before is not ours to remove', async () => {
    const r = rig()
    r.put('alpha')
    fs.mkdirSync(path.join(r.root, '.claude'))
    await r.run('export', '--to', 'project', '--apply')
    await r.run('remove', '--to', 'project', '--apply')
    assert.ok(fs.existsSync(path.join(r.root, '.claude')), 'only .claude/skills was made')
    assert.equal(fs.existsSync(path.join(r.root, '.claude', 'skills')), false)
  })

  test('a made list that names a folder outside the target is never used to remove it', async () => {
    const r = rig()
    r.put('alpha')
    await r.run('export', '--to', 'project', '--apply')
    const outside = path.join(r.root, 'victim')
    fs.mkdirSync(outside)
    const m = JSON.parse(fs.readFileSync(skillsExportFile(r.home), 'utf8'))
    const key = path.join(r.root, '.claude', 'skills')
    m.made[key] = [...m.made[key], outside, r.home, r.root]
    fs.writeFileSync(skillsExportFile(r.home), JSON.stringify(m))
    await r.run('remove', '--to', 'project', '--apply')
    assert.ok(fs.existsSync(outside) && fs.existsSync(r.home) && fs.existsSync(r.root))
    assert.ok(r.text().includes('not the target or a parent of it'))
  })
})

describe('a file swapped in after the check is never removed or overwritten', () => {
  const swapAt = (change: (file: string) => void) => {
    let done = false
    testSeam.current = (stage, file) => {
      if (done || stage !== 'before-aside') return
      done = true
      change(file)
    }
  }
  const leftovers = (dir: string) => Object.keys(tree(dir)).filter(p => p.endsWith('.aside') || p.endsWith('.tmp'))

  test('remove keeps a file that was swapped in', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    swapAt(file => fs.writeFileSync(file, 'swapped in'))
    try {
      assert.equal(await r.removeFrom('--apply'), 0, r.text())
    } finally {
      testSeam.current = undefined
    }
    assert.equal(fs.readFileSync(skillFile(r, 'toolscript-alpha'), 'utf8'), 'swapped in')
    assert.deepEqual(leftovers(r.target), [])
    assert.ok(r.text().includes('it changed while the command ran'))
    assert.equal(Object.keys(manifest(r)!.targets[path.resolve(r.target)]!).length, 1)
  })

  test('export keeps a file that was swapped in, and writes no new one over it', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    r.put('alpha', 'async ({ id, more }) => id')
    swapAt(file => fs.writeFileSync(file, 'swapped in'))
    try {
      assert.equal(await r.exportTo('--apply'), 0, r.text())
    } finally {
      testSeam.current = undefined
    }
    assert.equal(fs.readFileSync(skillFile(r, 'toolscript-alpha'), 'utf8'), 'swapped in')
    assert.deepEqual(leftovers(r.target), [])
  })

  test('a link swapped in is put back and its target is not touched', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    const elsewhere = path.join(r.root, 'elsewhere.md')
    fs.writeFileSync(elsewhere, 'elsewhere')
    let linked = true
    swapAt(file => {
      fs.rmSync(file)
      try {
        fs.symlinkSync(elsewhere, file, 'file')
      } catch {
        linked = false
        fs.writeFileSync(file, 'no link here')
      }
    })
    try {
      await r.removeFrom('--apply')
    } finally {
      testSeam.current = undefined
    }
    assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'elsewhere')
    assert.ok(fs.existsSync(skillFile(r, 'toolscript-alpha')))
    assert.equal(fs.lstatSync(skillFile(r, 'toolscript-alpha')).isSymbolicLink(), linked)
    assert.deepEqual(leftovers(r.target), [])
  })

  test('a folder swapped in for ours holds its files, so rmdir leaves it', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    swapAt(() => fs.writeFileSync(path.join(r.target, 'toolscript-alpha', 'notes.txt'), 'the notes'))
    try {
      await r.removeFrom('--apply')
    } finally {
      testSeam.current = undefined
    }
    assert.equal(fs.readFileSync(path.join(r.target, 'toolscript-alpha', 'notes.txt'), 'utf8'), 'the notes')
  })
})

describe('a manifest that cannot be saved', () => {
  const eperm = (): never => {
    throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
  }
  const failSaves = (times: number) => {
    let left = times
    testSeam.current = stage => {
      if (stage === 'manifest-save' && left-- > 0) eperm()
    }
  }

  test('a save that is blocked a few times is tried again and works', async () => {
    const r = rig()
    r.put('alpha')
    failSaves(3)
    try {
      assert.equal(await r.exportTo('--apply'), 0, r.text())
    } finally {
      testSeam.current = undefined
    }
    assert.ok(fs.existsSync(skillFile(r, 'toolscript-alpha')))
    assert.deepEqual(Object.keys(manifest(r)!.targets[path.resolve(r.target)]!), ['toolscript-alpha'])
  })

  test('a save that always fails undoes a create, and nothing is changed', async () => {
    const r = rig()
    r.put('alpha')
    const before = { home: tree(r.home), target: tree(r.target) }
    failSaves(Infinity)
    try {
      assert.equal(await r.exportTo('--apply'), 1)
    } finally {
      testSeam.current = undefined
    }
    assert.deepEqual({ home: tree(r.home), target: tree(r.target) }, before)
    assert.match(r.text(), /the manifest .* could not be written .*nothing was changed for toolscript-alpha/)
  })

  test('a save that always fails puts back a file that an update moved aside', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    r.put('alpha', 'async ({ id, more }) => id')
    const before = { home: tree(r.home), target: tree(r.target) }
    failSaves(Infinity)
    try {
      assert.equal(await r.exportTo('--apply'), 1)
    } finally {
      testSeam.current = undefined
    }
    assert.deepEqual({ home: tree(r.home), target: tree(r.target) }, before)
  })

  test('a save that always fails puts back a file that a remove moved aside', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    const before = { home: tree(r.home), target: tree(r.target) }
    failSaves(Infinity)
    try {
      assert.equal(await r.removeFrom('--apply'), 1)
    } finally {
      testSeam.current = undefined
    }
    assert.deepEqual({ home: tree(r.home), target: tree(r.target) }, before)
    assert.ok(r.text().includes('could not be written'))
  })

  test('a first export whose folders cannot be recorded changes nothing', async () => {
    const r = rig()
    r.put('alpha')
    const before = tree(r.root)
    failSaves(Infinity)
    try {
      assert.equal(await r.run('export', '--to', 'project', '--apply'), 1)
    } finally {
      testSeam.current = undefined
    }
    assert.deepEqual(tree(r.root), before)
  })

  test('two exports at once, each with the manifest held open during the other save, leave one true state', async () => {
    const r = rig()
    r.put('alpha')
    r.put('beta')
    // Another process holds the manifest open for the first two saves, as a scanner does, then lets go: the save is tried again.
    const held: number[] = []
    let saves = 0
    testSeam.current = (stage, file) => {
      if (stage !== 'manifest-save') return
      saves++
      if (saves === 3) for (const fd of held.splice(0)) fs.closeSync(fd)
      if (saves > 2 || !fs.existsSync(file)) return
      try {
        held.push(fs.openSync(file, 'r'))
      } catch {
        /* a file that cannot be opened is not held */
      }
    }
    let codes: number[]
    try {
      const quiet = { ...r.io, print: () => {} }
      codes = await Promise.all([
        runSkills(['export', '--to', r.target, '--apply'], quiet, r.root),
        runSkills(['export', '--to', r.target, '--apply'], r.io, r.root),
      ])
    } finally {
      testSeam.current = undefined
      for (const fd of held) fs.closeSync(fd)
    }
    assert.ok(codes.includes(0), codes.join())
    assert.equal(
      fs.existsSync(skillFile(r, 'toolscript-alpha')) && fs.existsSync(skillFile(r, 'toolscript-beta')),
      true,
    )
    assert.deepEqual(Object.keys(manifest(r)!.targets[path.resolve(r.target)]!), [
      'toolscript-alpha',
      'toolscript-beta',
    ])
  })

  test('a second command that cannot take the lock fails at once and changes nothing', async () => {
    const r = rig()
    r.put('alpha')
    fs.mkdirSync(path.dirname(skillsExportFile(r.home)), { recursive: true })
    fs.writeFileSync(`${skillsExportFile(r.home)}.lock`, '')
    const before = { home: tree(r.home), target: tree(r.target) }
    const started = Date.now()
    assert.equal(await r.exportTo('--apply'), 1)
    assert.ok(Date.now() - started < 1500, 'no wait for a lock that is held')
    assert.deepEqual({ home: tree(r.home), target: tree(r.target) }, before)
    assert.ok(r.text().includes('changed nothing'))
  })
})

describe('an update that cannot place the new file', () => {
  const setup = async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    const text = fs.readFileSync(skillFile(r, 'toolscript-alpha'), 'utf8')
    r.put('alpha', 'async ({ id, more }) => id')
    return { r, text, before: { home: tree(r.home), target: tree(r.target) } }
  }
  const fault = (partial: boolean) => {
    testSeam.current = (stage, file) => {
      if (stage === 'link-new') throw Object.assign(new Error('EPERM: no hard links here'), { code: 'EPERM' })
      if (stage === 'copy-new') {
        if (partial) fs.writeFileSync(file, 'a partial file')
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      }
    }
  }

  for (const partial of [false, true])
    test(`a copy that fails ${partial ? 'after it wrote a part' : 'at once'} puts the old file back`, async () => {
      const { r, text, before } = await setup()
      fault(partial)
      try {
        assert.equal(await r.exportTo('--apply'), 1)
      } finally {
        testSeam.current = undefined
      }
      assert.equal(fs.readFileSync(skillFile(r, 'toolscript-alpha'), 'utf8'), text)
      assert.deepEqual({ home: tree(r.home), target: tree(r.target) }, before)
      assert.ok(r.text().includes('failed    toolscript-alpha'), r.text())
    })

  test('a copy that finds a new file in the place keeps that file and names the old one', async () => {
    const { r } = await setup()
    testSeam.current = (stage, file) => {
      if (stage === 'link-new') throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      if (stage === 'copy-new') {
        fs.writeFileSync(file, 'new by hand')
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
      }
    }
    try {
      assert.equal(await r.exportTo('--apply'), 1)
    } finally {
      testSeam.current = undefined
    }
    assert.equal(fs.readFileSync(skillFile(r, 'toolscript-alpha'), 'utf8'), 'new by hand')
  })
})

describe('a manifest that a later command would refuse is not written', () => {
  test('an export that would make it too big refuses, and nothing is changed', async () => {
    const r = rig()
    r.put('alpha')
    const entry = { function: 'a', skill: 'a'.repeat(64), source: 'b'.repeat(64) }
    const targets = Object.fromEntries(
      Array.from({ length: 64 }, (_, i) => [path.join(r.root, `other${i}`), { 'toolscript-a': entry }]),
    )
    fs.mkdirSync(path.dirname(skillsExportFile(r.home)), { recursive: true })
    fs.writeFileSync(skillsExportFile(r.home), JSON.stringify({ version: 1, targets }))
    const before = { home: tree(r.home), target: tree(r.target) }
    assert.equal(await r.exportTo('--apply'), 1)
    assert.deepEqual({ home: tree(r.home), target: tree(r.target) }, before)
    assert.match(r.text(), /could not be written \(.*65 targets, more than the 64/)
    assert.ok(r.text().includes('nothing was changed for toolscript-alpha'))
  })
})

describe('a file that a stopped command left', () => {
  const ASIDE = 'SKILL.md.4242.3f2504e0-4f89-41d3-9a0c-0305e82c3301.aside'

  test('export, remove and a dry run name it and never delete it', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    const aside = path.join(r.target, 'toolscript-alpha', ASIDE)
    fs.writeFileSync(aside, 'left behind')
    assert.equal(await r.exportTo(), 0)
    assert.ok(r.text().includes(`toolscript-alpha/${ASIDE}`), r.text())
    assert.equal(await r.exportTo('--apply'), 0)
    assert.ok(r.text().includes(ASIDE))
    assert.equal(fs.readFileSync(aside, 'utf8'), 'left behind')
    assert.equal(await r.removeFrom('--apply'), 0)
    assert.ok(r.text().includes(ASIDE))
    assert.equal(fs.readFileSync(aside, 'utf8'), 'left behind', 'the file is kept, and so is the folder that holds it')
    assert.equal(fs.existsSync(skillFile(r, 'toolscript-alpha')), false)
  })

  test('a read that fails puts the swapped file back', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    const text = fs.readFileSync(skillFile(r, 'toolscript-alpha'), 'utf8')
    let once = true
    testSeam.current = stage => {
      if (stage === 'read-aside' && once) {
        once = false
        throw new Error('EIO: the read failed')
      }
    }
    try {
      assert.equal(await r.removeFrom('--apply'), 1)
    } finally {
      testSeam.current = undefined
    }
    assert.equal(fs.readFileSync(skillFile(r, 'toolscript-alpha'), 'utf8'), text)
    assert.deepEqual(
      Object.keys(tree(r.target)).filter(p => p.endsWith('.aside')),
      [],
    )
    assert.ok(r.text().includes('failed    toolscript-alpha'))
  })
})

describe('a description that names a server tool is not exported', () => {
  test('it is named as not exported, with the reason, and nothing is written for it', async () => {
    const r = rig()
    r.put('alpha')
    r.put('beta', 'async () => 1', 'Calls mcp__atlassian__search for the release cut of the team.')
    assert.equal(await r.exportTo('--apply'), 0, r.text())
    assert.ok(
      r.text().includes('not exported: beta (its description names a server tool, and a shared folder must not)'),
    )
    assert.deepEqual(Object.keys(tree(r.target)).sort(), ['/toolscript-alpha', '/toolscript-alpha/SKILL.md'])
  })
})

describe('a manifest that cannot be trusted stops the command with nothing changed', () => {
  const victim = (r: Rig) => {
    const file = path.join(r.root, 'victim', 'SKILL.md')
    fs.mkdirSync(path.dirname(file))
    fs.writeFileSync(file, 'victim')
    return file
  }
  const bad: [string, (r: Rig, victim: string) => string][] = [
    ['cut', () => '{"version":1,"targets":{"/x":{'],
    ['too long', () => `{"version":1,"targets":{},"pad":"${'x'.repeat(70_000)}"}`],
    [
      'a folder with ..',
      (r, v) =>
        JSON.stringify({
          version: 1,
          targets: {
            [path.resolve(r.target)]: {
              '..': {
                function: 'a',
                skill: createHash('sha256').update('victim').digest('hex'),
                source: 'a'.repeat(64),
              },
            },
          },
        }),
    ],
    [
      'another folder of the target',
      (r, v) =>
        JSON.stringify({
          version: 1,
          targets: {
            [path.resolve(r.target)]: {
              '../victim': {
                function: 'a',
                skill: createHash('sha256').update('victim').digest('hex'),
                source: 'a'.repeat(64),
              },
            },
          },
        }),
    ],
  ]
  for (const [label, make] of bad)
    test(label, async () => {
      const r = rig()
      r.put('alpha')
      const v = victim(r)
      fs.mkdirSync(path.dirname(skillsExportFile(r.home)), { recursive: true })
      fs.writeFileSync(skillsExportFile(r.home), make(r, v))
      const before = { root: tree(r.root) }
      for (const args of [['export', '--apply'], ['export'], ['remove', '--apply']]) {
        assert.equal(await r.run(...args, ...['--to', r.target]), 1, args.join(' '))
        assert.ok(r.text().includes('did not run'), r.text())
      }
      assert.deepEqual({ root: tree(r.root) }, before)
      assert.equal(fs.readFileSync(v, 'utf8'), 'victim')
    })

  test('an entry for another target is never used for this one', async () => {
    const r = rig()
    r.put('alpha')
    await r.exportTo('--apply')
    const other = path.join(r.root, 'other')
    fs.mkdirSync(other)
    assert.equal(await r.run('remove', '--to', other, '--apply'), 0)
    assert.ok(r.text().includes('nothing to remove'))
    assert.ok(fs.existsSync(skillFile(r, 'toolscript-alpha')))
  })
})

describe('the target of --to', () => {
  test('user is the skills folder of CLAUDE_CONFIG_DIR or of ~/.claude, project the one of the folder', () => {
    assert.deepEqual(resolveTarget(undefined, {}, '/home/u', '/work'), {
      path: path.resolve('/home/u/.claude/skills'),
      word: 'user',
    })
    assert.deepEqual(resolveTarget('user', { CLAUDE_CONFIG_DIR: '/cfg' }, '/home/u', '/work'), {
      path: path.resolve('/cfg/skills'),
      word: 'user',
    })
    assert.deepEqual(resolveTarget('project', {}, '/home/u', '/work'), {
      path: path.resolve('/work/.claude/skills'),
      word: 'project',
    })
    assert.equal(typeof resolveTarget('rel', {}, '/h', '/w'), 'string')
  })
})
