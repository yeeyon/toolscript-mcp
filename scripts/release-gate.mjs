// The release gate (issue #355): release.yml publishes only when the trusted stress.yml on main has green results for the exact
// commit that is released, and the baseline compared it with the previous stable release. Node built-ins only.
//
//   node scripts/release-gate.mjs [--snapshot FILE]       collect from the GitHub API (GET only, through gh api) and decide
//   node scripts/release-gate.mjs decide --input FILE     decide a saved snapshot: the replay, and the shape of tests/fixtures/release-gate/
//
// Exit 0 pass, 1 refusal (also an API or download error: the gate fails closed), 2 usage. --candidate and --version name another
// commit than HEAD, for a read-only look from a laptop; the workflow passes neither.
//
// snapshot = { repo, candidate, version, tags: [{ name, sha }], notes: [text], runs: [{ id, url, path, event, branch, sha, repo,
//   headRepo, status, conclusion, createdAt, jobs: [{ name, conclusion, attempt, url, steps, startedAt, machine, stepCount }],
//   plan }] }
// decide() reads only these fields and checks each of them itself: it never trusts the query that built the snapshot. The jobs that a
// profile needs are the ones that planOf makes for a schedule, so a change of the matrix needs no edit here. A full run of a profile
// holds every expected job name. The newest full run decides, and while it runs again or is already red, nothing passes. An attempt that GitHub gave no machine (cancelled, no runner,
// no step) never ran and does not count. Every other attempt of each expected job must have succeeded, and there must be one.
// A second attempt of a run lists a copy, with the same start time, of each job that did not run again.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { planOf, stableTags } from './stress.mjs'

export const STRESS_PATH = '.github/workflows/stress.yml'
/** The step of a baseline job whose success is the upgrade result. A test finds this name once in stress.yml. */
export const UPGRADE_STEP = 'Upgrade test, base and head on one HOME'
export const PLAN_ARTIFACT = 'stress-plan'
export const LIMITS = { runsRead: 100, runsJudged: 20, jobPages: 3, jobsPerPage: 100, planBytes: 65536 }

const VERSION = /^\d+\.\d+\.\d+$/
const SHA = /^[0-9a-f]{40}$/
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const EVENTS = ['schedule', 'workflow_dispatch']

