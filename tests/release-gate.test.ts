import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  collect,
  decide,
  expectedJobs,
  LIMITS,
  renderErrors,
  renderLines,
  unreadable,
  UPGRADE_STEP,
} from '../scripts/release-gate.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SCRIPT = path.join(REPO, 'scripts', 'release-gate.mjs')
const read = (...parts: string[]) => fs.readFileSync(path.join(REPO, ...parts), 'utf8')
const FIXTURE = JSON.parse(read('tests', 'fixtures', 'release-gate', 'v1.1.4.json'))
const CANDIDATE: string = FIXTURE.candidate
const V112 = '1381adb3028bfacd2ec3406a675ee22727763ffc'
const V113 = '0ecd7446f1467d4e490afbd8f4f7ca18aecc836d'

const snapshot = (change?: (s: any) => void) => {
  const s = structuredClone(FIXTURE)
  change?.(s)
  return s
}
const judge = (change?: (s: any) => void) => decide(snapshot(change))
const named = (run: any, name: string) => run.jobs.find((j: any) => j.name === name)

describe('expected jobs', () => {
  test('the nine jobs of a schedule are pinned: a change of the matrix is a deliberate edit of this test', () => {
    const { flakes, baseline, base } = expectedJobs(FIXTURE.tags, CANDIDATE)
    assert.deepEqual(flakes, [
      'flakes ubuntu-latest node 22.13',
      'flakes ubuntu-latest node 24',
      'flakes macos-latest node 22.13',
      'flakes macos-latest node 24',
      'flakes windows-latest node 22.13',
      'flakes windows-latest node 24',
    ])
    assert.deepEqual(baseline, [
      'baseline ubuntu-latest node 24',
      'baseline macos-latest node 24',
      'baseline windows-latest node 24',
    ])
    assert.equal(base.ref, 'v1.1.3')
  })

  test('the step that proves the upgrade result is the name in stress.yml, once', () => {
    const text = read('.github', 'workflows', 'stress.yml')
    assert.equal(text.split('- name: ' + UPGRADE_STEP + '\n').length - 1, 1)
  })
})

describe('passing rows', () => {
  test('the two-run fixture of v1.1.4 passes with base v1.1.3', () => {
    const d = judge()
    assert.equal(d.ok, true)
    assert.deepEqual(d.base, { tag: 'v1.1.3', sha: V113 })
    assert.equal(d.flakes.run.id, 49315816339)
    assert.equal(d.baseline.run.id, 49316774157)
    assert.deepEqual(d.warnings, [])
    assert.deepEqual(d.problems, [])
  })

  test('one weekly run with all nine jobs passes', () => {
    const d = judge(s => {
      const [flakes, baseline] = s.runs
      flakes.event = 'schedule'
      flakes.jobs.push(...baseline.jobs.filter((j: any) => j.name !== 'plan'))
      flakes.plan = baseline.plan
      s.runs = [flakes]
    })
    assert.equal(d.ok, true)
    assert.equal(d.flakes.run.id, d.baseline.run.id)
  })

  test('a rerun after v<version> exists at the candidate still compares with the release before it', () => {
    const d = judge(s => s.tags.push({ name: 'v1.1.4', sha: CANDIDATE }))
    assert.equal(d.ok, true)
    assert.equal(d.base.tag, 'v1.1.3')
  })

  test('a newer partial run beside the green full run never decides and never blocks', () => {
    const d = judge(s => {
      const part = structuredClone(s.runs[0])
      part.id += 1000
      part.createdAt = '2026-12-14T16:00:00Z'
      part.jobs = part.jobs.slice(0, 2)
      s.runs.push(part)
    })
    assert.equal(d.ok, true)
    assert.equal(d.flakes.run.id, 49315816339)
  })

  test('a red full run and then a fresh green full run at the same commit pass, with a warning that links the red run', () => {
    const d = judge(s => {
      const red = structuredClone(s.runs[0])
      red.id -= 1000
      red.url = red.url.replace('49315816339', String(red.id))
      red.createdAt = '2026-12-14T10:00:00Z'
      named(red, 'flakes macos-latest node 24').conclusion = 'failure'
      s.runs.push(red)
    })
    assert.equal(d.ok, true)
    assert.equal(d.warnings.length, 1)
    assert.match(d.warnings[0], /runs\/49315815339 was red \(failed\)/)
  })

  test('a run that is still in progress at the candidate is a warning', () => {
    const d = judge(s => {
      const running = structuredClone(s.runs[0])
      running.id += 1000
      running.status = 'in_progress'
      running.conclusion = null
      s.runs.push(running)
    })
    assert.equal(d.ok, true)
    assert.match(d.warnings[0], /still in_progress/)
  })

  test('a newer red full run beats an older green one', () => {
    const d = judge(s => {
      const red = structuredClone(s.runs[0])
      red.id += 1000
      red.createdAt = '2026-12-14T16:00:00Z'
      named(red, 'flakes macos-latest node 24').conclusion = 'failure'
      s.runs.push(red)
    })
    assert.equal(d.ok, false)
    assert.equal(d.flakes.code, 'failed')
  })
})

