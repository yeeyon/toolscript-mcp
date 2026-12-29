import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  collect,
  decide,
  expectedJobs,
  LIMITS,
  renderErrors,
  renderLines,
  renderMarkdown,
  canonicalRepo,
  repoOf,
  unreadable,
  UPGRADE_STEP,
} from '../scripts/release-gate.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SCRIPT = path.join(REPO, 'scripts', 'release-gate.mjs')
const FAKE_GH = pathToFileURL(path.join(REPO, 'tests', 'fixtures', 'release-gate', 'fake-gh.mjs')).href
const read = (...parts: string[]) => fs.readFileSync(path.join(REPO, ...parts), 'utf8')
const FIXTURE = JSON.parse(read('tests', 'fixtures', 'release-gate', 'v1.1.4.json'))
const CANDIDATE: string = FIXTURE.candidate
const FLAKES = 49315816339
const BASELINE = 49316774157
const V112 = '1381adb3028bfacd2ec3406a675ee22727763ffc'
const V113 = '0ecd7446f1467d4e490afbd8f4f7ca18aecc836d'

const snapshot = (change?: (s: any) => void) => {
  const s = structuredClone(FIXTURE)
  change?.(s)
  return s
}
const judge = (change?: (s: any) => void) => decide(snapshot(change))
const byId = (s: any, id: number) => s.runs.find((r: any) => r.id === id)
const named = (run: any, name: string) => run.jobs.find((j: any) => j.name === name)
const later = (run: any, delta: number, createdAt: string) => {
  const copy = structuredClone(run)
  copy.id += delta
  copy.url = copy.url.replace(String(run.id), String(copy.id))
  copy.createdAt = createdAt
  return copy
}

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
  test('the snapshot of v1.1.4 (v1.1.4 already tagged at the candidate, as in a rerun) passes with base v1.1.3', () => {
    const d = judge()
    assert.equal(d.ok, true)
    assert.deepEqual(d.base, { tag: 'v1.1.3', sha: V113 })
    assert.equal(d.flakes.run.id, FLAKES)
    assert.equal(d.baseline.run.id, BASELINE)
    assert.deepEqual(d.warnings, [])
    assert.deepEqual(d.problems, [])
  })

  test('the same snapshot before v1.1.4 is tagged passes with the same base', () => {
    const d = judge(s => (s.tags = s.tags.filter((t: any) => t.name !== 'v1.1.4')))
    assert.equal(d.ok, true)
    assert.equal(d.base.tag, 'v1.1.3')
  })

  test('one weekly run with all nine jobs passes', () => {
    const d = judge(s => {
      const flakes = byId(s, FLAKES)
      const baseline = byId(s, BASELINE)
      flakes.event = 'schedule'
      flakes.jobs.push(...baseline.jobs.filter((j: any) => j.name !== 'plan'))
      flakes.plan = baseline.plan
      s.runs = [flakes]
    })
    assert.equal(d.ok, true)
    assert.equal(d.flakes.run.id, d.baseline.run.id)
  })

  test('a newer partial run beside the green full run never decides and never blocks', () => {
    const d = judge(s => {
      const part = later(byId(s, FLAKES), 1000, '2026-12-14T16:00:00Z')
      part.jobs = part.jobs.slice(0, 2)
      s.runs.push(part)
    })
    assert.equal(d.ok, true)
    assert.equal(d.flakes.run.id, FLAKES)
  })

  test('a red full run and then a fresh green full run at the same commit pass, with a warning that links the red run', () => {
    const d = judge(s => {
      const red = later(byId(s, FLAKES), -1000, '2026-12-14T10:00:00Z')
      named(red, 'flakes macos-latest node 24').conclusion = 'failure'
      s.runs.push(red)
    })
    assert.equal(d.ok, true)
    assert.equal(d.warnings.length, 1)
    assert.match(d.warnings[0], /runs\/49315815339 was red \(failed\)/)
  })

  test('a run that is still in progress at the candidate is a warning', () => {
    const d = judge(s => {
      const running = later(byId(s, FLAKES), 1000, '2026-12-14T16:00:00Z')
      running.status = 'in_progress'
      running.conclusion = null
      s.runs.push(running)
    })
    assert.equal(d.ok, true)
    assert.match(d.warnings[0], /still in_progress/)
  })

  test('a newer red full run beats an older green one', () => {
    const d = judge(s => {
      const red = later(byId(s, FLAKES), 1000, '2026-12-14T16:00:00Z')
      named(red, 'flakes macos-latest node 24').conclusion = 'failure'
      s.runs.push(red)
    })
    assert.equal(d.ok, false)
    assert.equal(d.flakes.code, 'failed')
  })
})