/** Text that came from the API, made safe for a workflow command line and a table. */
const safe = value =>
  String(value)
    .replace(/[^A-Za-z0-9 ._:/#@=-]/g, '?')
    .slice(0, 160)
const short = sha => sha.slice(0, 7)

/** The jobs that each profile needs and the default base, from the plan of a schedule. Throws when there is no base. */
export const expectedJobs = (tags, head) => {
  const plan = planOf({ event: 'schedule', tags, head })
  return {
    base: plan.base,
    flakes: plan.stress.map(job => job.name),
    baseline: plan.baseline.map(job => job.name),
  }
}

/** The snapshot as untrusted data: a bad shape throws, a good one is copied field by field. */
export const readSnapshot = raw => {
  const need = (ok, what) => {
    if (!ok) throw new Error('the snapshot has a bad ' + what)
  }
  const isText = value => typeof value === 'string'
  const isResult = value => value === null || isText(value)
  need(raw !== null && typeof raw === 'object', 'shape')
  need(isText(raw.repo) && REPO.test(raw.repo), 'repo')
  need(isText(raw.candidate) && SHA.test(raw.candidate), 'candidate')
  need(isText(raw.version), 'version')
  need(Array.isArray(raw.tags), 'tags')
  need(Array.isArray(raw.runs), 'runs')
  const notes = raw.notes ?? []
  need(Array.isArray(notes) && notes.every(isText), 'notes')
  const prefix = 'https://github.com/' + raw.repo + '/actions/runs/'
  const restOf = url => (url.startsWith(prefix) ? url.slice(prefix.length) : '')
  const tags = raw.tags.map(tag => {
    need(tag !== null && typeof tag === 'object' && isText(tag.name) && isText(tag.sha) && SHA.test(tag.sha), 'tag')
    return { name: tag.name, sha: tag.sha }
  })
  const runs = raw.runs.map(run => {
    need(run !== null && typeof run === 'object' && Number.isSafeInteger(run.id), 'run id')
    for (const key of ['url', 'path', 'event', 'branch', 'sha', 'repo', 'headRepo', 'status'])
      need(isText(run[key]), 'run ' + key)
    need(/^\d+$/.test(restOf(run.url)), 'run url')
    need(isResult(run.conclusion), 'run conclusion')
    need(isText(run.createdAt) && !Number.isNaN(Date.parse(run.createdAt)), 'run createdAt')
    need(Array.isArray(run.jobs), 'run jobs')
    const jobs = run.jobs.map(job => {
      need(job !== null && typeof job === 'object' && isText(job.name) && isText(job.url), 'job')
      need(/^\d+\/job\/\d+$/.test(restOf(job.url)), 'job url')
      need(isResult(job.conclusion) && Number.isInteger(job.attempt) && job.attempt >= 1, 'job result')
      need(Array.isArray(job.steps), 'job steps')
      const steps = job.steps.map(step => {
        need(step !== null && typeof step === 'object' && isText(step.name) && isResult(step.conclusion), 'step')
        return { name: step.name, conclusion: step.conclusion }
      })
      // A field that is absent or of another type reads as "the job ran", which can only refuse.
      return {
        name: job.name,
        conclusion: job.conclusion,
        attempt: job.attempt,
        url: job.url,
        steps,
        startedAt: isText(job.startedAt) ? job.startedAt : '',
        machine: job.machine !== false,
        stepCount: Number.isSafeInteger(job.stepCount) ? job.stepCount : null,
      }
    })
    return {
      id: run.id,
      url: run.url,
      path: run.path,
      event: run.event,
      branch: run.branch,
      sha: run.sha,
      repo: run.repo,
      headRepo: run.headRepo,
      status: run.status,
      conclusion: run.conclusion,
      createdAt: run.createdAt,
      jobs,
      plan: run.plan ?? null,
    }
  })
  return { repo: raw.repo, candidate: raw.candidate, version: raw.version, tags, notes, runs }
}

const newestFirst = (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id
const trusted = (run, repo) =>
  run.repo === repo &&
  run.headRepo === repo &&
  run.path === STRESS_PATH &&
  run.branch === 'main' &&
  EVENTS.includes(run.event)

const refusal = (code, reason, extra = {}) => ({ ok: false, run: null, code, reason, ...extra })

/** GitHub gave the job no machine: it was cancelled with no runner and no step. */
const neverRan = job => job.conclusion === 'cancelled' && !job.machine && job.stepCount === 0 && job.steps.length === 0

/** The copy that a later attempt lists of a job that did not run again. */
const carried = (job, jobs) =>
  job.startedAt !== '' &&
  jobs.some(other => other.name === job.name && other.attempt < job.attempt && other.startedAt === job.startedAt)

/** The first thing that keeps the jobs of a run from counting, over every attempt, or null. */
const jobProblem = (run, names) => {
  const all = run.jobs.filter(job => names.includes(job.name))
  const jobs = all.filter(job => !neverRan(job))
  const label = job => safe(job.name) + ' on attempt ' + job.attempt + ': ' + safe(job.url)
  const failed = jobs.find(job => !['success', 'skipped', 'cancelled'].includes(job.conclusion ?? ''))
  if (failed) return { code: 'failed', reason: label(failed) + ' ended ' + safe(failed.conclusion ?? 'with no result') }
  const cancelled = jobs.find(job => job.conclusion === 'cancelled')
  if (cancelled) return { code: 'cancelled', reason: label(cancelled) + ' was cancelled' }
  const skipped = jobs.find(job => job.conclusion === 'skipped')
  if (skipped) return { code: 'skipped', reason: label(skipped) + ' was skipped' }
  const idle = all.find(job => !jobs.some(other => other.name === job.name))
  if (idle)
    return {
      code: 'cancelled',
      reason: label(idle) + ' got no machine and no attempt of it ran: re-run the failed jobs of that run',
      fix: 'gh run rerun ' + run.id + ' --failed',
    }
  // Every job of the run: an attempt that stopped at the plan holds no expected job.
  const newest = Math.max(...run.jobs.map(job => job.attempt))
  const gone = names.find(name => !all.some(job => job.name === name && job.attempt === newest))
  if (gone) return { code: 'partial', reason: safe(gone) + ' is missing from attempt ' + newest + ' of the run' }
  return null
}

/** What a baseline run must also prove: the plan that recorded the base, the base itself and the upgrade result. */
const baselineProblem = (run, names, ctx) => {
  const { plan } = run
  const bad = reason => ({ code: 'no-base-proof', reason })
  if (plan === null || typeof plan !== 'object' || plan.v !== 1)
    return bad(
      'the run has no readable plan.json (artifact ' +
        PLAN_ARTIFACT +
        ', v 1): the base of this baseline is not recorded',
    )
  if (plan.head !== ctx.candidate) return bad('plan.json names another head than the candidate')
  const sha = plan.baseline?.sha
  if (typeof sha !== 'string' || !SHA.test(sha)) return bad('plan.json holds no base commit')
  const ran = run.jobs.filter(job => !neverRan(job))
  const plans = ran.filter(job => job.name === 'plan' && !carried(job, run.jobs))
  const planned = Math.max(0, ...plans.map(job => job.attempt))
  if (ran.some(job => names.includes(job.name) && job.attempt < planned))
    return bad('a re-run of the plan replaced the plan.json that an earlier attempt of this run used')
  if (sha === ctx.candidate)
    return {
      code: 'self-comparison',
      reason: 'the baseline compared the candidate with itself (base ' + short(sha) + ')',
    }
  if (sha !== ctx.base.sha)
    return {
      code: 'wrong-base',
      reason:
        'the baseline compared with ' +
        short(sha) +
        (typeof plan.baseline.ref === 'string' ? ' (' + safe(plan.baseline.ref) + ')' : '') +
        ', the previous release is ' +
        ctx.base.ref +
        ' at ' +
        short(ctx.base.sha),
      base: ctx.base.ref,
    }
  const missing = ran.find(
    job =>
      names.includes(job.name) && !job.steps.some(step => step.name === UPGRADE_STEP && step.conclusion === 'success'),
  )
  if (missing)
    return {
      code: 'no-upgrade-result',
      reason: safe(missing.name) + ' on attempt ' + missing.attempt + ' has no successful step "' + UPGRADE_STEP + '"',
    }
  return null
}

const fixFor = (profile, problem) =>
  'gh workflow run stress.yml --ref main -f profile=' + profile + (problem?.base ? ' -f base=' + problem.base : '')

/** A run that runs again, or already holds a job of the profile that ended and is not green. */
const goingRed = (run, names) =>
  run.jobs.some(job => job.attempt >= 2) ||
  run.jobs.some(job => (names.includes(job.name) || job.name === 'plan') && (job.conclusion ?? 'success') !== 'success')

const judgeProfile = (profile, names, s, ctx, warnings) => {
  const atCandidate = s.runs.filter(run => run.sha === s.candidate)
  const counting = atCandidate.filter(run => trusted(run, s.repo) && run.status === 'completed').sort(newestFirst)
  if (counting.length > LIMITS.runsJudged)
    warnings.add('only the newest ' + LIMITS.runsJudged + ' of ' + counting.length + ' runs of this commit were judged')
  const judged = counting.slice(0, LIMITS.runsJudged)
  for (const run of atCandidate)
    if (trusted(run, s.repo) && run.status !== 'completed')
      warnings.add('run ' + safe(run.url) + ' of this commit is still ' + safe(run.status) + ' and does not count yet')
  const holdsAll = run => names.every(name => run.jobs.some(job => job.name === name))
  // An older green run never decides while a newer full run is being repaired or is already red. A run that is still going
  // with no red job decides nothing, so the search goes on behind it.
  const latest = atCandidate
    .filter(run => trusted(run, s.repo) && holdsAll(run))
    .sort(newestFirst)
    .find(run => run.status === 'completed' || goingRed(run, names))
  if (latest && latest.status !== 'completed')
    return {
      ...refusal(
        'running',
        'run ' +
          safe(latest.url) +
          ' is ' +
          safe(latest.status) +
          ': a re-run or a red run is still going, wait for its end',
        { fix: 'gh run watch ' + latest.id },
      ),
      run: { id: latest.id, url: latest.url },
    }
  const full = judged.filter(holdsAll)
  const fix = fixFor(profile)
  if (full.length === 0) {
    const holds = run => run.jobs.some(job => names.includes(job.name))
    if (judged.some(holds))
      return refusal(
        'partial',
        'no run holds all ' + names.length + ' ' + profile + ' jobs: a diagnostic run with fewer jobs never counts',
        { fix },
      )
    if (atCandidate.some(run => !trusted(run, s.repo) && holds(run)))
      return refusal(
        'untrusted',
        'the runs of this commit are not the stress.yml of main (a scheduled or dispatched run in ' + s.repo + ')',
        { fix },
      )
    if (s.runs.some(run => trusted(run, s.repo) && run.sha !== s.candidate))
      return refusal('stale', 'the stress runs on main are for another commit than ' + short(s.candidate), { fix })
    return refusal(
      'missing',
      'no completed stress.yml run on main holds the ' + profile + ' jobs of ' + short(s.candidate),
      { fix },
    )
  }
  const [chosen, ...older] = full
  const link = { id: chosen.id, url: chosen.url }
  const stop = problem => ({
    ...refusal(problem.code, problem.reason, { fix: problem.fix ?? fixFor(profile, problem) }),
    run: link,
  })
  const problem = jobProblem(chosen, names)
  if (problem) return stop(problem)
  if (profile === 'baseline') {
    const proof = baselineProblem(chosen, names, ctx)
    if (proof) return stop(proof)
  }
  for (const run of older) {
    const red = jobProblem(run, names)
    if (red)
      warnings.add(
        profile +
          ': the older run ' +
          safe(run.url) +
          ' was red (' +
          red.code +
          '), the newer run ' +
          safe(chosen.url) +
          ' is green',
      )
  }
  return { ok: true, run: link, code: null, reason: names.length + ' jobs green' }
}

const versionProblem = (version, base) => {
  if (!VERSION.test(version)) return 'package.json version ' + safe(version) + ' is not x.y.z: raise the version'
  const a = version.split('.').map(Number)
  const b = base.ref.slice(1).split('.').map(Number)
  const above = a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  return above > 0
    ? null
    : 'package.json version ' + version + ' is not above the previous release ' + base.ref + ': raise the version'
}

/** The decision when nothing could be judged: an API or download error, or a snapshot that does not read. */
export const unreadable = reason => {
  const failed = refusal('unreadable', reason)
  return {
    ok: false,
    candidate: null,
    version: null,
    base: null,
    flakes: failed,
    baseline: failed,
    problems: [{ code: 'unreadable', reason }],
    warnings: [],
  }
}

/** The decision for a snapshot. Pure: no I/O. */
export const decide = snapshot => {
  const problems = []
  const warnings = new Set()
  let s
  try {
    s = readSnapshot(snapshot)
  } catch (err) {
    return unreadable(err instanceof Error ? err.message : String(err))
  }
  for (const note of s.notes) warnings.add(safe(note))
  let expected
  try {
    expected = expectedJobs(s.tags, s.candidate)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const failed = refusal('no-base', 'not judged: no base to compare with')
    return {
      ok: false,
      candidate: s.candidate,
      version: s.version,
      base: null,
      flakes: failed,
      baseline: failed,
      problems: [{ code: 'no-base', reason }],
      warnings: [...warnings],
    }
  }
  const base = { ref: expected.base.ref, sha: expected.base.sha }
  const why = versionProblem(s.version, base)
  if (why) problems.push({ code: 'version', reason: why })
  const ctx = { candidate: s.candidate, base }
  const flakes = judgeProfile('flakes', expected.flakes, s, ctx, warnings)
  const baseline = judgeProfile('baseline', expected.baseline, s, ctx, warnings)
  return {
    ok: problems.length === 0 && flakes.ok && baseline.ok,
    candidate: s.candidate,
    version: s.version,
    base: { tag: base.ref, sha: base.sha },
    flakes,
    baseline,
    problems,
    warnings: [...warnings],
  }
}

const judgedBy = (d, name) => !d.problems.some(p => p.code === d[name].code)
const cell = text => String(text).replace(/\|/g, '?').replace(/\s+/g, ' ')

/** The printed decision: always the candidate, the base and one line for each profile. */
export const renderLines = d => {
  const profile = (name, p) =>
    name +
    ': ' +
    (p.ok
      ? 'pass ' + (p.run?.url ?? '')
      : !judgedBy(d, name)
        ? 'not judged'
        : 'REFUSED ' + p.code + (p.run ? ' ' + p.run.url : '') + ' - ' + p.reason)
  return [
    'candidate: ' + (d.candidate ?? 'unknown') + (d.version ? ' (version ' + safe(d.version) + ')' : ''),
    'base: ' + (d.base ? d.base.tag + ' ' + d.base.sha : 'none'),
    profile('flakes', d.flakes),
    profile('baseline', d.baseline),
    ...d.problems.map(p => 'problem: ' + p.code + ' - ' + p.reason),
    ...d.warnings.map(w => 'warning: ' + w),
    d.ok ? 'release gate: PASS' : 'release gate: REFUSED',
  ]
}

/** The workflow command lines of a refusal: each reason once, and the dispatch that would fix it. */
export const renderErrors = d => [
  ...d.problems.map(p => '::error::release gate ' + p.code + ': ' + p.reason),
  ...['flakes', 'baseline'].flatMap(name =>
    d[name].ok || !judgedBy(d, name)
      ? []
      : [
          '::error::release gate ' + name + ' ' + d[name].code + ': ' + d[name].reason,
          ...(d[name].fix ? ['::error::to fix ' + name + ', run on main: ' + d[name].fix] : []),
        ],
  ),
]

/** The step summary: the same facts as the printed lines, with each reason and the dispatch that fixes it. */
export const renderMarkdown = d => {
  const rows = ['flakes', 'baseline'].flatMap(name => {
    const p = d[name]
    if (p.ok) return ['| ' + name + ' | pass ' + cell(p.run?.url ?? '') + ' |']
    if (!judgedBy(d, name)) return ['| ' + name + ' | not judged |']
    return [
      '| ' + name + ' | ' + cell(p.code + ' - ' + p.reason) + (p.run ? ' ' + cell(p.run.url) : '') + ' |',
      ...(p.fix ? ['| fix ' + name + ' | ' + cell(p.fix) + ' |'] : []),
    ]
  })
  return [
    '### Release gate: ' + (d.ok ? 'pass' : 'refused'),
    '',
    '| | |',
    '| --- | --- |',
    '| candidate | ' +
      cell(d.candidate ?? 'unknown') +
      (d.version ? ' (version ' + cell(safe(d.version)) + ')' : '') +
      ' |',
    '| base | ' + (d.base ? cell(d.base.tag + ' ' + d.base.sha) : 'none') + ' |',
    ...rows,
    ...d.problems.map(p => '| problem ' + cell(p.code) + ' | ' + cell(p.reason) + ' |'),
    ...d.warnings.map(w => '| warning | ' + cell(w) + ' |'),
  ].join('\n')
}

// ---------------------------------------------------------------------------------------------------------------
// The collector: the snapshot from two injected functions. get(path) gives the parsed JSON of a GET and throws on any error,
// download(runId) gives the text of plan.json of the run, or null when the run has no such artifact.

const textOf = value => (typeof value === 'string' ? value : '')
const resultOf = value => (typeof value === 'string' ? value : null)

/** Only the fields of the snapshot, copied from an answer of the API: an actor, a login or a token URL never gets through. */
export const jobOf = job => ({
  name: textOf(job?.name),
  conclusion: resultOf(job?.conclusion),
  attempt: job?.run_attempt,
  url: textOf(job?.html_url),
  steps: (Array.isArray(job?.steps) ? job.steps : [])
    .filter(step => step?.name === UPGRADE_STEP)
    .map(step => ({ name: step.name, conclusion: resultOf(step.conclusion) })),
  startedAt: textOf(job?.started_at),
  machine: !(job?.runner_id === 0 && job?.runner_name === ''),
  stepCount: Array.isArray(job?.steps) ? job.steps.length : null,
})

export const runOf = (run, jobs = [], plan = null) => ({
  id: run?.id,
  url: textOf(run?.html_url),
  path: textOf(run?.path),
  event: textOf(run?.event),
  branch: textOf(run?.head_branch),
  sha: textOf(run?.head_sha),
  repo: textOf(run?.repository?.full_name),
  headRepo: textOf(run?.head_repository?.full_name),
  status: textOf(run?.status),
  conclusion: resultOf(run?.conclusion),
  createdAt: textOf(run?.created_at),
  jobs,
  plan,
})

const planText = text => {
  if (text === null || Buffer.byteLength(text) > LIMITS.planBytes) return null
  try {
    const value = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

export const collect = async (get, download, { repo, candidate, version, tags }) => {
  const workflow = 'repos/' + repo + '/actions/workflows/stress.yml/runs'
  const atCandidate = await get(workflow + '?head_sha=' + candidate + '&per_page=' + LIMITS.runsRead)
  const recent = await get(workflow + '?branch=main&per_page=10')
  const notes = []
  if (atCandidate?.total_count > LIMITS.runsRead)
    notes.push(
      'only the newest ' + LIMITS.runsRead + ' of ' + atCandidate.total_count + ' runs of this commit were read',
    )
  const seen = new Map()
  for (const run of [...(atCandidate?.workflow_runs ?? []), ...(recent?.workflow_runs ?? [])]) seen.set(run?.id, run)
  const rows = [...seen.values()].map(run => ({ run, row: runOf(run) }))
  // The runs that can count come first: stress/** pushes at this commit never use up the reads of a run that can.
  const rank = ({ row }) => (row.sha === candidate && trusted(row, repo) ? 0 : 1)
  rows.sort((a, b) => rank(a) - rank(b) || newestFirst(a.row, b.row))
  let reads = 0
  const runs = []
  for (const { run, row } of rows) {
    if (row.sha !== candidate || reads >= LIMITS.runsJudged) {
      runs.push(row)
      continue
    }
    reads++
    const jobs = []
    for (let page = 1; ; page++) {
      if (page > LIMITS.jobPages)
        throw new Error('run ' + run.id + ' has more than ' + LIMITS.jobPages * LIMITS.jobsPerPage + ' jobs')
      const answer = await get(
        'repos/' +
          repo +
          '/actions/runs/' +
          run.id +
          '/jobs?filter=all&per_page=' +
          LIMITS.jobsPerPage +
          '&page=' +
          page,
      )
      jobs.push(...(answer?.jobs ?? []).map(jobOf))
      if (page * LIMITS.jobsPerPage >= (answer?.total_count ?? 0)) break
    }
    const wantsPlan =
      run.status === 'completed' && run.head_branch === 'main' && jobs.some(job => job.name.startsWith('baseline '))
    runs.push(runOf(run, jobs, wantsPlan ? planText(await download(run.id)) : null))
  }
  return { repo, candidate, version, tags, notes, runs }
}

// ---------------------------------------------------------------------------------------------------------------
// The command line

const MB = 1048576

const gh = args => {
  for (let attempt = 0; ; attempt++) {
    const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * MB, timeout: 60000 })
    if (r.status === 0) return r.stdout
    const first = (r.stderr || String(r.error ?? '')).split('\n')[0]
    if (attempt === 0 && /HTTP 5\d\d/.test(first)) continue
    throw new Error('gh ' + args.slice(0, 3).join(' ') + ' failed: ' + safe(first))
  }
}

const git = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  return r.status === 0 ? r.stdout.trim() : null
}

const tagsOf = cwd => stableTags(args => git(args, cwd))

/** owner/name of a github.com remote URL (https or ssh), or null. */
export const repoOf = url => {
  const m = /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url ?? '')
  return m ? m[1] + '/' + m[2] : null
}

const ghGet = route => JSON.parse(gh(['api', '--method', 'GET', route]))

/** The name of a repository as GitHub spells it (a remote URL can differ in case), or null. get(route) gives parsed JSON. */
export const canonicalRepo = async (get, name) => {
  const full = (await get('repos/' + name))?.full_name
  return typeof full === 'string' && REPO.test(full) ? full : null
}

const wire = repo => {
  const get = ghGet
  const download = id => {
    const listed = get('repos/' + repo + '/actions/runs/' + id + '/artifacts?name=' + PLAN_ARTIFACT)
    if (!(listed?.artifacts ?? []).some(a => a?.name === PLAN_ARTIFACT && a?.expired === false)) return null
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-'))
    try {
      gh(['run', 'download', String(id), '--repo', repo, '--name', PLAN_ARTIFACT, '--dir', dir])
      let fd
      try {
        fd = fs.openSync(path.join(dir, 'plan.json'), 'r')
      } catch (err) {
        if (err?.code === 'ENOENT') return null
        throw err
      }
      try {
        if (fs.fstatSync(fd).size > LIMITS.planBytes) return null
        return fs.readFileSync(fd, 'utf8')
      } finally {
        fs.closeSync(fd)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  return { get, download }
}

const emit = decision => {
  console.log(renderLines(decision).join('\n'))
  if (!decision.ok) console.log(renderErrors(decision).join('\n'))
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderMarkdown(decision) + '\n')
  process.exit(decision.ok ? 0 : 1)
}

const main = async () => {
  const [first, ...rest] = process.argv.slice(2)
  const replay = first === 'decide'
  const { values } = parseArgs({
    args: replay ? rest : process.argv.slice(2),
    options: {
      input: { type: 'string' },
      snapshot: { type: 'string' },
      candidate: { type: 'string' },
      version: { type: 'string' },
    },
  })
  if (replay) {
    if (!values.input) throw new Error('decide needs --input')
    let raw
    try {
      raw = JSON.parse(fs.readFileSync(values.input, 'utf8'))
    } catch (err) {
      emit(unreadable('the snapshot file does not read: ' + safe(err instanceof Error ? err.message : err)))
    }
    emit(decide(raw))
  }
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
  let repo = process.env.GITHUB_REPOSITORY
  if (!repo) {
    const guess = repoOf(git(['remote', 'get-url', 'origin'], root))
    try {
      repo = guess && (await canonicalRepo(ghGet, guess))
    } catch (err) {
      emit(
        unreadable('could not read the repository name from GitHub: ' + safe(err instanceof Error ? err.message : err)),
      )
    }
  }
  const head = git(['rev-parse', 'HEAD'], root)
  const wanted = values.candidate ?? head
  if (typeof wanted === 'string' && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(wanted))
    throw new Error('--candidate is a commit or a ref of this checkout')
  const candidate = wanted && git(['rev-parse', '--verify', '--quiet', wanted + '^{commit}'], root)
  if (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== head)
    throw new Error('the checkout is ' + head + ', this run is ' + process.env.GITHUB_SHA)
  if (!repo || !REPO.test(repo) || !candidate || !SHA.test(candidate))
    throw new Error(
      'a GitHub repository (GITHUB_REPOSITORY, or an origin remote on github.com) and a commit of this checkout are needed',
    )
  const version = values.version ?? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
  let snapshot
  try {
    const { get, download } = wire(repo)
    snapshot = await collect(get, download, { repo, candidate, version, tags: tagsOf(root) })
  } catch (err) {
    emit(unreadable('could not read the GitHub API: ' + safe(err instanceof Error ? err.message : err)))
  }
  if (values.snapshot) {
    fs.mkdirSync(path.dirname(path.resolve(values.snapshot)), { recursive: true })
    fs.writeFileSync(values.snapshot, JSON.stringify(snapshot, null, 2) + '\n')
  }
  emit(decide(snapshot))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(2)
  })
}
