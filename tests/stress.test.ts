import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  anyFailed,
  BROKER_METRIC,
  cell,
  checkedBytes,
  decode,
  hashMetric,
  HASH_CONFIGS,
  HASH_METRICS,
  HASH_MODES,
  hostBytes,
  judge,
  judgeHashes,
  maskVersion,
  measuresMemory,
  median,
  collectedHosts,
  eachHostMb,
  idleGcEnv,
  memoryOf,
  memoryPlan,
  defaultBase,
  pairedStart,
  parseDiffers,
  parseJunit,
  planOf,
  planJson,
  selfComparison,
  planOutputs,
  resolvePlan,
  profileOf,
  renderBaseline,
  renderSummary,
  runProfile,
  replyHashes,
  runTarget,
  isServer,
  roleBytes,
  sha256,
  SYSTEMS,
  summarize,
} from '../scripts/stress.mjs'
import { readTable } from '../bench/memory.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'stress-test-')))
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

const file = (name: string, text: string) => {
  const target = path.join(dir, name)
  fs.writeFileSync(target, text)
  return target
}
const PASS = file('pass.test.mjs', "import { test } from 'node:test'\ntest('ok', () => {})\n")
// Fails in the third repeat only, as a test with a seed does.
const FLAKY = file(
  'flaky.test.mjs',
  "import { describe, test } from 'node:test'\ndescribe('group', () => {\n  test('sometimes', () => { if (process.env.STRESS_RUN === '3') throw new Error('boom ' + process.env.STRESS_SEED) })\n  test('always fine', () => {})\n})\n",
)
const HANG = file(
  'hang.test.mjs',
  "import { test } from 'node:test'\ntest('hangs', async () => { await new Promise(r => setTimeout(r, 30000)) })\n",
)
const SCRIPT_OK = file('script-ok.mjs', "console.log('fine', process.env.STRESS_RUN)\n")
const SCRIPT_BAD = file(
  'script-bad.mjs',
  "console.error('bad run ' + process.env.STRESS_RUN)\nprocess.exit(process.env.STRESS_RUN === '2' ? 1 : 0)\n",
)

const XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<testsuites>',
  '\t<testsuite name="suite &amp;quot;A&amp;quot; &amp; &lt;b>" time="0.1" tests="3">',
  '\t\t<testcase name="passes" time="0.001" classname="test"/>',
  '\t\t<testcase name="fails &amp; &lt;x> a &gt; b" time="0.002" classname="test" failure="short">',
  '\t\t\t<failure type="testCodeFailure" message="short">',
  'Error: a &lt;b> &amp; c',
  'line 2',
  '\t\t\t</failure>',
  '\t\t</testcase>',
  '\t\t<testcase name="skipped" time="0.0" classname="test">',
  '\t\t\t<skipped type="skipped" message="why"/>',
  '\t\t</testcase>',
  '\t\t<testsuite name="inner">',
  '\t\t\t<testcase name="deep" time="0.0" classname="test"/>',
  '\t\t</testsuite>',
  '\t</testsuite>',
  '\t<testcase name="top" time="0.0" classname="test" failure="line1line2 > x">',
  '\t\t<failure type="testCodeFailure" message="line1line2 > x">oops</failure>',
  '\t</testcase>',
  '\t<!-- tests 5 -->',
  '</testsuites>',
].join('\n')

describe('the junit file', () => {
  test('each test case with its suites, its failure and its skip', () => {
    const got = parseJunit(XML)
    assert.deepEqual(
      got.map(r => [r.name, r.failed, r.skipped]),
      [
        ['suite &quot;A&quot; & <b> > passes', false, false],
        ['suite &quot;A&quot; & <b> > fails & <x> a > b', true, false],
        ['suite &quot;A&quot; & <b> > skipped', false, true],
        ['suite &quot;A&quot; & <b> > inner > deep', false, false],
        ['top', true, false],
      ],
    )
    assert.equal(got[1]!.detail, 'Error: a <b> & c\nline 2')
    assert.equal(got[4]!.detail, 'oops')
  })

  test('a file with no test case, or text that is no XML, gives none', () => {
    assert.deepEqual(parseJunit(''), [])
    assert.deepEqual(parseJunit('<testsuites>\n</testsuites>'), [])
    assert.deepEqual(parseJunit('not xml <testcase name="x" failure'), [])
  })

  test('the entities decode one level, and a bad number stays as it is', () => {
    assert.equal(
      decode('&lt;a&gt; &quot;b&quot; &apos;c&apos; &amp; &#65; &#x42; &#99999999999;'),
      '<a> "b" \'c\' & A B &#99999999999;',
    )
  })

  test('real node:test output of this Node parses', () => {
    const out = path.join(dir, 'real.xml')
    spawnSync(
      process.execPath,
      ['--test-reporter=junit', '--test-reporter-destination=' + out, '--test', FLAKY.replaceAll('\\', '/')],
      {
        env: { ...process.env, NODE_TEST_CONTEXT: undefined, STRESS_RUN: '3', STRESS_SEED: '9' },
        windowsHide: true,
      },
    )
    const got = parseJunit(fs.readFileSync(out, 'utf8'))
    assert.deepEqual(
      got.map(r => [r.name, r.failed]),
      [
        ['group > sometimes', true],
        ['group > always fine', false],
      ],
    )
    assert.match(got[0]!.detail, /boom 9/)
  })
})