describe('refusals: one change to the passing fixture, one reason code', () => {
  const rows: [string, 'flakes' | 'baseline', (s: any) => void][] = [
    ['missing', 'flakes', s => s.runs.shift()],
    ['stale', 'flakes', s => (s.runs[0].sha = 'e'.repeat(40))],
    ['untrusted', 'flakes', s => (s.runs[0].path = '.github/workflows/stress2.yml')],
    ['untrusted', 'flakes', s => (s.runs[0].branch = 'stress/x')],
    ['untrusted', 'flakes', s => (s.runs[0].event = 'push')],
    ['untrusted', 'flakes', s => (s.runs[0].headRepo = 'someone/toolscript-mcp')],
    ['partial', 'flakes', s => s.runs[0].jobs.splice(1, 1)],
    ['partial', 'baseline', s => s.runs[1].jobs.splice(1, 1)],
    ['skipped', 'flakes', s => (named(s.runs[0], 'flakes ubuntu-latest node 24').conclusion = 'skipped')],
    ['cancelled', 'flakes', s => (named(s.runs[0], 'flakes ubuntu-latest node 24').conclusion = 'cancelled')],
    ['failed', 'flakes', s => (named(s.runs[0], 'flakes ubuntu-latest node 24').conclusion = 'failure')],
    [
      'failed',
      'flakes',
      s => {
        const job = named(s.runs[0], 'flakes ubuntu-latest node 24')
        s.runs[0].jobs.push({ ...job, conclusion: 'failure' })
        job.attempt = 2
      },
    ],
    ['no-base-proof', 'baseline', s => (s.runs[1].plan = null)],
    ['no-base-proof', 'baseline', s => (s.runs[1].plan.v = 2)],
    ['no-base-proof', 'baseline', s => (s.runs[1].plan.head = 'd'.repeat(40))],
    [
      'no-base-proof',
      'baseline',
      s => {
        const plan = named(s.runs[1], 'plan')
        plan.attempt = 2
      },
    ],
    ['wrong-base', 'baseline', s => (s.runs[1].plan.baseline.sha = V112)],
    ['self-comparison', 'baseline', s => (s.runs[1].plan.baseline.sha = CANDIDATE)],
    ['no-upgrade-result', 'baseline', s => (named(s.runs[1], 'baseline ubuntu-latest node 24').steps = [])],
    [
      'no-upgrade-result',
      'baseline',
      s => (named(s.runs[1], 'baseline ubuntu-latest node 24').steps[0].conclusion = 'skipped'),
    ],
  ]
  for (const [row, [code, profile, change]] of rows.entries()) {
    test(code + ' (' + profile + ', row ' + (row + 1) + ')', () => {
      const d = judge(change)
      assert.equal(d.ok, false)
      assert.equal(d[profile].ok, false)
      assert.equal(d[profile].code, code)
      assert.ok(d[profile].reason.length > 0)
      const other = profile === 'flakes' ? 'baseline' : 'flakes'
      assert.equal(d[other].ok, true, 'the other profile is not touched by the change')
      assert.ok(renderErrors(d).some((line: string) => line.startsWith('::error::')))
      assert.match(renderLines(d).join('\n'), /release gate: REFUSED/)
    })
  }

  test('wrong-base names the dispatch with the base to use', () => {
    const d = judge(s => (s.runs[1].plan.baseline.sha = V112))
    assert.match(d.baseline.fix, /-f profile=baseline -f base=v1.1.3$/)
    assert.match(d.baseline.reason, /1381adb/)
  })

  test('version: the version of package.json is not above the previous release', () => {
    const d = judge(s => (s.version = '1.1.3'))
    assert.equal(d.ok, false)
    assert.equal(d.problems[0].code, 'version')
    assert.equal(d.flakes.ok, true)
  })

  test('version: v<version> at another commit is a refusal, not a base', () => {
    const d = judge(s => s.tags.push({ name: 'v1.1.4', sha: 'c'.repeat(40) }))
    assert.equal(d.ok, false)
    assert.equal(d.problems[0].code, 'version')
  })

  test('no-base: no release tag at another commit than the candidate', () => {
    const d = judge(s => (s.tags = [{ name: 'v1.1.4', sha: CANDIDATE }]))
    assert.equal(d.ok, false)
    assert.equal(d.problems[0].code, 'no-base')
    assert.equal(d.flakes.code, 'no-base')
    assert.equal(d.base, null)
  })

  test('unreadable: a snapshot that does not read is never a pass', () => {
    for (const change of [
      (s: any) => (s.runs = 'none'),
      (s: any) => (s.candidate = 'main'),
      (s: any) => delete s.runs[0].jobs[0].name,
      (s: any) => (s.runs[0].jobs[0].attempt = 0),
    ]) {
      const d = judge(change)
      assert.equal(d.ok, false)
      assert.equal(d.problems[0].code, 'unreadable')
    }
    assert.equal(decide(null).ok, false)
    assert.equal(unreadable('boom').flakes.code, 'unreadable')
  })
})