describe('refusals: one change to the passing fixture, one reason code', () => {
  const rows: [string, 'flakes' | 'baseline', (s: any) => void][] = [
    ['missing', 'flakes', s => (s.runs = s.runs.filter((r: any) => r.id === BASELINE))],
    ['stale', 'flakes', s => (byId(s, FLAKES).sha = 'e'.repeat(40))],
    ['untrusted', 'flakes', s => (byId(s, FLAKES).path = '.github/workflows/stress2.yml')],
    ['untrusted', 'flakes', s => (byId(s, FLAKES).branch = 'stress/x')],
    ['untrusted', 'flakes', s => (byId(s, FLAKES).event = 'push')],
    ['untrusted', 'flakes', s => (byId(s, FLAKES).headRepo = 'someone/toolscript-mcp')],
    ['partial', 'flakes', s => byId(s, FLAKES).jobs.splice(1, 1)],
    ['partial', 'baseline', s => byId(s, BASELINE).jobs.splice(1, 1)],
    ['skipped', 'flakes', s => (named(byId(s, FLAKES), 'flakes ubuntu-latest node 24').conclusion = 'skipped')],
    ['cancelled', 'flakes', s => (named(byId(s, FLAKES), 'flakes ubuntu-latest node 24').conclusion = 'cancelled')],
    ['failed', 'flakes', s => (named(byId(s, FLAKES), 'flakes ubuntu-latest node 24').conclusion = 'failure')],
    [
      'failed',
      'flakes',
      s => {
        const run = byId(s, FLAKES)
        const job = named(run, 'flakes ubuntu-latest node 24')
        run.jobs.push({ ...job, conclusion: 'failure' })
        job.attempt = 2
      },
    ],
    ['no-base-proof', 'baseline', s => (byId(s, BASELINE).plan = null)],
    ['no-base-proof', 'baseline', s => (byId(s, BASELINE).plan.v = 2)],
    ['no-base-proof', 'baseline', s => (byId(s, BASELINE).plan.head = 'd'.repeat(40))],
    ['wrong-base', 'baseline', s => (byId(s, BASELINE).plan.baseline.sha = V112)],
    ['self-comparison', 'baseline', s => (byId(s, BASELINE).plan.baseline.sha = CANDIDATE)],
    ['no-upgrade-result', 'baseline', s => (named(byId(s, BASELINE), 'baseline ubuntu-latest node 24').steps = [])],
    [
      'no-upgrade-result',
      'baseline',
      s => (named(byId(s, BASELINE), 'baseline ubuntu-latest node 24').steps[0].conclusion = 'skipped'),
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

  test('wrong-base names the dispatch with the base to use, in the printed lines and in the step summary', () => {
    const d = judge(s => (byId(s, BASELINE).plan.baseline.sha = V112))
    assert.match(d.baseline.fix, /-f profile=baseline -f base=v1.1.3$/)
    assert.match(d.baseline.reason, /1381adb/)
    const md = renderMarkdown(d)
    assert.match(md, /wrong-base - the baseline compared with 1381adb/)
    assert.match(md, /\| fix baseline \| gh workflow run stress.yml --ref main -f profile=baseline -f base=v1.1.3 \|/)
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
    assert.equal(renderErrors(d).length, 1)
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

  test('an unreadable decision prints its reason once', () => {
    const d = unreadable('x')
    assert.equal(renderErrors(d).length, 1)
    assert.equal(renderLines(d).filter((l: string) => l.includes(' - x')).length, 1)
    assert.equal(renderMarkdown(d).split('| x |').length - 1, 1)
  })
})

/**
 * The run after "Re-run failed jobs", as the jobs API lists it with filter=all: attempt 2 holds every job again. The named
 * jobs ran again, each other one is a copy with the same start time. `first` says how attempt 1 of the named jobs ended.
 */
const rerun = (run: any, names: string[], first: object) => {
  run.jobs.forEach((job: any, i: number) =>
    Object.assign(job, { startedAt: 'first ' + i, machine: true, stepCount: 14 }),
  )
  const second = run.jobs.map((job: any) => ({
    ...structuredClone(job),
    url: job.url + '2',
    attempt: 2,
    ...(names.includes(job.name) ? { startedAt: 'second ' + job.name } : {}),
  }))
  for (const name of names) Object.assign(named(run, name), first)
  run.jobs.push(...second)
}
const NO_MACHINE = { conclusion: 'cancelled', machine: false, stepCount: 0, steps: [] }
const FLAKE_JOB = 'flakes ubuntu-latest node 24'
const BASE_JOB = 'baseline macos-latest node 24'
const second = (run: any, name: string) => run.jobs.find((j: any) => j.name === name && j.attempt === 2)

describe('a job that GitHub gave no machine', () => {
  test('passes once the job ran again: a flakes job', () => {
    const d = judge(s => rerun(byId(s, FLAKES), [FLAKE_JOB], NO_MACHINE))
    assert.equal(d.ok, true, JSON.stringify(d.flakes))
  })

  test('passes once the job ran again: a baseline job, with the copy of the plan job in the second attempt', () => {
    const d = judge(s => rerun(byId(s, BASELINE), [BASE_JOB], NO_MACHINE))
    assert.equal(d.ok, true, JSON.stringify(d.baseline))
  })

  test('with no attempt that ran, the refusal is cancelled and the fix re-runs the failed jobs of that run', () => {
    const d = judge(s => Object.assign(named(byId(s, FLAKES), FLAKE_JOB), NO_MACHINE))
    assert.equal(d.flakes.code, 'cancelled')
    assert.match(d.flakes.reason, /no machine.*re-run the failed jobs/)
    assert.equal(d.flakes.fix, 'gh run rerun ' + FLAKES + ' --failed')
  })

  const refused: [string, string, 'flakes' | 'baseline', (s: any) => void][] = [
    [
      'a failed attempt before a green one',
      'failed',
      'flakes',
      s => rerun(byId(s, FLAKES), [FLAKE_JOB], { conclusion: 'failure' }),
    ],
    [
      'a job that got a runner and was then cancelled',
      'cancelled',
      'flakes',
      s => rerun(byId(s, FLAKES), [FLAKE_JOB], { conclusion: 'cancelled', steps: [] }),
    ],
    [
      'a cancelled job with no runner that has steps',
      'cancelled',
      'flakes',
      s => rerun(byId(s, FLAKES), [FLAKE_JOB], { ...NO_MACHINE, stepCount: 2 }),
    ],
    [
      'a cancelled job with no runner field in the snapshot',
      'cancelled',
      'flakes',
      s => rerun(byId(s, FLAKES), [FLAKE_JOB], { ...NO_MACHINE, machine: undefined }),
    ],
    [
      'a cancelled job with a runner field of another type',
      'cancelled',
      'flakes',
      s => rerun(byId(s, FLAKES), [FLAKE_JOB], { ...NO_MACHINE, machine: 0 }),
    ],
    [
      'a skipped attempt before a green one',
      'skipped',
      'flakes',
      s => rerun(byId(s, FLAKES), [FLAKE_JOB], { conclusion: 'skipped' }),
    ],
    [
      'a job that is missing from the newest attempt',
      'partial',
      'flakes',
      s => {
        const run = byId(s, FLAKES)
        rerun(run, [], {})
        run.jobs.splice(run.jobs.indexOf(second(run, FLAKE_JOB)), 1)
      },
    ],
    [
      'a plan that really ran again',
      'no-base-proof',
      'baseline',
      s => rerun(byId(s, BASELINE), ['plan', BASE_JOB], NO_MACHINE),
    ],
    [
      'a second plan job with no start time, so no proof that it is a copy',
      'no-base-proof',
      'baseline',
      s => {
        rerun(byId(s, BASELINE), [BASE_JOB], NO_MACHINE)
        second(byId(s, BASELINE), 'plan').startedAt = undefined
      },
    ],
    [
      'a job that ran again with no upgrade result',
      'no-upgrade-result',
      'baseline',
      s => {
        rerun(byId(s, BASELINE), [BASE_JOB], NO_MACHINE)
        second(byId(s, BASELINE), BASE_JOB).steps = []
      },
    ],
  ]
  for (const [row, code, profile, change] of refused) {
    test('still refuses ' + row, () => {
      const d = judge(change)
      assert.equal(d.ok, false)
      assert.equal(d[profile].code, code, d[profile].reason)
    })
  }
})

/**
 * A full run that is newer than the green flakes run and not completed, in the shape of run 52178025714 while its failed
 * jobs ran again: status queued, a second attempt of each job, no conclusion yet for a job that still runs.
 */
const goingRun = (s: any, names: string[], first: object, status = 'queued') => {
  const run = later(byId(s, FLAKES), 1000, '2026-12-14T16:00:00Z')
  Object.assign(run, { status, conclusion: null })
  rerun(run, names, first)
  for (const name of names) Object.assign(second(run, name), { conclusion: null })
  s.runs.push(run)
  return run
}
const firstAttemptOnly = (run: any) => (run.jobs = run.jobs.filter((job: any) => job.attempt === 1))
const PLACEHOLDER = { name: 'matrix.name', conclusion: 'skipped' }

describe('a newer full run that has not ended', () => {
  const refused: [string, (s: any) => void][] = [
    ['is running its failed jobs again', s => goingRun(s, [FLAKE_JOB], { conclusion: 'failure' })],
    ['is on attempt 2 with no red job left in the list', s => goingRun(s, [FLAKE_JOB], {}, 'in_progress')],
    [
      'has a failed job on attempt 1',
      s => firstAttemptOnly(goingRun(s, [], {}, 'in_progress')) && (s.runs.at(-1).jobs[1].conclusion = 'failure'),
    ],
    [
      'has a job that got no machine on attempt 1',
      s => Object.assign(named({ jobs: firstAttemptOnly(goingRun(s, [], {})) }, FLAKE_JOB), NO_MACHINE),
    ],
    [
      'is running its failed jobs again behind a newer run with no red job',
      s => {
        goingRun(s, [FLAKE_JOB], { conclusion: 'failure' })
        const newest = later(byId(s, FLAKES), 2000, '2026-12-14T17:00:00Z')
        Object.assign(newest, { status: 'in_progress', conclusion: null })
        named(newest, FLAKE_JOB).conclusion = null
        s.runs.push(newest)
      },
    ],
  ]
  for (const [row, change] of refused) {
    test('refuses while it ' + row, () => {
      const d = judge(change)
      assert.equal(d.ok, false)
      assert.equal(d.flakes.code, 'running', d.flakes.reason)
      assert.equal(d.flakes.run.id, FLAKES + 1000)
      assert.match(d.flakes.reason, /runs\/49315817339.*still going.*wait for its end/)
      assert.equal(d.flakes.fix, 'gh run watch ' + (FLAKES + 1000))
    })
  }

  test('on attempt 1 with no red job it is a warning, also with the skipped placeholder job', () => {
    const d = judge(s => {
      const run = goingRun(s, [], {}, 'in_progress')
      firstAttemptOnly(run)
      named(run, FLAKE_JOB).conclusion = null
      run.jobs.push({ ...run.jobs[0], ...PLACEHOLDER })
    })
    assert.equal(d.ok, true, JSON.stringify(d.flakes))
    assert.equal(d.flakes.run.id, FLAKES)
    assert.match(d.warnings[0], /still in_progress/)
  })

  test('an older run that runs again does not block the newer green run', () => {
    const d = judge(s => {
      goingRun(s, [FLAKE_JOB], { conclusion: 'failure' }).createdAt = '2026-12-14T10:00:00Z'
    })
    assert.equal(d.ok, true, JSON.stringify(d.flakes))
  })
})

test('refuses a second attempt that stopped at the plan: its expected jobs are missing from it', () => {
  const d = judge(s => {
    const run = byId(s, FLAKES)
    const plan = { ...run.jobs[0], name: 'plan', conclusion: 'failure', attempt: 2 }
    run.jobs.push(plan, { ...plan, ...PLACEHOLDER })
  })
  assert.equal(d.flakes.code, 'partial', d.flakes.reason)
})

describe('untrusted text in a snapshot never reaches the output as a workflow command', () => {
  const evil = 'https://github.com/yeeyon/toolscript-mcp/actions/runs/1\n::warning::injected'

  test('a run url or a job url that is not a run of this repository is unreadable', () => {
    for (const change of [
      (s: any) => (byId(s, FLAKES).url = evil),
      (s: any) => (byId(s, FLAKES).url = 'https://github.com/other/repo/actions/runs/1'),
      (s: any) => (byId(s, FLAKES).jobs[1].url = evil),
      (s: any) => (byId(s, FLAKES).jobs[1].url = 'https://x.example/actions/runs/1/job/2'),
    ]) {
      const d = judge(change)
      assert.equal(d.problems[0].code, 'unreadable')
      const text = [...renderLines(d), ...renderErrors(d), renderMarkdown(d)].join('\n')
      assert.ok(!text.split('\n').some(line => line.startsWith('::warning::')))
    }
  })

  test('a version with a line break is printed as plain text', () => {
    const d = judge(s => (s.version = '1.1.4\n::error::injected'))
    const lines = [...renderLines(d), ...renderErrors(d), ...renderMarkdown(d).split('\n')]
    assert.ok(!lines.some(line => line.startsWith('::error::injected')))
  })
})

describe('repoOf', () => {
  test('reads owner/name from a github.com remote', () => {
    assert.equal(repoOf('https://github.com/yeeyon/toolscript-mcp.git'), 'yeeyon/toolscript-mcp')
    assert.equal(repoOf('https://github.com/yeeyon/toolscript-mcp'), 'yeeyon/toolscript-mcp')
    assert.equal(repoOf('git@github.com:yeeyon/toolscript-mcp.git'), 'yeeyon/toolscript-mcp')
    assert.equal(repoOf('https://dev.azure.com/x/y/_git/z'), null)
    assert.equal(repoOf(null), null)
  })
})

describe('canonicalRepo', () => {
  test('takes the spelling of GitHub for a remote URL that differs in case', async () => {
    const asked: string[] = []
    const get = async (route: string) => {
      asked.push(route)
      return { full_name: 'yeeyon/toolscript-mcp' }
    }
    assert.equal(
      await canonicalRepo(get, repoOf('https://github.com/Yeeyon/Toolscript-MCP.git')),
      'yeeyon/toolscript-mcp',
    )
    assert.deepEqual(asked, ['repos/Yeeyon/Toolscript-MCP'])
  })

  test('an answer without a usable name is null, an error throws', async () => {
    assert.equal(await canonicalRepo(async () => ({}), 'a/b'), null)
    assert.equal(await canonicalRepo(async () => ({ full_name: 'x\n::error::y' }), 'a/b'), null)
    await assert.rejects(
      canonicalRepo(async () => {
        throw new Error('HTTP 404')
      }, 'a/b'),
      /404/,
    )
  })
})

describe('collect', () => {
  const sha = CANDIDATE
  const raw = (id: number, created: string, other: string = sha, extra: object = {}) => ({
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
    ...extra,
  })
  const rawJob = (job: any) => ({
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
  const serve = (atCandidate?: any[]) => {
    const routes: string[] = []
    const downloads: number[] = []
    const jobsOf = (id: number) => (byId(FIXTURE, id)?.jobs ?? []).map(rawJob)
    const get = async (route: string) => {
      routes.push(route)
      if (route.includes('/workflows/stress.yml/runs?head_sha='))
        return {
          total_count: 2,
          workflow_runs: atCandidate ?? [raw(BASELINE, '2026-12-14T15:04:07Z'), raw(FLAKES, '2026-12-14T14:59:42Z')],
        }
      if (route.includes('/workflows/stress.yml/runs?branch=main'))
        return {
          total_count: 3,
          workflow_runs: [
            raw(BASELINE, '2026-12-14T15:04:07Z'),
            raw(49000000000, '2026-12-01T00:00:00Z', 'a'.repeat(40)),
          ],
        }
      const m = /runs\/(\d+)\/jobs/.exec(route)
      if (m) return { total_count: jobsOf(Number(m[1])).length, jobs: jobsOf(Number(m[1])) }
      throw new Error('unexpected route ' + route)
    }
    const download = async (id: number) => {
      downloads.push(id)
      return JSON.stringify(byId(FIXTURE, BASELINE).plan)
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
    assert.deepEqual(downloads, [BASELINE])
    assert.equal(s.runs.length, 3)
    assert.deepEqual(byId(s, 49000000000).jobs, [])
  })

  test('keeps only the fields of the snapshot: no actor, login, email, runner name or token URL', async () => {
    const { get, download } = serve()
    const text = JSON.stringify(await collect(get, download, input))
    for (const leak of ['actor', 'login', 'email', 'example.com', 'runner', 'token-url', 'Set up job', 'Post checkout'])
      assert.ok(!text.includes(leak), leak)
  })

  test('twenty newer stress/** push runs at the candidate do not use up the reads of a run that can count', async () => {
    const pushes = Array.from({ length: 20 }, (_, i) =>
      raw(50000000000 + i, '2026-12-14T17:00:' + String(i).padStart(2, '0') + 'Z', sha, {
        event: 'push',
        head_branch: 'stress/x',
      }),
    )
    const { get, download } = serve([
      ...pushes,
      raw(BASELINE, '2026-12-14T15:04:07Z'),
      raw(FLAKES, '2026-12-14T14:59:42Z'),
    ])
    const s = await collect(get, download, input)
    assert.ok(byId(s, FLAKES).jobs.length > 0)
    assert.ok(byId(s, BASELINE).jobs.length > 0)
    assert.equal(decide(s).ok, true)
  })

  test('a job with no machine comes through from the API fields, and the run after its re-run passes', async () => {
    const { get, download } = serve()
    const second = (route: string) => async (jobs: any) => {
      if (!route.includes('runs/' + FLAKES + '/jobs')) return jobs
      const green = jobs.jobs.map((job: any, i: number) => ({ ...job, started_at: 'first ' + i }))
      const idle = green.find((job: any) => job.name === 'flakes ubuntu-latest node 24')
      const again = green.map((job: any) => ({ ...job, run_attempt: 2, html_url: job.html_url + '2' }))
      again[green.indexOf(idle)].started_at = 'second'
      Object.assign(idle, { conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [] })
      return { total_count: green.length * 2, jobs: [...green, ...again] }
    }
    const s = await collect(async (route: string) => second(route)(await get(route)), download, input)
    const idle = byId(s, FLAKES).jobs.find((job: any) => job.conclusion === 'cancelled')
    assert.deepEqual([idle.machine, idle.stepCount], [false, 0])
    assert.equal(decide(s).ok, true, JSON.stringify(decide(s).flakes))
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
      assert.equal(byId(s, BASELINE).plan, null)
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
  const env = () => {
    const e: NodeJS.ProcessEnv = { ...process.env, GITHUB_STEP_SUMMARY: '', GITHUB_REPOSITORY: 'yeeyon/toolscript-mcp' }
    delete e.GITHUB_SHA
    return e
  }
  const run = (args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true, env: env() })
  const withFakeGh = (mode: string, args: string[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-test-'))
    const log = path.join(dir, 'gh.log')
    try {
      const r = spawnSync(process.execPath, ['--import', FAKE_GH, SCRIPT, ...args], {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...env(), FAKE_GH: mode, FAKE_GH_LOG: log },
      })
      const calls = fs.existsSync(log)
        ? fs
            .readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map(l => JSON.parse(l))
        : []
      return { r, calls }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  const head = () => spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim()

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
      fs.writeFileSync(file, JSON.stringify(snapshot(s => (byId(s, BASELINE).plan.baseline.sha = V112))))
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
    assert.equal(run(['decide']).status, 2)
  })

  test('decide on a file that is not JSON, or is missing, is unreadable and exits 1', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-test-'))
    try {
      const file = path.join(dir, 'snapshot.json')
      fs.writeFileSync(file, '{nope')
      for (const input of [file, path.join(dir, 'missing.json')]) {
        const r = run(['decide', '--input', input])
        assert.equal(r.status, 1)
        assert.match(r.stdout, /::error::release gate unreadable: the snapshot file does not read/)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an API error exits 1 as unreadable, with one ::error:: line, and a short --candidate resolves to the full commit', () => {
    const { r, calls } = withFakeGh('down', ['--candidate', head().slice(0, 8)])
    assert.equal(r.status, 1, r.stderr)
    const errors = r.stdout.split('\n').filter(l => l.startsWith('::error::'))
    assert.equal(errors.length, 1)
    assert.match(errors[0], /^::error::release gate unreadable: could not read the GitHub API/)
    assert.equal(calls.length, 1, 'a 401 is not retried')
    assert.ok(calls[0].join(' ').includes('head_sha=' + head() + '&'))
  })

  test('one 5xx answer is retried once, and the run then reaches a decision', () => {
    const { r, calls } = withFakeGh('flaky', ['--candidate', head()])
    assert.equal(r.status, 1, r.stderr)
    assert.doesNotMatch(r.stdout, /unreadable/)
    assert.match(r.stdout, /release gate: REFUSED/)
    assert.deepEqual(calls[0], calls[1], 'the first call is made again')
    assert.ok(calls.length > 2)
  })

  test('a --candidate that is not a commit of this checkout is a usage error', () => {
    assert.equal(run(['--candidate', 'no-such-ref-at-all']).status, 2)
    assert.equal(run(['--candidate', '--help']).status, 2)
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