describe('the summary', () => {
  const run = (n: number, ...tests: [string, boolean][]) => ({
    run: n,
    seed: 100 + n,
    ms: 1,
    results: tests.map(([name, failed]) => ({ name, failed, skipped: false, detail: failed ? 'why ' + n : '' })),
  })

  test('one row for each test that failed: runs, fails, rate, and the first failure with its seed', () => {
    const runs = [
      run(1, ['a', false], ['b', false]),
      run(2, ['a', true], ['b', false]),
      run(3, ['a', false], ['b', true]),
      run(4, ['a', true], ['b', false], ['c', false]),
    ]
    const rows = summarize(runs)
    assert.deepEqual(
      rows.map(r => [r.name, r.runs, r.fails, r.rate, r.first.run, r.first.seed, r.first.lines]),
      [
        ['a', 4, 2, 0.5, 2, 102, 'why 2'],
        ['b', 4, 1, 0.25, 3, 103, 'why 3'],
      ],
    )
    assert.deepEqual(summarize([run(1, ['a', false])]), [])
  })

  test('a skipped test counts as no run', () => {
    const rows = summarize([
      { run: 1, seed: 1, ms: 1, results: [{ name: 'a', failed: false, skipped: true, detail: '' }] },
    ])
    assert.deepEqual(rows, [])
  })

  test('the markdown has the table and the closing line', () => {
    const result = {
      label: 'tests/x.test.ts',
      planned: 4,
      runs: [run(1, ['a|b', true]), run(2, ['a|b', false])],
      ms: 90_000,
      note: 'a note',
    }
    const text = renderSummary('stress: test', [result])
    assert.match(text, /^### stress: test$/m)
    assert.match(text, /- tests\/x\.test\.ts: 2 of 4 runs, 1 failed, 1\.5 min, a note/)
    assert.match(text, /\| a\\\|b \| 2 \| 1 \| 50% \| 1, 101 \|/)
    assert.match(text, /1 targets, 2 runs, 1 failed runs, 1\.5 min\./)
    const clean = renderSummary('t', [{ label: 'y', planned: 1, runs: [run(1, ['a', false])], ms: 0 }])
    assert.ok(!clean.includes('| test |'))
  })
})

describe('runTarget', () => {
  test('a flaky test fails in run 3 only: rate, first failure, seed and the files of that run', async () => {
    const out = path.join(dir, 'out-flaky')
    const result = await runTarget({ target: FLAKY, cwd: dir, count: 5, label: 'flaky' }, { out, seedBase: 100 })
    assert.equal(result.runs.length, 5)
    const [row, ...more] = summarize(result.runs)
    assert.deepEqual(more, [])
    assert.deepEqual(
      [row!.name, row!.runs, row!.fails, row!.first.run, row!.first.seed],
      ['group > sometimes', 5, 1, 3, 103],
    )
    assert.match(row!.first.lines, /boom 103/)
    assert.ok(anyFailed([result]))
    const kept = path.join(out, 'flaky', 'run-3')
    assert.ok(fs.existsSync(path.join(kept, 'junit.xml')))
    assert.ok(fs.existsSync(path.join(kept, 'stdout.txt')))
    assert.ok(fs.existsSync(path.join(kept, 'stderr.txt')))
    assert.ok(!fs.existsSync(path.join(out, 'flaky', 'run-1')), 'a passed repeat leaves nothing')
  })

  test('a passing target has no row and no file', async () => {
    const out = path.join(dir, 'out-pass')
    const result = await runTarget({ target: PASS, cwd: dir, count: 2, label: 'pass' }, { out })
    assert.deepEqual(summarize(result.runs), [])
    assert.ok(!anyFailed([result]))
    assert.deepEqual(fs.readdirSync(path.join(out, 'pass')), [])
  })

  test('a test that hangs is ended at the limit and is the failed test "(process)"', async () => {
    const result = await runTarget(
      { target: HANG, cwd: dir, count: 1, timeout: 1, label: 'hang' },
      { out: path.join(dir, 'out-hang') },
    )
    const [row] = summarize(result.runs)
    assert.equal(row!.name, '(process) hang')
    assert.match(row!.first.lines, /no end in 1 s/)
  })

  test('a target that does not exist fails as a file, never as a pass', async () => {
    const result = await runTarget(
      { target: 'missing.test.mjs', cwd: dir, count: 1, label: 'missing' },
      { out: path.join(dir, 'out-missing') },
    )
    assert.ok(anyFailed([result]))
  })

  test('the box stops the repeats and says so', async () => {
    const result = await runTarget(
      { target: PASS, cwd: dir, count: 50, box: 0.0005, label: 'box' },
      { out: path.join(dir, 'out-box') },
    )
    assert.equal(result.stopped, 'box')
    assert.ok(result.runs.length >= 1 && result.runs.length < 50)
    assert.match(renderSummary('t', [result]), /stopped at the box of 0\.0005 min/)
  })

  test('the deadline of the run drops the repeat that it cuts, and stops the repeats after it', async () => {
    const out = path.join(dir, 'out-deadline')
    const cut = await runTarget(
      { target: HANG, cwd: dir, count: 3, label: 'hang' },
      { out, deadline: performance.now() + 1500 },
    )
    assert.equal(cut.stopped, 'deadline')
    assert.equal(cut.runs.length, 0)
    assert.ok(!anyFailed([cut]))
    // Proof by order, not speed: the clock reads far before the deadline while repeat 1 starts, so that
    // repeat is never cut however long it takes, and past it at the next check, which stops the loop.
    let reads = 0
    const some = await runTarget(
      { target: PASS, cwd: dir, count: 500, label: 'pass' },
      { out, deadline: 1e9, now: () => (reads++ === 0 ? 0 : 2e9) },
    )
    assert.equal(some.stopped, 'deadline')
    assert.equal(some.runs.length, 1)
    // One read when repeat 1 starts and one at the loop check: a clock read anywhere else changes this.
    assert.equal(reads, 2)
    assert.ok(!anyFailed([some]))
    assert.match(renderSummary('t', [some]), /stopped at the deadline of the run/)
  })

  test('a script passes on exit code 0, and its output is kept for each repeat', async () => {
    const out = path.join(dir, 'out-script')
    const ok = await runTarget({ target: SCRIPT_OK, cwd: dir, kind: 'script', count: 2, label: 'ok' }, { out })
    assert.ok(!anyFailed([ok]))
    assert.equal(fs.readFileSync(path.join(out, 'ok', 'run-2', 'stdout.txt'), 'utf8').trim(), 'fine 2')
    const bad = await runTarget({ target: SCRIPT_BAD, cwd: dir, kind: 'script', count: 3, label: 'bad' }, { out })
    const [row] = summarize(bad.runs)
    assert.deepEqual([row!.name, row!.runs, row!.fails, row!.first.run], ['bad', 3, 1, 2])
    assert.match(row!.first.lines, /bad run 2/)
  })
})

describe('the table cell', () => {
  test('a backslash, a pipe and a line end stay inside one cell', () => {
    assert.equal(cell('a\\|b'), 'a\\\\\\|b')
    assert.equal(cell('end\\'), 'end\\\\')
    assert.equal(cell('a|b\r\nc'), 'a\\|b c')
    // Read back as markdown, the escapes give the text again: no pipe is left bare.
    for (const text of ['a\\|b', 'end\\', 'x||y', '\\\\|']) assert.ok(!/(?<!\\)(?:\\\\)*\|/.test(cell(text)), text)
  })
})

describe('the profiles', () => {
  const config = JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'stress.json'), 'utf8'))
  const PROFILES = Object.keys(config).filter(name => name !== 'baseline')

  test('tests/stress.json: each profile has entries that name a target and a count, and the files exist', () => {
    // `baseline` is not a list of targets: its `differs` names the rows of the baseline that may differ on purpose.
    assert.deepEqual(Object.keys(config).sort(), ['baseline', 'bench', 'cpu1', 'flakes', 'load'])
    const entries = parseDiffers(config)
    assert.deepEqual(
      entries.map(e => e.row),
      [BROKER_METRIC],
    )
    assert.equal(entries[0].pr, 393)
    assert.ok(entries[0].fromSha256 && entries[0].toSha256)
    for (const name of PROFILES)
      for (const e of profileOf(config, name)) {
        assert.ok(typeof e.target === 'string' && e.count >= 1, name + ' ' + e.target)
        if (!e.optional && !/[*{]/.test(e.target)) assert.ok(fs.existsSync(path.join(REPO, e.target)), e.target)
        if (e.box !== undefined) assert.ok(e.box > 0)
      }
    // The #133 target is optional until bench/broker-race.mjs is on main.
    assert.ok(config.cpu1.find((e: { target: string }) => e.target === 'bench/broker-race.mjs').optional)
  })

  test('the boxes of each profile fit the deadline of the workflow with 5 minutes to spare', () => {
    const yml = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'stress.yml'), 'utf8')
    const deadlines = [...yml.matchAll(/--deadline (\d+)/g)].map(m => Number(m[1]))
    assert.ok(deadlines.length >= 5)
    const profileDeadline = Math.min(...deadlines.filter(d => d >= 45))
    assert.equal(profileDeadline, 55, 'the profile steps use --deadline 55')
    for (const name of PROFILES) {
      const minutes = profileOf(config, name).reduce((n, e) => n + (e.box ?? (e.timeout ?? 600) / 60), 0)
      assert.ok(minutes <= profileDeadline - 5, name + ' needs ' + minutes + ' min')
    }
    assert.ok(deadlines.includes(40), 'the baseline has its own deadline')
  })

  test('a profile that is missing or has a bad entry is refused', () => {
    assert.throws(() => profileOf(config, 'nope'), /no profile nope/)
    assert.throws(() => profileOf({ x: [{ target: 'a' }] }, 'x'), /a bad entry/)
    assert.throws(() => profileOf(null, 'x'))
  })

  test('an optional target that is not there is skipped with a line, and another missing target fails', async () => {
    const results = await runProfile(
      [
        { target: 'bench/not-there.mjs', optional: true, count: 1, cwd: dir, note: 'x' },
        { target: 'tests/also-missing.test.mjs', count: 1, cwd: dir },
      ],
      { out: path.join(dir, 'out-profile') },
    )
    assert.match(results[0]!.note, /^skipped: bench\/not-there\.mjs is not in this checkout$/)
    assert.equal(results[0]!.runs.length, 0)
    assert.ok(!anyFailed([results[0]!]))
    assert.ok(anyFailed([results[1]!]))
    assert.match(renderSummary('t', results), /skipped: bench\/not-there\.mjs is not in this checkout/)
  })

  test('a target that the deadline kept from running fails, and each result is handed on when its target ends', async () => {
    const seen: string[] = []
    const results = await runProfile(
      [
        { target: path.basename(PASS), cwd: dir, count: 1, label: 'late' },
        { target: 'tests/also-missing.test.mjs', optional: true, count: 1, cwd: dir, label: 'optional' },
      ],
      { out: path.join(dir, 'out-late'), deadline: performance.now() - 1, onResult: r => seen.push(r.label) },
    )
    assert.deepEqual(seen, ['late', 'optional'])
    assert.ok(anyFailed([results[0]!]))
    assert.match(
      renderSummary('t', [results[0]!]),
      /not run: the deadline of the run passed before this target started/,
    )
    assert.ok(!anyFailed([results[1]!]))
  })

  test('the command line: a filter that matches no target is an error, not a green run', () => {
    const r = spawnSync(
      process.execPath,
      [
        path.join(REPO, 'scripts', 'stress.mjs'),
        'profile',
        'flakes',
        '--only',
        'no-such-target',
        '--out',
        path.join(dir, 'o'),
      ],
      { encoding: 'utf8', windowsHide: true },
    )
    assert.equal(r.status, 2)
    assert.match(r.stderr, /matches no target/)
  })

  test('the command line: exit code 1 and the table for a flake, 0 for a pass, and the step summary is written', () => {
    const run = (target: string, count: number, env: NodeJS.ProcessEnv = {}) =>
      spawnSync(
        process.execPath,
        [
          path.join(REPO, 'scripts', 'stress.mjs'),
          'run',
          '--target',
          target,
          '--count',
          String(count),
          '--out',
          path.join(dir, 'out-cli'),
        ],
        {
          cwd: dir,
          env: { ...process.env, ...env },
          encoding: 'utf8',
          windowsHide: true,
        },
      )
    const summary = path.join(dir, 'step-summary.md')
    const bad = run(FLAKY, 4, { GITHUB_STEP_SUMMARY: summary })
    assert.equal(bad.status, 1, bad.stderr)
    assert.match(bad.stdout, /\| group > sometimes \| 4 \| 1 \| 25% \| 3, 3 \|/)
    assert.equal(fs.readFileSync(summary, 'utf8').trim(), bad.stdout.trim())
    assert.equal(run(PASS, 2).status, 0)
    assert.equal(
      spawnSync(process.execPath, [path.join(REPO, 'scripts', 'stress.mjs')], { encoding: 'utf8', windowsHide: true })
        .status,
      2,
    )
  })
})