describe('collect', () => {
  const sha = CANDIDATE
  const raw = (id: number, created: string, other: string = sha) => ({
    id,
    html_url: 'https://github.com/yeeyon/toolscript-mcp/actions/runs/' + id,
    path: '.github/workflows/stress.yml',
    event: 'workflow_dispatch',
    head_branch: 'main',
    head_sha: other,
    status: 'completed',
    conclusion: 'success',
    created_at: created,
    repository: { full_name: 'yeeyon/toolscript-mcp', owner: { login: 'owner-login' } },
    head_repository: { full_name: 'yeeyon/toolscript-mcp' },
    actor: { login: 'actor-login', email: 'actor@example.com' },
    head_commit: { author: { email: 'author@example.com' } },
  })
  const rawJob = (job: any, run: number) => ({
    name: job.name,
    conclusion: job.conclusion,
    run_attempt: job.attempt,
    html_url: job.url,
    runner_name: 'runner-secret-name',
    check_run_url: 'https://api.github.com/token-url',
    steps: [
      { name: 'Set up job', conclusion: 'success' },
      ...job.steps,
      { name: 'Post checkout', conclusion: 'success' },
    ],
  })
  const serve = () => {
    const routes: string[] = []
    const downloads: number[] = []
    const jobsOf = (id: number) => FIXTURE.runs.find((r: any) => r.id === id).jobs.map((j: any) => rawJob(j, id))
    const get = async (route: string) => {
      routes.push(route)
      if (route.includes('/workflows/stress.yml/runs?head_sha='))
        return {
          total_count: 2,
          workflow_runs: [raw(49316774157, '2026-12-14T15:04:07Z'), raw(49315816339, '2026-12-14T14:59:42Z')],
        }
      if (route.includes('/workflows/stress.yml/runs?branch=main'))
        return {
          total_count: 3,
          workflow_runs: [
            raw(49316774157, '2026-12-14T15:04:07Z'),
            raw(49000000000, '2026-12-01T00:00:00Z', 'a'.repeat(40)),
          ],
        }
      const m = /runs\/(\d+)\/jobs/.exec(route)
      if (m) return { total_count: jobsOf(Number(m[1])).length, jobs: jobsOf(Number(m[1])) }
      throw new Error('unexpected route ' + route)
    }
    const download = async (id: number) => {
      downloads.push(id)
      return JSON.stringify(FIXTURE.runs[1].plan)
    }
    return { get, download, routes, downloads }
  }
  const input = { repo: 'yeeyon/toolscript-mcp', candidate: sha, version: '1.1.4', tags: FIXTURE.tags }

  test('builds a snapshot that decide passes, from GET routes of the repository only', async () => {
    const { get, download, routes, downloads } = serve()
    const s = await collect(get, download, input)
    assert.equal(decide(s).ok, true)
    assert.ok(routes.length <= 10)
    assert.ok(routes.every(r => r.startsWith('repos/yeeyon/toolscript-mcp/actions/')))
    assert.deepEqual(downloads, [49316774157])
    assert.equal(s.runs.length, 3)
    assert.deepEqual(s.runs.find((r: any) => r.sha !== sha).jobs, [])
  })

  test('keeps only the fields of the snapshot: no actor, login, email, runner name or token URL', async () => {
    const { get, download } = serve()
    const text = JSON.stringify(await collect(get, download, input))
    for (const leak of ['actor', 'login', 'email', 'example.com', 'runner', 'token-url', 'Set up job', 'Post checkout'])
      assert.ok(!text.includes(leak), leak)
  })

  test('an API error or a plan that cannot be downloaded throws: the gate fails closed', async () => {
    const { get, download } = serve()
    await assert.rejects(
      collect(
        async () => {
          throw new Error('HTTP 500')
        },
        download,
        input,
      ),
      /HTTP 500/,
    )
    await assert.rejects(
      collect(
        get,
        async () => {
          throw new Error('no network')
        },
        input,
      ),
      /no network/,
    )
  })

  test('a run with more jobs than the pages hold throws', async () => {
    const { get, download } = serve()
    const big = async (route: string) =>
      route.includes('/jobs?') ? { total_count: LIMITS.jobPages * LIMITS.jobsPerPage + 1, jobs: [] } : get(route)
    await assert.rejects(collect(big, download, input), /more than/)
  })

  test('a plan.json over the cap or not JSON is no plan', async () => {
    const { get } = serve()
    for (const text of ['x'.repeat(LIMITS.planBytes + 1), '{nope', '[]', null]) {
      const s = await collect(get, async () => text, input)
      assert.equal(s.runs.find((r: any) => r.id === 49316774157).plan, null)
    }
  })

  test('more runs of the commit than the read cap give a note', async () => {
    const get = async (route: string) =>
      route.includes('head_sha=')
        ? { total_count: 250, workflow_runs: [] }
        : { total_count: 0, workflow_runs: [], jobs: [] }
    const s = await collect(get, async () => null, input)
    assert.match(s.notes[0], /newest 100 of 250/)
  })
})

