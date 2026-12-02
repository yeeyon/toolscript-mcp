// The verdict of the bench of playbook skills (bench/verdict.mjs, bar rule 26) on synthetic rows: no pty, no Claude Code, no spend.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { EXPORT, FIT, INLINE, MULTI, NO_SKILL, median, verdict } from '../bench/verdict.mjs'

const UNFIT = ['messages', 'issues', 'logs', 'ticket', 'deploys', 'cross']

const row = (arm: string, task: string, over: Record<string, unknown> = {}) => ({
  arm,
  task,
  rep: 1,
  correct: true,
  cold: false,
  costUsd: 0.004,
  freshInput: 100,
  cacheRead: 9000,
  cacheWrite: 900,
  output: 500,
  apiCalls: 4,
  seconds: 6,
  skillLoaded: false,
  ...over,
})

type Tweak = {
  /** Cost of a fit run of the export arm, by task (default: 0.7 of the no-skill cost on a multi-call job, 1.0 elsewhere). */
  exportCost?: (task: string) => number
  inlineCost?: (task: string) => number
  noSkillCost?: (task: string) => number
  exportWrong?: number
  unfitInput?: number
  unfitLoaded?: number
  fitUnloaded?: number
  skip?: (arm: string, task: string, rep: number) => boolean
}

/** The rows of a whole bench: 5 reps of each fit task, 3 of each unfit task, for the three arms. */
const bench = (t: Tweak = {}) => {
  const rows: ReturnType<typeof row>[] = []
  let wrong = t.exportWrong ?? 0
  let loaded = t.unfitLoaded ?? 0
  let unloaded = t.fitUnloaded ?? 0
  for (const task of FIT)
    for (let rep = 1; rep <= 5; rep++)
      for (const arm of [NO_SKILL, INLINE, EXPORT]) {
        if (t.skip?.(arm, task, rep)) continue
        const base = MULTI.includes(task) ? 0.008 : 0.004
        const costUsd =
          arm === NO_SKILL
            ? (t.noSkillCost?.(task) ?? base)
            : arm === INLINE
              ? (t.inlineCost?.(task) ?? base * 0.5)
              : (t.exportCost?.(task) ?? base * 0.5)
        const over: Record<string, unknown> = { rep, costUsd, correct: arm !== NO_SKILL }
        if (arm === EXPORT) {
          if (wrong > 0) {
            over.correct = false
            wrong--
          }
          if (unloaded > 0) {
            unloaded--
          } else over.skillLoaded = true
        }
        rows.push(row(arm, task, over))
      }
  for (const task of UNFIT)
    for (let rep = 1; rep <= 3; rep++)
      for (const arm of [NO_SKILL, INLINE, EXPORT]) {
        const over: Record<string, unknown> = { rep }
        if (arm === EXPORT) {
          over.cacheRead = 9000 * (t.unfitInput ?? 1)
          if (loaded > 0) {
            over.skillLoaded = true
            loaded--
          }
        }
        rows.push(row(arm, task, over))
      }
  return rows
}