// A session as bench/memory.mjs records it in fixture mode (v1.0.4 and main alike, from a real run): the HTTP entry `down` that
// nothing answers is always in `failed`, and the run still is healthy.
const session = (n: number) => ({
  n,
  ok: true,
  pid: 5560 + n,
  initializeMs: 379,
  toolsListMs: 385,
  failed: ['down'],
  connected: ['bench1', 'bench2', 'bench3', 'bench4', 'claude-code'],
  tools: { bench1: 5, bench2: 5, bench3: 5, bench4: 5, 'claude-code': 5 },
  run1Ms: 238,
  runOk: true,
  run2Ms: 120,
  exitCode: 0,
})
const sessions = (n: number) => Array.from({ length: n }, (_, k) => session(k + 1))
const data = (idle: object, round: object = {}, mode = 'fixture') => ({
  meta: { mode, keys: ['bench1', 'bench2', 'bench3', 'bench4', 'claude-code', 'down'] },
  rounds: [
    { count: 1, sessions: sessions(1), samples: { idle: { privateBytes: 1 } } },
    { count: 6, sessions: sessions(6), samples: { idle: { unmeasured: 0, ...idle } }, ...round },
  ],
})

describe('the baseline budgets', () => {
  const same = {
    startMs: 400,
    skillsOffMs: 400,
    skillsOnMs: 400,
    hostMb: 80,
    sharedSavingMb: 20,
    shareCostMb: 14,
    listBytes: 3000,
    instructionBytes: 1500,
    searchBytes: 800,
    packBytes: 200_000,
    mainBytes: 1_400_000,
  }
  const verdict = (head: Partial<typeof same>, start: string) =>
    judge(same, { ...same, ...head }).find(r => r.metric.startsWith(start))!.ok

  test('the same build passes every row', () => {
    assert.ok(judge(same, same).every(r => r.ok))
  })

  test('each budget fails just over its limit and passes at it', () => {
    assert.equal(judge(same, { ...same, startMs: 400 + 50 }).find(r => r.metric.startsWith('start'))!.ok, true)
    assert.equal(judge(same, { ...same, startMs: 400 + 50.5 }).find(r => r.metric.startsWith('start'))!.ok, false)
    // On a slow start the 10% counts: 1000 ms allows 1100.
    assert.equal(
      judge({ ...same, startMs: 1000 }, { ...same, startMs: 1100 }).find(r => r.metric.startsWith('start'))!.ok,
      true,
    )
    assert.equal(
      judge({ ...same, startMs: 1000 }, { ...same, startMs: 1101 }).find(r => r.metric.startsWith('start'))!.ok,
      false,
    )
    assert.equal(judge(same, { ...same, hostMb: 90 }).find(r => r.metric.startsWith('host memory'))!.ok, true)
    assert.equal(judge(same, { ...same, hostMb: 90.1 }).find(r => r.metric.startsWith('host memory'))!.ok, false)
    assert.equal(verdict({ shareCostMb: 14.5 }, 'sharing'), true)
    assert.equal(verdict({ shareCostMb: 14.6 }, 'sharing'), false)
    for (const key of ['listBytes', 'instructionBytes', 'searchBytes'] as const) {
      assert.equal(
        judge(same, { ...same, [key]: same[key] }).every(r => r.ok),
        true,
      )
      assert.equal(judge(same, { ...same, [key]: same[key] + 1 }).filter(r => !r.ok).length, 1, key)
      assert.equal(
        judge(same, { ...same, [key]: same[key] - 100 }).every(r => r.ok),
        true,
        'smaller is fine',
      )
    }
    assert.equal(verdict({ packBytes: 250_000 }, 'npm pack'), true)
    assert.equal(verdict({ packBytes: 250_001 }, 'npm pack'), false)
    assert.equal(verdict({ mainBytes: 1_750_001 }, 'dist/host'), false)
  })

  test('the Skills start row: head with Skills on against off, +10% or +50 ms, on the paired median when there is one', () => {
    const skills = (head: object, base: object = {}) =>
      judge({ ...same, ...base }, { ...same, ...head }).find(r => r.metric.startsWith('skills start'))!
    // Without a paired difference, the two medians are compared.
    assert.equal(skills({ skillsOnMs: 450 }).ok, true)
    assert.equal(skills({ skillsOnMs: 450.5 }).ok, false)
    assert.equal(skills({ skillsOffMs: 1000, skillsOnMs: 1100 }).ok, true)
    assert.equal(skills({ skillsOffMs: 1000, skillsOnMs: 1101 }).ok, false)
    // With one, the verdict is on it and the columns are the medians: a slow stretch that moves both does not fail the row.
    assert.equal(skills({ skillsOnMs: 900, skillsDiffMs: 30, skillsPairs: 20 }).ok, true)
    assert.equal(skills({ skillsOnMs: 400, skillsDiffMs: 50.5, skillsPairs: 20 }).ok, false)
    assert.match(String(skills({ skillsDiffMs: 12.34, skillsPairs: 20 }).note), /paired \+12\.3 ms/)
    // A row that was not measured fails; it never passes silently.
    const missing = skills({ skillsOnMs: null })
    assert.equal(missing.ok, false)
    assert.equal(missing.na, true)
    assert.equal(judge(same, { ...same, skillsOffMs: null }).filter(r => !r.ok).length, 1)
  })

  test('the Skills start rounds go through pairedStart: fewer than 10 good rounds are not measured', () => {
    const rounds = Array.from({ length: 20 }, (_, i) => [400 + i, 410 + i] as [number, number])
    const got = pairedStart(rounds)
    assert.equal(got.startDiffMs, 10)
    assert.equal(got.startPairs, 20)
    assert.equal(pairedStart(rounds.slice(0, 9)).startDiffMs, null)
    // A failed start (null: no reply, or no Skills with them on) drops its round.
    const holes = [...rounds.slice(0, 12), [null, 420], [400, null]] as unknown as [number, number][]
    assert.equal(pairedStart(holes).startPairs, 12)
  })

  test('each system of the baseline plan can produce every row that it judges', async () => {
    const platform = { 'ubuntu-latest': 'linux', 'macos-latest': 'darwin', 'windows-latest': 'win32' } as const
    for (const runner of SYSTEMS) {
      const rows = judge(same, same, { memory: measuresMemory(platform[runner]) })
      assert.ok(
        rows.every(r => r.ok),
        runner,
      )
      assert.equal(rows.filter(r => 'skipped' in r).length, runner === 'macos-latest' ? 2 : 0, runner)
    }
    // The premise, checked on the system that runs this test: where a number is judged, memory.mjs reads one.
    const own = (await readTable()).find((p: { pid: number }) => p.pid === process.pid)
    assert.ok(own, 'the process table has this process')
    const number = typeof own.pb === 'number' || typeof own.ws === 'number'
    assert.equal(number, measuresMemory(process.platform))
  })

  test('the host memory comes from private bytes, or from the private memory of Linux', () => {
    assert.equal(hostBytes(data({ privateBytes: 600, workingSetPrivate: 5 })), 600)
    assert.equal(hostBytes(data({ privateBytes: null, workingSetPrivate: 480 })), 480)
    assert.equal(hostBytes(data({ privateBytes: null, workingSetPrivate: null })), null)
    assert.equal(hostBytes({}), null)
  })

  test('a healthy fixture round, with the failed down entry of every session, gives its memory', () => {
    const real = { privateBytes: 134549504, workingSetPrivate: 79306752 }
    assert.equal(hostBytes(data(real)), 134549504)
    assert.equal(hostBytes(data({ privateBytes: null, workingSetPrivate: 79306752 })), 79306752)
    // In real mode (--config) nothing fails on purpose: a failed key is a broken run there.
    const clean = sessions(6).map(x => ({ ...x, failed: [] }))
    assert.equal(hostBytes(data(real, { sessions: clean }, 'real')), 134549504)
    assert.equal(hostBytes(data(real, {}, 'real')), null)
  })

  test('a round that is not 6 healthy sessions gives no host memory, so its row fails', () => {
    const idle = { privateBytes: 600 }
    assert.equal(hostBytes(data(idle, { sessions: sessions(5) })), null, 'fewer than 6 sessions')
    assert.equal(hostBytes(data(idle, { stoppedAt: 4 })), null, 'the bench stopped on free RAM')
    for (const bad of [
      { ok: false, error: 'exited' },
      { failed: ['bench2'] },
      { failed: ['down', 'bench2'] },
      { failed: [] },
      { connectTimeout: true },
      { failed: undefined },
    ]) {
      const list = sessions(6)
      list[3] = { ...list[3], ...bad }
      assert.equal(hostBytes(data(idle, { sessions: list })), null, JSON.stringify(bad))
    }
    const rows = judge({ ...same, hostMb: 80 }, { ...same, hostMb: hostBytes(data(idle, { sessions: sessions(5) })) })
    assert.equal(rows.find(r => r.metric.startsWith('host memory'))!.ok, false)
  })

  test('the bytes of a role come from the field of the total, and only from a healthy round', () => {
    // Two hosts, a server copy of each (the second with a child process of its own), and the broker.
    const procs = [
      { pid: 1, ppid: 0, role: 'host', pb: 70, ws: 7 },
      { pid: 2, ppid: 0, role: 'host', pb: 71, ws: 7 },
      { pid: 3, ppid: 1, role: 'server bench1', pb: 20, ws: 2 },
      { pid: 4, ppid: 2, role: 'server bench1', pb: null, ws: 2 },
      { pid: 5, ppid: 4, role: 'server bench1', pb: 5, ws: 1 },
      { pid: 6, ppid: 0, role: 'broker', pb: 21, ws: 3 },
    ]
    const servers = roleBytes(data({ privateBytes: 187, procs }), isServer)
    assert.deepEqual(
      servers,
      { bytes: 25, copies: 2 },
      'a missing number counts 0, as in the total; a child is no copy',
    )
    assert.deepEqual(roleBytes(data({ privateBytes: null, workingSetPrivate: 22, procs }), isServer), {
      bytes: 5,
      copies: 2,
    })
    assert.deepEqual(
      roleBytes(data({ privateBytes: 187, procs }), r => r === 'host'),
      { bytes: 141, copies: 2 },
    )
    assert.equal(roleBytes(data({ privateBytes: 187, procs: procs.slice(0, 2) }), isServer), null, 'no server process')
    assert.equal(roleBytes(data({ privateBytes: 187 }), isServer), null, 'no process list')
    assert.equal(roleBytes(data({ privateBytes: 187, procs }, { sessions: sessions(5) }), isServer), null)
  })

  test('a sample with a process that has no number gives no memory: it would count 0 and look like a saving', () => {
    assert.equal(hostBytes(data({ privateBytes: 600, unmeasured: 1 })), null)
    assert.equal(
      roleBytes(data({ privateBytes: 600, unmeasured: 1, procs: [{ role: 'host', pb: 600 }] }), isServer),
      null,
    )
    assert.equal(hostBytes(data({ privateBytes: 600, unmeasured: undefined })), null, 'a sample that does not say')
    assert.equal(hostBytes(data({ privateBytes: 600, unmeasured: 0 })), 600)
  })

  // Run 47019171814 on Windows, MB a host, in the order of its turns: mem.mb with sharing off, serversMb its 18 server copies
  // (from per-role lines rounded to 0.1 MB a role), shared.mb with sharing on.
  const turn = (mb: number, serversMb: number, shared: number, servers = 18) => ({
    mem: { mb, serversMb, servers },
    shared: { mb: shared },
  })
  const probe = {
    base: [
      turn(135.66, 65.3, 84.378),
      turn(135.626, 65.233, 84.607),
      turn(136.462, 66.217, 84.317),
      turn(135.448, 65.267, 84.59),
    ],
    head: [
      turn(136.646, 65.967, 84.164),
      turn(136.301, 65.483, 84.181),
      turn(136.757, 66.1, 84.41),
      turn(136.429, 65.983, 84.264),
    ],
  }
  const sharing = (base: object, head: object) =>
    judge({ ...same, ...base }, { ...same, ...head }).find(r => r.metric.startsWith('sharing'))!

  test('the sharing row judges what sharing costs a host, so the servers of the unshared hosts do not move it', () => {
    const [base, head] = [memoryOf(probe.base), memoryOf(probe.head)]
    // The 0.52 between the builds is a real gap of this run, not noise: head's hosts with sharing off were 0.35 MB heavier in
    // all 4 rounds. With the builds swapped the same numbers fail (14.14 > 13.62 + 0.5). The 0.17% false fails of memoryOf
    // hold within one build pair in one run, from these 8 turns only.
    assert.ok(Math.abs(base.shareCostMb! - 14.14) < 0.01 && Math.abs(head.shareCostMb! - 13.62) < 0.01)
    assert.equal(sharing(base, head).ok, true)
    assert.equal(sharing(head, base).ok, false)
    assert.match(String(sharing(base, head).note), /saves 51\.\d and 52\.\d MB a host/)
    // The step of run 47019171814: the 6 copies of bench3 hold 3.7 MB more. It moves the saving, not the cost.
    const heavy = memoryOf(probe.head.map(t => turn(t.mem.mb + 3.7 / 6, t.mem.serversMb + 3.7 / 6, t.shared.mb)))
    assert.ok(heavy.sharedSavingMb! > head.sharedSavingMb! + 0.6)
    assert.ok(Math.abs(heavy.shareCostMb! - head.shareCostMb!) < 1e-9)
  })

  test('Linux samples each build first and second equally and requires six healthy turns per build', () => {
    const { order, minimum } = memoryPlan('linux')
    assert.equal(order.length, 16)
    for (let i = 0; i < order.length; i += 4) assert.deepEqual(order.slice(i, i + 4), ['base', 'head', 'head', 'base'])
    assert.equal(minimum, 6)
    assert.deepEqual(memoryPlan('win32').order, ['base', 'head', 'head', 'base', 'base', 'head'])
    const turns = [...probe.base, ...probe.base]
    const base = memoryOf(turns, minimum)
    assert.equal(sharing(base, base).ok, true)
    const missing = { mem: null, shared: null }
    assert.equal(sharing(base, memoryOf([...turns.slice(0, 5), missing, missing, missing], minimum)).na, true)
    const extra = (mb: number) =>
      memoryOf(
        turns.map(t => ({ ...t, shared: { mb: t.shared.mb + mb } })),
        minimum,
      )
    assert.equal(sharing(base, extra(0.49)).ok, true)
    assert.equal(sharing(base, extra(0.51)).ok, false)
  })

  test('each way to lose the saving raises the cost over the budget', () => {
    const base = memoryOf(probe.base)
    const worse = (mb: number) => memoryOf(probe.base.map(t => ({ ...t, shared: { mb: t.shared.mb + mb } })))
    // A second copy of one shared server (21.7 MB), or a broker or links 4 MB heavier, over 6 hosts.
    assert.equal(sharing(base, worse(21.7 / 6)).ok, false)
    assert.equal(sharing(base, worse(4 / 6)).ok, false)
    assert.equal(sharing(base, worse(0.49)).ok, true, 'the budget is 0.5 MB a host')
    // A host that is heavier in both modes is the host memory row, not this one.
    const hosts = memoryOf(probe.base.map(t => turn(t.mem.mb + 2, t.mem.serversMb, t.shared.mb + 2)))
    assert.equal(sharing(base, hosts).ok, true)
  })

  // Ubuntu, MB: a host 34.3, a server copy 9.9, the broker 11.7. With sharing off each of the 6 hosts has 3 copies of its own.
  const ubuntu = ({ link = 0, broker = 11.7, copies = 3 } = {}) =>
    turn(34.3 + 29.7, 29.7, 34.3 + link + (broker + copies * 9.9) / 6)

  test('after the collection each real loss of sharing still fails the row, on Ubuntu turns', () => {
    const of = (t: object) => memoryOf(Array.from({ length: 8 }, () => t) as never, 6)
    const base = of(ubuntu())
    assert.equal(sharing(base, of(ubuntu({ link: 0.2 }))).ok, true, 'the spread of the collected hosts passes')
    const losses = {
      'a second copy of a shared server': ubuntu({ copies: 4 }),
      'a heavier broker': ubuntu({ broker: 11.7 + 4 }),
      'a heavier broker link in the host': ubuntu({ link: 0.6 }),
      'a class that falls back to a direct server in each host': ubuntu({ copies: 2 + 6 }),
      'sharing silently off': turn(34.3 + 29.7, 29.7, 34.3 + 29.7),
    }
    for (const [name, lost] of Object.entries(losses)) assert.equal(sharing(base, of(lost)).ok, false, name)
  })

  test('each node process of a memory turn collects, and a host that did not drops the sample', () => {
    const log = path.join(dir, 'collected.txt')
    const env = { ...process.env, ...idleGcEnv(log), IDLE_GC_AFTER_MS: '1' }
    const r = spawnSync(process.execPath, ['-e', 'setTimeout(() => console.log(process.pid), 500)'], {
      env,
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(r.status, 0, r.stderr)
    const pid = Number(r.stdout)
    assert.equal(fs.readFileSync(log, 'utf8'), pid + '\n')
    const sample = data({
      procs: [
        { pid, role: 'host', pb: 34.3 * 1048576 },
        { pid: 0, role: 'broker', pb: 1 },
      ],
    })
    assert.equal(collectedHosts(sample, pid + '\n'), true)
    assert.equal(collectedHosts(sample, pid + 1 + '\n'), false)
    assert.equal(collectedHosts(data({ procs: [] }), ''), false)
    assert.deepEqual(eachHostMb(sample), [34.3])
    assert.match(
      idleGcEnv(log, { NODE_OPTIONS: '--no-warnings' }).NODE_OPTIONS,
      /^--no-warnings --expose-gc --require /,
    )
  })

  test('a turn where one unshared server was not classified as a server drops out, so it cannot lower the cost', () => {
    // 18 copies with sharing off, one of them labelled other (an unreadable command line): its bytes stay with the hosts.
    const MB = 1048576
    const procs = Array.from({ length: 6 }, (_, h) => [
      { pid: 100 + h, ppid: 0, role: 'host', pb: 69 * MB },
      ...[1, 2, 3].map(k => ({ pid: 10 * h + k, ppid: 100 + h, role: 'server bench' + k, pb: 21.8 * MB })),
    ]).flat()
    procs[1] = { ...procs[1], role: 'other' }
    const sample = data({ privateBytes: procs.reduce((s, p) => s + p.pb, 0), procs })
    const servers = roleBytes(sample, isServer)!
    assert.equal(servers.copies, 17)
    const [a, b, c] = probe.base
    const missed = turn(a.mem.mb, servers.bytes / 6 / MB, a.shared.mb, servers.copies)
    assert.ok(a.shared.mb - (missed.mem.mb - missed.mem.serversMb) < a.shared.mb - (a.mem.mb - a.mem.serversMb) - 3)
    assert.equal(memoryOf([missed, b, c]).shareCostMb, memoryOf([b, c]).shareCostMb)
    assert.equal(memoryOf([missed]).shareCostMb, null)
  })

  test('a turn without both samples and the server bytes gives no cost, and no turn fails the row', () => {
    const [a, b] = probe.base
    assert.equal(memoryOf([a, { mem: null, shared: b.shared }]).shareCostMb, a.shared.mb - (a.mem.mb - a.mem.serversMb))
    assert.equal(memoryOf([{ mem: { mb: 135, serversMb: null, servers: 0 }, shared: { mb: 84 } }]).shareCostMb, null)
    const none = memoryOf([])
    assert.deepEqual(none, { hostMb: null, sharedSavingMb: null, shareCostMb: null })
    assert.equal(sharing(memoryOf(probe.base), none).ok, false)
    assert.equal(sharing(memoryOf(probe.base), none).na, true)
  })

  test('a search or list reply that is an error, an isError result or empty gives no bytes, so its row fails', () => {
    const init = { result: { instructions: 'use run_code' } }
    const list = { result: { tools: [{ name: 'run_code' }] } }
    const search = { result: { content: [{ type: 'text', text: 'tools' }] } }
    const good = checkedBytes(init, list, search)
    assert.ok(good.instructionBytes! > 0 && good.listBytes! > 0 && good.searchBytes! > 0)
    const rpcError = { error: { code: -32603, message: 'boom' } }
    assert.equal(checkedBytes(init, list, rpcError).searchBytes, null)
    assert.equal(
      checkedBytes(init, list, { result: { isError: true, content: [{ type: 'text', text: 'failed' }] } }).searchBytes,
      null,
    )
    assert.equal(checkedBytes(init, list, { result: { content: [] } }).searchBytes, null)
    assert.equal(checkedBytes(init, list, undefined).searchBytes, null)
    assert.equal(checkedBytes(rpcError, list, search).instructionBytes, null)
    assert.equal(checkedBytes({ result: {} }, list, search).instructionBytes, null)
    assert.equal(checkedBytes(init, { result: { tools: [] } }, search).listBytes, null)
    const row = judge(same, { ...same, searchBytes: checkedBytes(init, list, rpcError).searchBytes }).find(r =>
      r.metric.startsWith('search_tools'),
    )!
    assert.equal(row.ok, false)
    assert.match(renderBaseline([row]), /FAIL \(not measured\)/)
  })

  test('the macOS memory rows are left out with a reason, and a lost number on Linux or Windows fails', () => {
    const lost = { ...same, hostMb: null, shareCostMb: null }
    assert.equal(judge(lost, lost, { memory: true }).filter(r => !r.ok).length, 2)
    const rows = judge(lost, lost, { memory: false })
    assert.ok(rows.every(r => r.ok))
    assert.match(renderBaseline(rows), /\| not judged: this system has no private memory number for a process \|/)
  })

  test('the start is judged by the paired differences of interleaved rounds, so a slow stretch cancels', () => {
    const start = (pairs: number[][]) => {
      const p = pairedStart(pairs)
      const rows = judge(
        { ...same, startMs: p.startMs },
        { ...same, startMs: p.headStartMs, startDiffMs: p.startDiffMs, startPairs: p.startPairs },
      )
      return rows.find(r => r.metric.startsWith('start'))!
    }
    // The two runs of the same code on macOS: medians 214 against 156, then 189.5 against 258.5 (+69 ms, over the budget).
    // Rounds of one run share their stretch: a slow stretch adds the same to both builds of a round.
    const rounds = (stretch: (i: number) => number, shift: number) =>
      Array.from({ length: 30 }, (_, i) => [190 + stretch(i) + (i % 3), 190 + shift + stretch(i) + (i % 5)])
    assert.equal(start(rounds(i => (i >= 10 && i < 25 ? 120 : 0), 0)).ok, true, 'a slow stretch, same code')
    assert.equal(start(rounds(() => 0, 40)).ok, true, '+40 ms is inside the budget')
    assert.equal(start(rounds(i => (i >= 10 && i < 25 ? 120 : 0), 70)).ok, false, '+70 ms inside a slow stretch')
    const row = start(rounds(() => 0, 70))
    assert.match(row.budget, /judged on the median of 30 paired differences/)
    // The columns show the medians, the result cell shows the paired median that decided.
    assert.match(renderBaseline([row]), /\| FAIL \(paired \+7\d\.\d ms\) \|$/m)
    const calm = start(rounds(i => (i >= 10 && i < 25 ? 120 : 0), 0))
    assert.match(renderBaseline([calm]), /\| pass \(paired [+-]?\d+\.\d ms\) \|$/m)
    // Fewer than 10 rounds, or lost starts, is not measured: the row fails.
    const few = start(rounds(() => 0, 0).slice(0, 9))
    assert.equal(few.ok, false)
    assert.equal(few.na, true)
    assert.equal(
      start(rounds(() => 0, 0).map((p, i) => (i % 2 ? [null, p[1]] : p)) as never).ok,
      true,
      '15 good rounds are enough',
    )
    assert.equal(pairedStart([]).startMs, null)
  })

  test('on a noisy runner the paired start fails an unchanged build rarely and a build 80 ms slower nearly always', () => {
    // A seeded model of a shared runner: a stretch offset that changes at random for all starts, plus spikes on single starts.
    let seed = 777
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd())
    const expo = (mean: number) => -mean * Math.log(rnd() + 1e-12)
    const fails = (shift: number, trials: number) => {
      let failed = 0
      for (let k = 0; k < trials; k++) {
        let stretch = 0
        const start = (level: number) => level + stretch + gauss() * 20 + (rnd() < 0.2 ? expo(80) : 0)
        const pairs: number[][] = []
        for (let i = 0; i < 30; i++) {
          if (rnd() < 0.06) stretch = rnd() < 0.5 ? 0 : expo(120)
          const first = start(i % 2 ? 150 : 150 + shift)
          const second = start(i % 2 ? 150 + shift : 150)
          pairs.push(i % 2 ? [first, second] : [second, first])
        }
        const p = pairedStart(pairs)
        const row = judge(
          { ...same, startMs: p.startMs },
          { ...same, startMs: p.headStartMs, startDiffMs: p.startDiffMs, startPairs: p.startPairs },
        ).find(r => r.metric.startsWith('start'))!
        if (!row.ok) failed++
      }
      return failed / trials
    }
    assert.ok(fails(0, 400) <= 0.01, 'an unchanged build')
    assert.ok(fails(80, 400) >= 0.95, 'a build 80 ms slower')
  })

  test('a metric that was not measured is n/a and fails: it never passes silently', () => {
    const rows = judge({ ...same, hostMb: null, shareCostMb: null }, { ...same, hostMb: 500, shareCostMb: null })
    assert.equal(rows.filter(r => !r.ok).length, 2)
    assert.equal(rows.filter(r => r.na).length, 2)
    assert.ok(rows.filter(r => !r.na).every(r => r.ok))
    const text = renderBaseline(rows)
    assert.match(text, /\| host memory MB .* \| n\/a \| 500\.0 \| \+10 MB \| FAIL \(not measured\) \|/)
    assert.match(text, /Tokens and cost need a Claude login/)
  })

  test('the median of a list ignores what is not a number', () => {
    assert.equal(median([3, 1, 2]), 2)
    assert.equal(median([4, 1, 2, 3]), 2.5)
    assert.equal(median([null, undefined, NaN] as never), null)
    assert.equal(median([]), null)
  })
})

describe('the plan of a run', () => {
  const names = (jobs: { name: string }[]) => jobs.map(j => j.name)
  const macs = (plan: ReturnType<typeof planOf>) =>
    [...plan.stress, ...plan.baseline].filter(j => j.os === 'macos-latest').length

  test('each profile has its systems and Node versions, and at most 3 macOS jobs', () => {
    const jobs = (profile: string) =>
      planOf({ event: 'workflow_dispatch', inputs: { profile }, tags: [{ name: 'v1.0.4', sha: 'b'.repeat(40) }] })
    assert.equal(jobs('flakes').stress.length, 6)
    assert.deepEqual([...new Set(jobs('flakes').stress.map(j => j.node))].sort(), ['22.13', '24'])
    assert.equal(jobs('load').stress.length, 3)
    assert.equal(jobs('bench').stress.length, 3)
    // cpu1 has no macOS job: macOS cannot limit a job to one CPU.
    assert.deepEqual(names(jobs('cpu1').stress), ['cpu1 ubuntu-latest node 24', 'cpu1 windows-latest node 24'])
    const baseline = jobs('baseline')
    assert.equal(baseline.stress.length, 0)
    assert.equal(baseline.baseline.length, 3)
    for (const profile of ['flakes', 'load', 'cpu1', 'bench', 'baseline']) assert.ok(macs(jobs(profile)) <= 3, profile)
  })

  const tag = (name: string, sha: string) => ({ name, sha })
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const C = 'c'.repeat(40)
  const HEAD = 'd'.repeat(40)

  test('the weekly schedule is flakes and baseline against the newest release tag: 9 jobs, 3 on macOS', () => {
    const tags = [tag('v1.0.3', A), tag('v1.0.4', B)]
    const plan = planOf({ event: 'schedule', tags, head: HEAD })
    assert.equal(plan.stress.length + plan.baseline.length, 9)
    assert.equal(macs(plan), 3)
    assert.deepEqual(plan.base, { ref: 'v1.0.4', sha: B, explicit: false })
    assert.throws(() => planOf({ event: 'schedule', head: HEAD }), /no release tag/)
    // An input of a dispatch never reaches a scheduled run.
    const ignored = planOf({ event: 'schedule', tags, head: HEAD, inputs: { base: 'dev' } })
    assert.deepEqual(ignored.base, { ref: 'v1.0.4', sha: B, explicit: false })
  })

  test('the default base is the highest stable tag at another commit than the head', () => {
    const tags = [tag('v1.0.9', A), tag('v1.0.10', B), tag('v0.12.20', C), tag('v1.0.2', C)]
    // main is ahead of the newest tag: that tag
    assert.equal(defaultBase(tags, HEAD).name, 'v1.0.10')
    // the head is the newest tag's commit: the one before, never the head itself
    assert.equal(defaultBase(tags, B).name, 'v1.0.9')
    // two tags on the head's commit are both skipped
    assert.equal(defaultBase([...tags, tag('v1.0.11', B)], B).name, 'v1.0.9')
    // a prerelease, latest and a short version are never picked
    assert.equal(
      defaultBase([tag('v1.1.0-beta.1', A), tag('latest', A), tag('v2', A), tag('v1.0.4', B)], HEAD).name,
      'v1.0.4',
    )
    assert.throws(() => defaultBase([tag('v1.1.0-beta.1', A), tag('latest', B)], HEAD), /no release tag/)
    assert.throws(() => defaultBase([tag('v1.0.4', HEAD)], HEAD), /no release tag/)
    assert.throws(() => defaultBase([], HEAD), /no release tag/)
  })

  test('an empty base of a dispatch is the default, an explicit one is kept as given, and a push compares with main', () => {
    const tags = [tag('v1.0.4', B)]
    const base = (inputs: Record<string, string>, head = HEAD) =>
      planOf({ event: 'workflow_dispatch', inputs: { profile: 'baseline', ...inputs }, tags, head }).base
    assert.deepEqual(base({ base: '' }), { ref: 'v1.0.4', sha: B, explicit: false })
    assert.deepEqual(base({}), { ref: 'v1.0.4', sha: B, explicit: false })
    // the head on the newest tag: a self-comparison is never the default
    assert.throws(() => base({}, B), /no release tag/)
    // diagnostics: main, a branch, a tag and the head itself stay possible
    assert.deepEqual(base({ base: 'main' }), { ref: 'main', explicit: true })
    assert.deepEqual(base({ base: 'v1.0.4' }, B), { ref: 'v1.0.4', explicit: true })
    assert.deepEqual(base({ base: HEAD }), { ref: HEAD, explicit: true })
    assert.deepEqual(planOf({ event: 'push', branch: { profile: 'baseline' }, tags, head: HEAD }).base, {
      ref: 'main',
      explicit: false,
    })
    assert.equal(planOf({ event: 'push', branch: { profile: 'baseline', base: 'v1.0.3' } }).base?.ref, 'v1.0.3')
  })

  test('the tag list is read only when the default base is needed, and a plan with no baseline job has no base', () => {
    const boom = () => {
      throw new Error('tags read')
    }
    assert.equal(planOf({ event: 'workflow_dispatch', inputs: { profile: 'flakes' }, tags: boom }).base, null)
    assert.throws(
      () => planOf({ event: 'workflow_dispatch', inputs: { profile: 'baseline' }, tags: boom }),
      /tags read/,
    )
    assert.equal(
      planOf({ event: 'workflow_dispatch', inputs: { profile: 'baseline', base: 'main' }, tags: boom }).base?.ref,
      'main',
    )
  })

  test('the plan resolves the base to a commit: a ref that does not resolve fails by name, a 40-hex value passes', () => {
    const commits: Record<string, string> = { main: A, 'release/v1': B }
    const commitOf = (ref: string) => commits[ref] ?? null
    const plan = (base: string) =>
      resolvePlan(planOf({ event: 'workflow_dispatch', inputs: { profile: 'baseline', base } }), commitOf)
    assert.equal(plan('main').base?.sha, A)
    assert.equal(plan('release/v1').base?.sha, B)
    assert.equal(plan(C).base?.sha, C)
    assert.throws(() => plan('nope'), /base nope does not resolve to a commit/)
    // a tag of the default keeps the commit of the list, with no lookup
    const tags = [tag('v1.0.4', B)]
    const def = resolvePlan(planOf({ event: 'schedule', tags, head: HEAD }), () => assert.fail('no lookup'))
    assert.equal(def.base?.sha, B)
    const none = resolvePlan(planOf({ event: 'workflow_dispatch', inputs: { profile: 'flakes' } }), commitOf)
    assert.equal(none.base, null)
  })

  test('an explicit base that is the head gives a warning line, a default or another commit gives none', () => {
    const self = resolvePlan(
      planOf({ event: 'workflow_dispatch', inputs: { profile: 'baseline', base: 'main' } }),
      () => HEAD,
    )
    assert.match(selfComparison(self, HEAD)!, /^::warning::base main is the head commit d{40}: .*itself$/)
    const other = resolvePlan(
      planOf({ event: 'workflow_dispatch', inputs: { profile: 'baseline', base: 'main' } }),
      () => A,
    )
    assert.equal(selfComparison(other, HEAD), null)
    assert.equal(selfComparison(planOf({ event: 'workflow_dispatch', inputs: { profile: 'flakes' } }), HEAD), null)
  })

  test('plan.json says what ran: version, event, head, profiles and the base as a commit', () => {
    const tags = [tag('v1.0.4', B)]
    const sched = resolvePlan(planOf({ event: 'schedule', tags, head: HEAD }), () => null)
    assert.deepEqual(planJson(sched, { event: 'schedule', head: HEAD }), {
      v: 1,
      event: 'schedule',
      head: HEAD,
      profiles: ['flakes', 'baseline'],
      baseline: { ref: 'v1.0.4', sha: B, explicit: false },
    })
    const explicit = resolvePlan(
      planOf({ event: 'workflow_dispatch', inputs: { profile: 'baseline', base: 'main' } }),
      () => A,
    )
    assert.deepEqual(planJson(explicit, { event: 'workflow_dispatch', head: HEAD }).baseline, {
      ref: 'main',
      sha: A,
      explicit: true,
    })
    const flakes = planOf({ event: 'workflow_dispatch', inputs: { profile: 'flakes' } })
    assert.equal(planJson(flakes, { event: 'workflow_dispatch', head: HEAD }).baseline, null)
  })

  test('a push to stress/** runs the profile of the stress.json of the branch, flakes by default', () => {
    assert.ok(planOf({ event: 'push' }).stress.every(j => j.profile === 'flakes'))
    const plan = planOf({
      event: 'push',
      branch: { profile: 'one', target: 'tests/lazy.e2e.mjs', count: 7, os: 'windows-latest', node: '24' },
    })
    assert.deepEqual(
      plan.stress.map(j => [j.name, j.target, j.count]),
      [['one windows-latest node 24', 'tests/lazy.e2e.mjs', '7']],
    )
  })

  test('os and node narrow the jobs, and one takes a target, a pattern and a count', () => {
    const plan = planOf({
      event: 'workflow_dispatch',
      inputs: {
        profile: 'one',
        target: 'tests/lazy.e2e.mjs',
        pattern: '2 s kill',
        count: '200',
        os: 'macos-latest',
        node: '22.13',
        base: 'dev',
      },
    })
    assert.deepEqual(plan.stress, [
      {
        profile: 'one',
        os: 'macos-latest',
        node: '22.13',
        name: 'one macos-latest node 22.13',
        target: 'tests/lazy.e2e.mjs',
        pattern: '2 s kill',
        count: '200',
      },
    ])
    assert.equal(plan.base, null)
    assert.equal(
      planOf({ event: 'workflow_dispatch', inputs: { profile: 'flakes', os: 'ubuntu-latest' } }).stress.length,
      2,
    )
    assert.equal(
      planOf({ event: 'workflow_dispatch', inputs: { profile: 'one', target: 'tests/x.test.ts' } }).stress.length,
      3,
    )
  })

  test('a bad profile, system, Node, target or count is refused', () => {
    const bad = (inputs: Record<string, string>, why: RegExp) =>
      assert.throws(() => planOf({ event: 'workflow_dispatch', inputs }), why)
    bad({ profile: 'nope' }, /no profile nope/)
    bad({ profile: 'flakes', os: 'solaris' }, /os is all or one of/)
    bad({ profile: 'flakes', node: '18' }, /node is default/)
    bad({ profile: 'one' }, /target is a path/)
    bad({ profile: 'one', target: '../etc/passwd' }, /target is a path/)
    bad({ profile: 'one', target: 'tests/x; rm -rf /' }, /target is a path/)
    bad({ profile: 'one', target: '$(id)' }, /target is a path/)
    bad({ profile: 'one', target: 'tests/x.ts', count: '0' }, /count is a whole number/)
    bad({ profile: 'one', target: 'tests/x.ts', count: '99999' }, /count is a whole number/)
    bad({ profile: 'one', target: 'tests/x.ts', count: '1.5' }, /count is a whole number/)
    // The base reaches $GITHUB_OUTPUT: a newline must not forge a line of output.
    for (const base of ['main\nstress={"include":[]}', 'main\r\nx=1', '-x', '../x', 'a b', 'a;b', 'v1\n'])
      bad({ profile: 'baseline', base }, /base is a ref/)
    assert.equal(
      planOf({ event: 'workflow_dispatch', inputs: { profile: 'baseline', base: 'release/v1.0.5' } }).base?.ref,
      'release/v1.0.5',
    )
    assert.throws(
      () => planOf({ event: 'push', branch: { profile: 'baseline', base: 'x\nstress=1' } }),
      /base is a ref/,
    )
  })

  test('the outputs are one line each, as $GITHUB_OUTPUT wants, with no newline inside a value', () => {
    const lines = planOutputs(planOf({ event: 'schedule', tags: [tag('v1.0.4', B)], head: HEAD })).split('\n')
    assert.deepEqual(
      lines.map(l => l.split('=')[0]),
      ['stress', 'has_stress', 'baseline', 'has_baseline', 'base', 'base_ref'],
    )
    assert.equal(lines[4], 'base=' + B)
    assert.equal(lines[5], 'base_ref=v1.0.4')
    assert.equal(JSON.parse(lines[0]!.slice('stress='.length)).include.length, 6)
    assert.equal(lines[1], 'has_stress=true')
    assert.equal(
      planOutputs(planOf({ event: 'workflow_dispatch', inputs: { profile: 'baseline', base: 'main' } })).split('\n')[1],
      'has_stress=false',
    )
  })
})

describe('the plan command in a git repository', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stress-plan-'))
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'stress-gitcfg-'))
  fs.writeFileSync(path.join(empty, 'config'), '')
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(empty, { recursive: true, force: true })
  })
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(empty, 'config'), GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, env: gitEnv })
    assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr)
    return r.stdout.trim()
  }
  const commit = (name: string) => {
    fs.writeFileSync(path.join(dir, name), name)
    git('add', '-A')
    git('commit', '-q', '-m', name)
    return git('rev-parse', 'HEAD')
  }
  let c1 = ''
  let c2 = ''
  let c3 = ''
  before(() => {
    fs.mkdirSync(path.join(dir, 'scripts'))
    fs.copyFileSync(
      path.join(import.meta.dirname, '..', 'scripts', 'stress.mjs'),
      path.join(dir, 'scripts', 'stress.mjs'),
    )
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 't@example.invalid')
    git('config', 'user.name', 't')
    git('config', 'commit.gpgsign', 'false')
    git('config', 'tag.gpgsign', 'false')
    c1 = commit('one')
    git('tag', 'v1.0.1')
    c2 = commit('two')
    git('tag', '-a', 'v1.0.2', '-m', 'annotated')
    c3 = commit('three')
    git('tag', 'v1.0.3')
    git('tag', 'v1.1.0-beta.1')
    git('branch', 'side', c1)
    git('update-ref', 'refs/remotes/origin/feature', c2)
  })

  let calls = 0
  const plan = (env: Record<string, string>) => {
    const out = path.join(dir, 'plan-out', 'plan-' + ++calls + '.json')
    const r = spawnSync(process.execPath, ['scripts/stress.mjs', 'plan', '--plan-json', out], {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        PATH: process.env.PATH ?? '',
        SystemRoot: process.env.SystemRoot ?? '',
        EVENT_NAME: 'workflow_dispatch',
        INPUT_PROFILE: 'baseline',
        ...env,
      },
    })
    const lines = Object.fromEntries(
      r.stdout
        .split('\n')
        .filter(l => /^[a-z_]+=/.test(l))
        .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
    return { r, lines, json: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null }
  }

  test('an empty base is the newest stable tag not at the head, as the commit (an annotated tag is peeled)', () => {
    const got = plan({ GITHUB_SHA: c3 })
    assert.equal(got.r.status, 0, got.r.stderr)
    assert.equal(got.lines.base, c2)
    assert.equal(got.lines.base_ref, 'v1.0.2')
    assert.notEqual(got.lines.base, git('rev-parse', 'v1.0.2'), 'the tag object is not the commit')
    assert.deepEqual(got.json, {
      v: 1,
      event: 'workflow_dispatch',
      head: c3,
      profiles: ['baseline'],
      baseline: { ref: 'v1.0.2', sha: c2, explicit: false },
    })
  })

  test('the head comes from GITHUB_SHA, and with none from HEAD', () => {
    const fromEnv = plan({ GITHUB_SHA: c2 })
    assert.equal(fromEnv.r.status, 0, fromEnv.r.stderr)
    assert.equal(fromEnv.lines.base_ref, 'v1.0.3')
    const fromGit = plan({})
    assert.equal(fromGit.r.status, 0, fromGit.r.stderr)
    assert.equal(fromGit.lines.base_ref, 'v1.0.2')
  })

  test('an explicit ref is kept: a local branch, an origin/ branch by its short name, and the head with a warning', () => {
    const local = plan({ GITHUB_SHA: c3, INPUT_BASE: 'side' })
    assert.equal(local.r.status, 0, local.r.stderr)
    assert.equal(local.lines.base, c1)
    const remote = plan({ GITHUB_SHA: c3, INPUT_BASE: 'feature' })
    assert.equal(remote.r.status, 0, remote.r.stderr)
    assert.equal(remote.lines.base, c2)
    assert.equal(remote.json.baseline.explicit, true)
    const self = plan({ GITHUB_SHA: c3, INPUT_BASE: 'main' })
    assert.equal(self.r.status, 0, self.r.stderr)
    assert.equal(self.lines.base, c3)
    assert.match(self.r.stdout, /^::warning::base main is the head commit /m)
    const quiet = plan({ GITHUB_SHA: c3 })
    assert.equal(quiet.r.status, 0, quiet.r.stderr)
    assert.equal(quiet.r.stdout.includes('::warning::'), false)
  })

  test('a ref that does not resolve fails with its name and writes no plan', () => {
    const got = plan({ GITHUB_SHA: c3, INPUT_BASE: 'nope' })
    assert.notEqual(got.r.status, 0)
    assert.match(got.r.stderr, /base nope does not resolve to a commit/)
    assert.equal(got.json, null)
  })
})