describe('the command', () => {
  const run = (args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true })

  test('decide --input prints the decision and exits 0 for a pass', () => {
    const r = run(['decide', '--input', path.join(REPO, 'tests', 'fixtures', 'release-gate', 'v1.1.4.json')])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /base: v1.1.3 0ecd744/)
    assert.match(r.stdout, /release gate: PASS/)
  })

  test('a refusal exits 1 with a ::error:: line for each reason and the dispatch that fixes it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-test-'))
    try {
      const file = path.join(dir, 'snapshot.json')
      fs.writeFileSync(file, JSON.stringify(snapshot(s => (s.runs[1].plan.baseline.sha = V112))))
      const r = run(['decide', '--input', file])
      assert.equal(r.status, 1)
      assert.match(r.stdout, /::error::release gate baseline wrong-base/)
      assert.match(
        r.stdout,
        /::error::to fix baseline, run on main: gh workflow run stress.yml --ref main -f profile=baseline -f base=v1.1.3/,
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('decide with no --input is a usage error', () => {
    const r = run(['decide'])
    assert.equal(r.status, 2)
  })
})

describe('release.yml', () => {
  const text = read('.github', 'workflows', 'release.yml')
  const block = (name: string) => {
    const start = text.indexOf('\n  ' + name + ':\n')
    assert.ok(start >= 0, name)
    const next = text.slice(start + 1).search(/\n  [a-z]+:\n/)
    return next < 0 ? text.slice(start) : text.slice(start, start + 1 + next)
  }

  test('publish needs the gate', () => {
    assert.match(block('publish'), /needs: \[test, build, gate\]/)
  })

  test('the gate job reads only: no id-token, no write, no install, no persisted credentials', () => {
    const gate = block('gate')
    assert.match(gate, /permissions:\n {6}actions: read\n {6}contents: read\n/)
    assert.doesNotMatch(gate, /id-token|write|npm ci|npm install/)
    assert.match(gate, /fetch-depth: 0/)
    assert.match(gate, /persist-credentials: false/)
    assert.match(gate, /timeout-minutes: 5/)
    assert.match(gate, /github.ref != 'refs\/heads\/main'/)
    assert.match(gate, /node scripts\/release-gate.mjs/)
  })

  test('nothing skips the gate: no input, no variable, no label, no condition on the jobs', () => {
    assert.doesNotMatch(text, /inputs:|vars\.|labels|continue-on-error/)
    assert.doesNotMatch(block('gate'), /\n {4}if:/)
    assert.doesNotMatch(block('publish'), /\n {4}if:/)
  })
})