describe('verdict', () => {
  test('a win: every condition of rule 26 holds', () => {
    const v = verdict(bench())
    assert.equal(v.result, 'win', v.reasons.join('; '))
    assert.ok(v.lines[0]!.startsWith('verdict: WIN'))
  })

  test('the limits are inclusive: 0.85 against no skill, 1.10 against inline and +2 % of unfit input still win', () => {
    const v = verdict(
      bench({
        exportCost: task => (MULTI.includes(task) ? 0.0068 : 0.0022),
        inlineCost: task => (MULTI.includes(task) ? 0.0068 / 1.1 : 0.002),
        unfitInput: 920 / 900, // total input 100 + 9000 * (920 / 900) + 900 = 10200 of 10000: exactly +2 %
      }),
    )
    assert.equal(v.result, 'win', v.reasons.join('; '))
  })

  test('0.86 against no skill on a multi-call job is not a win and not a loss: a non-result', () => {
    const cost = (task: string) => (task === 'triage' ? 0.00688 : MULTI.includes(task) ? 0.004 : 0.002)
    const v = verdict(bench({ exportCost: cost, inlineCost: cost }))
    assert.equal(v.result, 'non-result')
    assert.ok(
      v.reasons.some(r => r.startsWith('triage: cost against toolscript is 0.860')),
      v.reasons.join('; '),
    )
  })

  test('ranges that overlap are not a win, even at a ratio under 0.85', () => {
    const rows = bench()
    // One run of the no-skill arm on deploytriage is as cheap as the dearest run of the export arm.
    const cheap = rows.find(r => r.arm === NO_SKILL && r.task === 'deploytriage')!
    cheap.costUsd = 0.0039
    const v = verdict(rows)
    assert.equal(v.result, 'non-result')
    assert.ok(
      v.reasons.some(r => r.includes('overlap')),
      v.reasons.join('; '),
    )
  })

  test('a multi-call ratio against inline above 1.25 is a loss', () => {
    const v = verdict(
      bench({
        inlineCost: task => (MULTI.includes(task) ? 0.0024 : 0.002),
        exportCost: task => (MULTI.includes(task) ? 0.0031 : 0.002),
      }),
    )
    assert.equal(v.result, 'loss')
    assert.ok(
      v.reasons.some(r => r.includes('above 1.25')),
      v.reasons.join('; '),
    )
  })

  test('a fit task above 1.10 against inline, on a single-call job, is only a non-result', () => {
    const v = verdict(
      bench({
        exportCost: task => (task === 'sev1' ? 0.0023 : MULTI.includes(task) ? 0.004 : 0.002),
        inlineCost: task => (MULTI.includes(task) ? 0.004 : 0.002),
      }),
    )
    assert.equal(v.result, 'non-result')
    assert.ok(
      v.reasons.some(r => r.startsWith('sev1: cost against toolscript-playbook')),
      v.reasons.join('; '),
    )
  })

  test('the export arm less correct than inline is a loss, and as correct as inline is not', () => {
    // Inline is all correct, so one miss of the export arm is below it: a loss, though it passes "24 of 25".
    assert.equal(verdict(bench({ exportWrong: 1 })).result, 'loss')
    const rows = bench({ exportWrong: 1 })
    for (const r of rows.filter(x => x.arm === INLINE && x.task === FIT[0])) r.correct = false
    const v = verdict(rows)
    assert.notEqual(v.result, 'loss', v.reasons.join('; '))
  })

  test('unfit total input above +5 % is a loss, between +2 and +5 % a non-result', () => {
    assert.equal(verdict(bench({ unfitInput: 1.06 })).result, 'loss')
    assert.equal(verdict(bench({ unfitInput: 1.03 })).result, 'non-result')
  })

  test('a skill loaded in 4 of 18 unfit runs is a loss, in 2 or 3 a non-result, in 1 still a win', () => {
    assert.equal(verdict(bench({ unfitLoaded: 4 })).result, 'loss')
    assert.equal(verdict(bench({ unfitLoaded: 3 })).result, 'non-result')
    assert.equal(verdict(bench({ unfitLoaded: 2 })).result, 'non-result')
    assert.equal(verdict(bench({ unfitLoaded: 1 })).result, 'win')
  })

  test('a cell under 3 warm runs, or a skill not loaded in more than 2 fit runs, is a non-result', () => {
    const cold = bench()
    for (const r of cold.filter(x => x.arm === EXPORT && x.task === 'oldlogs').slice(0, 3)) r.cold = true
    const a = verdict(cold)
    assert.equal(a.result, 'non-result')
    assert.ok(a.reasons[0]!.includes('oldlogs of toolscript-export has 2 warm runs'), a.reasons.join('; '))
    const b = verdict(bench({ fitUnloaded: 3 }))
    assert.equal(b.result, 'non-result')
    assert.ok(b.reasons[0]!.includes('skillLoaded is false in 3 of 25'), b.reasons.join('; '))
    assert.equal(verdict(bench({ fitUnloaded: 2 })).result, 'win', 'two unloaded runs are allowed')
  })

  test('a partial run with unfit rows of messages only is a non-result that names the missing tasks, never a win', () => {
    const v = verdict(bench().filter(r => !UNFIT.includes(r.task) || r.task === 'messages'))
    assert.equal(v.result, 'non-result')
    for (const task of UNFIT.filter(t => t !== 'messages'))
      assert.ok(
        v.reasons.some(r => r.startsWith(`${task} of toolscript-export has 0 warm runs`)),
        v.reasons.join('; '),
      )
    assert.ok(!v.reasons.some(r => r.startsWith('messages ')), v.reasons.join('; '))
    assert.equal(verdict(bench().filter(r => !UNFIT.includes(r.task))).result, 'non-result', 'no unfit rows at all')
  })

  test('failed runs (an error) and cold runs are left out of the medians', () => {
    const rows = bench()
    rows.push(row(EXPORT, 'triage', { rep: 9, costUsd: 9, cold: true }), {
      ...row(EXPORT, 'triage', { rep: 8, costUsd: 9 }),
      error: 'timeout',
    })
    assert.equal(verdict(rows).result, 'win')
  })

  test('the report names the load rate, the loaded runs apart and the output tokens', () => {
    const text = verdict(bench()).lines.join('\n')
    assert.ok(text.includes('skillLoaded in the fit runs of toolscript-export: 25 of 25 loaded'))
    assert.ok(text.includes('loaded warm runs apart: 25/25 correct'))
    assert.ok(text.includes('### Output tokens, median of warm runs, fit tasks'))
    assert.ok(text.includes('triage (multi-call)'))
  })

  test('median', () => {
    assert.equal(median([3, 1, 2]), 2)
    assert.equal(median([4, 1, 2, 3]), 2.5)
    assert.ok(Number.isNaN(median([])))
  })
})