describe('the hash rows of the upgrade gate', () => {
  const same = (hash: string | null = sha256('same')) => Object.fromEntries(HASH_METRICS.map(m => [m, hash]))
  const withRow = (metric: string, hash: string | null) => ({ ...same(), [metric]: hash })
  const instruction = hashMetric('instructions', 'demo', 'legacy')
  const rowOf = (rows: ReturnType<typeof judgeHashes>, metric: string) => rows.find(r => r.metric === metric)!

  test('equal hashes pass, and a row is judged on the hash, not on the length', () => {
    const rows = judgeHashes(same(), same())
    assert.equal(rows.length, HASH_METRICS.length)
    assert.ok(rows.every(r => r.ok && !r.na && r.budget === 'equal'))
    // Two texts of one length: a judgement on length would pass them.
    assert.equal('instructions A'.length, 'instructions B'.length)
    assert.equal(rowOf(judgeHashes(withRow(instruction, sha256('instructions A')), same()), instruction).ok, false)
  })

  test('one changed byte fails the row of that metric only', () => {
    const rows = judgeHashes(same(), withRow(instruction, sha256('instructiont')))
    assert.deepEqual(
      rows.filter(r => !r.ok).map(r => r.metric),
      [instruction],
    )
  })

  test('a null on either side fails, also two nulls', () => {
    for (const [b, h] of [
      [null, sha256('x')],
      [sha256('x'), null],
      [null, null],
    ] as const) {
      const row = rowOf(judgeHashes(withRow(instruction, b), withRow(instruction, h)), instruction)
      assert.equal(row.ok, false)
      assert.equal(row.na, true)
    }
    // A metric that is missing from a build was not measured.
    const missing = Object.fromEntries(HASH_METRICS.slice(1).map(m => [m, sha256('same')]))
    assert.equal(judgeHashes(missing, same())[0]!.ok, false)
  })

  test('a differs entry parses only with a reason, a PR number, and for the broker two distinct digests', () => {
    const entries = parseDiffers(JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'stress.json'), 'utf8')))
    const entry = entries[0]!
    const { fromSha256: from, toSha256: to } = entry
    const parse = (over: object) => parseDiffers({ baseline: { differs: [{ ...entry, ...over }] } })
    assert.equal(parse({}).length, 1)
    const bad = /two distinct broker hashes/
    for (const [name, over, message] of [
      ['no digests', { fromSha256: undefined, toSha256: undefined }, bad],
      ['no from', { fromSha256: undefined }, bad],
      ['no to', { toSha256: undefined }, bad],
      ['uppercase from', { fromSha256: from.toUpperCase() }, bad],
      ['short to', { toSha256: to.slice(1) }, bad],
      ['non-hex from', { fromSha256: 'g'.repeat(64) }, bad],
      ['numeric to', { toSha256: 5 }, bad],
      ['identical', { toSha256: from }, bad],
      ['digests on another row', { row: instruction }, bad],
      ['empty reason', { reason: '  ' }, /needs a reason/],
      ['no reason', { reason: undefined }, /needs a reason/],
      ['pr 0', { pr: 0 }, /needs a PR number/],
      ['pr negative', { pr: -3 }, /needs a PR number/],
      ['pr fractional', { pr: 1.5 }, /needs a PR number/],
      ['pr text', { pr: '349' }, /needs a PR number/],
    ] as const)
      assert.throws(() => parse(over), message, name)
    assert.throws(
      () => parseDiffers({ baseline: { differs: [entry, entry] } }),
      /names a row twice: dist\/host\/broker/,
    )
    const byte = { row: 'tools/list bytes', reason: 'r', pr: 1, max: 9 }
    assert.throws(() => parseDiffers({ baseline: { differs: [byte, { ...byte, max: 99 }] } }), /names a row twice/)
  })

  test('a broker row that differs passes only for the reviewed pair, then equality is required again', () => {
    const [entry] = parseDiffers(JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'stress.json'), 'utf8')))
    const { fromSha256: from, toSha256: to } = entry
    const verdict = (a: string, b: string, list: object[] = [entry]) =>
      rowOf(judgeHashes(withRow(BROKER_METRIC, a), withRow(BROKER_METRIC, b), list), BROKER_METRIC).ok
    assert.equal(verdict(from, to), true)
    assert.equal(verdict(from, from), false, 'reviewed change missing from the head')
    assert.equal(verdict(to, from), false, 'reversed')
    assert.equal(verdict(sha256('unrelated'), sha256('other head')), false, 'unrelated base, other head')
    assert.equal(verdict(sha256('other base'), to), false, 'unrelated base, reviewed head')
    assert.equal(verdict(from, sha256('unreviewed')), false, 'unreviewed head')
    assert.equal(verdict(to, sha256('next')), false, 'base advanced, head differs')
    assert.equal(verdict(to, to), true, 'base advanced, equal')
    assert.equal(verdict(from, to, []), false, 'no entry')
    const unparsed = { row: BROKER_METRIC, reason: 'r', pr: 1 }
    assert.equal(verdict(from, to, [unparsed]), false, 'no pair')
    assert.equal(verdict(from, sha256('any'), [{ ...unparsed, fromSha256: from }]), false, 'from only')
    assert.equal(verdict(from, to, [{ ...unparsed, toSha256: to }]), false, 'to only')
    assert.equal(rowOf(judgeHashes(same(), withRow(instruction, to), [entry]), instruction).ok, false)
    const rows = judgeHashes(withRow(BROKER_METRIC, from), { ...withRow(BROKER_METRIC, to), [instruction]: to }, [
      entry,
    ])
    assert.equal(rowOf(rows, BROKER_METRIC).differs, `${entry.reason}, PR ${entry.pr}`)
    assert.deepEqual(
      rows.filter(row => !row.ok).map(row => row.metric),
      [instruction],
    )
  })

  test('the six tools/list rows have no exception: the text is the one of 1.1.5', () => {
    const entries = parseDiffers(JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'stress.json'), 'utf8')))
    assert.deepEqual(
      entries.filter(e => e.row.startsWith('tools/list')),
      [],
    )
    const golden = JSON.parse(fs.readFileSync(path.join(REPO, 'tests/fixtures/upstream-golden.json'), 'utf8'))
    const current = sha256(JSON.stringify(JSON.parse(golden.beforeInit).result))
    assert.equal(current, 'db6d7078c349197f0c98d173a710eb8a9906e8001ae3ecce23c4dc2cf27189ba')
  })

  test('a tools/list row that differs passes only for the reviewed pair', () => {
    const [from, to] = [sha256('the old text'), sha256('the new text')]
    for (const c of HASH_CONFIGS) {
      for (const m of HASH_MODES) {
        const row = hashMetric('tools/list', c, m)
        const entries = parseDiffers({
          baseline: { differs: [{ row, reason: 'r', pr: 1, fromSha256: from, toSha256: to }] },
        })
        const verdict = (a: string, b: string) => rowOf(judgeHashes(withRow(row, a), withRow(row, b), entries), row).ok
        assert.equal(verdict(from, to), true)
        assert.equal(verdict(to, from), false)
        assert.equal(verdict(from, sha256('other schema')), false)
        assert.equal(verdict(sha256('other base'), to), false)
        assert.equal(verdict(to, to), true)
        assert.equal(verdict(to, sha256('next')), false)
        assert.throws(() => parseDiffers({ baseline: { differs: [{ row, reason: 'r', pr: 1 }] } }), /two distinct/)
      }
    }
  })

  test('a row in differs that differs passes with its reason, one that is equal fails as stale', () => {
    const differs = [{ row: instruction, reason: 'the text names the new protocol', pr: 13 }]
    const row = rowOf(judgeHashes(same(), withRow(instruction, sha256('other')), differs), instruction)
    assert.equal(row.ok, true)
    assert.equal(row.differs, 'the text names the new protocol, PR 13')
    assert.match(renderBaseline([row]), /\| differs \(expected: the text names the new protocol, PR 13\) \|/)
    const stale = rowOf(judgeHashes(same(), same(), differs), instruction)
    assert.equal(stale.ok, false)
    assert.equal(stale.stale, true)
    assert.match(renderBaseline([stale]), /FAIL \(listed in baseline\.differs but equal/)
    // The list names one row: another differing row still fails.
    const other = hashMetric('tools/list', 'demo', 'legacy')
    assert.equal(rowOf(judgeHashes(same(), withRow(other, sha256('o')), differs), other).ok, false)
  })

  test('the list is checked: a known row, a reason and a PR number', () => {
    const ok = { row: instruction, reason: 'why', pr: 13 }
    assert.deepEqual(parseDiffers({ baseline: { differs: [ok] } }), [ok])
    assert.deepEqual(parseDiffers({}), [])
    for (const bad of [
      { ...ok, row: 'no such row' },
      { ...ok, reason: ' ' },
      { ...ok, pr: 0 },
      { ...ok, pr: '13' },
    ])
      assert.throws(() => parseDiffers({ baseline: { differs: [bad] } }), /baseline\.differs/)
    assert.throws(() => parseDiffers({ baseline: { differs: 'x' } }), /must be a list/)
  })

  test('a byte row in differs passes while base < head <= max, fails over the cap or when it did not grow', () => {
    const base = {
      startMs: 400,
      hostMb: 80,
      shareCostMb: 1,
      listBytes: 2849,
      instructionBytes: 100,
      searchBytes: 100,
      packBytes: 1000,
      mainBytes: 1000,
    }
    const entry = { row: 'tools/list bytes', reason: 'the new line', pr: 314, max: 2933 }
    const find = (head: object, differs: object[]) =>
      judge(base, { ...base, ...head }, { differs }).find(r => r.metric === 'tools/list bytes')!
    const grown = find({ listBytes: 2933 }, [entry])
    assert.equal(grown.ok, true)
    assert.equal(grown.differs, 'the new line, PR 314')
    assert.match(renderBaseline([grown]), /| differs (expected: the new line, PR 314) |/)
    assert.equal(find({ listBytes: 2934 }, [entry]).ok, false)
    for (const listBytes of [2849, 2800]) {
      const stale = find({ listBytes }, [entry])
      assert.equal(stale.ok, false)
      assert.equal(stale.stale, true)
    }
    // No entry: any growth fails, and no growth passes.
    assert.equal(find({ listBytes: 2850 }, []).ok, false)
    assert.equal(find({ listBytes: 2849 }, []).ok, true)
    // The entry names one row: another byte row still fails on growth.
    const other = judge(base, { ...base, searchBytes: 101 }, { differs: [entry] }).find(
      r => r.metric === 'search_tools bytes',
    )!
    assert.equal(other.ok, false)
  })

  test('a byte row in differs needs an integer max, a hash row takes none', () => {
    const byte = { row: 'tools/list bytes', reason: 'why', pr: 314, max: 2933 }
    assert.deepEqual(parseDiffers({ baseline: { differs: [byte] } }), [byte])
    for (const bad of [
      { ...byte, max: undefined },
      { ...byte, max: 0 },
      { ...byte, max: 2933.5 },
      { ...byte, max: '2933' },
    ])
      assert.throws(() => parseDiffers({ baseline: { differs: [bad] } }), /needs an integer max/)
    assert.throws(
      () => parseDiffers({ baseline: { differs: [{ row: instruction, reason: 'why', pr: 13, max: 5 }] } }),
      /takes max on a byte row only/,
    )
  })

  test('the version mask hides the toolscript version and nothing else', () => {
    const result = {
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'toolscript-mcp', version: '1.0.5' },
      instructions: 'a 1.0.5 b',
    }
    const masked = maskVersion(result)
    assert.deepEqual(masked, { ...result, serverInfo: { name: 'toolscript-mcp', version: '<version>' } })
    assert.equal(masked.instructions, 'a 1.0.5 b')
    const hash = (version: string, name = 'toolscript-mcp') =>
      replyHashes({ result: { ...result, serverInfo: { name, version } } }, undefined, undefined).initialize
    assert.equal(hash('1.0.5'), hash('1.1.0'))
    assert.notEqual(hash('1.0.5'), hash('1.0.5', 'other'))
    assert.equal(
      replyHashes({ result: { ...result, instructions: 'a 1.1.0 b' } }, undefined, undefined).initialize !==
        replyHashes({ result }, undefined, undefined).initialize,
      true,
    )
  })

  test('the four hashes of a session are null for a reply that is not a real one', () => {
    const init = { result: { serverInfo: { name: 'x', version: '1' }, instructions: 'i' } }
    const list = { result: { tools: [{ name: 't' }] } }
    const search = { result: { content: [{ type: 'text', text: 'found' }] } }
    const real = replyHashes(init, list, search)
    assert.deepEqual(Object.keys(real), ['initialize', 'tools/list', 'instructions', 'search_tools'])
    assert.ok(Object.values(real).every(v => typeof v === 'string' && v.length === 64))
    assert.equal(real.instructions, sha256('i'))
    assert.equal(replyHashes({ error: { code: -1 } }, list, search).initialize, null)
    assert.equal(replyHashes({ error: { code: -1 } }, list, search).instructions, null)
    assert.equal(replyHashes(init, { result: { tools: [] } }, search)['tools/list'], null)
    assert.equal(
      replyHashes(init, list, { result: { isError: true, content: [{ type: 'text', text: 'e' }] } }).search_tools,
      null,
    )
    assert.equal(replyHashes(init, list, { error: { code: -1 } }).search_tools, null)
  })
})
