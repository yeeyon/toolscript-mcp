// The verdict of the bench of playbook skills (bar rule 26, with the columns of rule 25), as a pure function of the saved rows: warm runs,
// the per-task ratio of medians, win, loss or non-result exactly as the bar writes them. No file is read here (bench/interactive.mjs --verdict
// reads the rows and prints the lines).
//
// Arms: `toolscript` (no skill), `toolscript-playbook` (the inline reference) and `toolscript-export` (the judged arm).
// Fit tasks are the keys of PLAYBOOK_OF; the multi-call jobs are triage and deploytriage (3 or more calls of the fake server in one program);
// every other task of bench/data.mjs is unfit (UNFIT). Every planned task needs 3 warm rows in each judged arm, else the verdict is a non-result.

import { PLAYBOOK_OF } from './arms.mjs'
import { TASKS } from './data.mjs'

export const NO_SKILL = 'toolscript'
export const INLINE = 'toolscript-playbook'
export const EXPORT = 'toolscript-export'
export const FIT = Object.keys(PLAYBOOK_OF)
export const MULTI = ['triage', 'deploytriage']
// The planned unfit tasks: the tasks of bench/data.mjs that are not fit. A planned task with too few warm rows is a non-result, never skipped.
export const UNFIT = TASKS.map(t => t.id).filter(id => !FIT.includes(id))

/** The limits of rule 26. */
export const LIMITS = {
  fitCorrectMissAllowed: 1, // correct in at least 24 of 25 fit runs
  multiVsNoSkill: 0.85,
  fitVsInline: 1.1,
  unfitInputWin: 1.02,
  multiVsInlineLoss: 1.25,
  unfitInputLoss: 1.05,
  unfitSkillWinMax: 1, // a skill invoked in at most 1 of 18 unfit runs
  unfitSkillLossMin: 4,
  minWarm: 3,
  fitUnloadedMax: 2, // skillLoaded false in more than 2 fit runs of the export arm: a non-result
}

const sorted = xs => [...xs].sort((a, b) => a - b)
export const median = xs => {
  const s = sorted(xs)
  const m = Math.floor(s.length / 2)
  return s.length === 0 ? NaN : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const totalInput = r => (r.freshInput ?? 0) + (r.cacheRead ?? 0) + (r.cacheWrite ?? 0)
// A limit is inclusive: a ratio at the limit passes, whatever the last bit of a division says.
const EPS = 1e-9
const f3 = x => (Number.isFinite(x) ? x.toFixed(3) : 'n/a')
const f4 = x => (Number.isFinite(x) ? x.toFixed(4) : 'n/a')

/**
 * The verdict of the rows. Returns { result: 'win' | 'loss' | 'non-result', reasons, lines }: `reasons` says what decided it (each
 * loss condition that holds, each win condition that fails, each reason for a non-result) and `lines` is the report.
 */
export const verdict = allRows => {
  const ran = allRows.filter(r => r.error === undefined)
  const warm = ran.filter(r => !r.cold)
  const cell = (rows, arm, task) => rows.filter(r => r.arm === arm && r.task === task)
  const armRows = (rows, arm, tasks) => rows.filter(r => r.arm === arm && tasks.includes(r.task))
  const unfit = UNFIT
  const lines = []
  const nonResult = []
  const loss = []
  const winFails = []

  // Not enough data: a cell under 3 warm runs, or a fit task of the export arm whose skill did not load in more than 2 runs.
  for (const task of FIT)
    for (const arm of [NO_SKILL, INLINE, EXPORT])
      if (cell(warm, arm, task).length < LIMITS.minWarm)
        nonResult.push(`${task} of ${arm} has ${cell(warm, arm, task).length} warm runs, under ${LIMITS.minWarm}`)
  for (const task of unfit)
    for (const arm of [NO_SKILL, EXPORT])
      if (cell(warm, arm, task).length < LIMITS.minWarm)
        nonResult.push(`${task} of ${arm} has ${cell(warm, arm, task).length} warm runs, under ${LIMITS.minWarm}`)
  const fitExport = armRows(ran, EXPORT, FIT)
  const notLoaded = fitExport.filter(r => !r.skillLoaded)
  if (notLoaded.length > LIMITS.fitUnloadedMax)
    nonResult.push(
      `skillLoaded is false in ${notLoaded.length} of ${fitExport.length} fit runs of ${EXPORT} (more than ${LIMITS.fitUnloadedMax})`,
    )

  // Correctness on the fit tasks (warm runs).
  const fitOf = arm => armRows(warm, arm, FIT)
  const correct = rs => rs.filter(r => r.correct).length
  const [e, i] = [fitOf(EXPORT), fitOf(INLINE)]
  const rate = rs => (rs.length === 0 ? NaN : correct(rs) / rs.length)
  lines.push(
    `fit runs correct (warm): ${EXPORT} ${correct(e)}/${e.length}, ${INLINE} ${correct(i)}/${i.length}, ${NO_SKILL} ${correct(fitOf(NO_SKILL))}/${fitOf(NO_SKILL).length}`,
  )
  if (rate(e) < rate(i)) loss.push(`${EXPORT} is less correct than ${INLINE} on the fit tasks`)
  if (e.length - correct(e) > LIMITS.fitCorrectMissAllowed)
    winFails.push(`${EXPORT} is correct in ${correct(e)} of ${e.length} fit runs, fewer than all but one`)
  if (!(rate(e) >= rate(i))) winFails.push(`${EXPORT} is below ${INLINE} in correct fit runs`)

  // Per fit task: the medians of cost, API calls, seconds and output tokens for the three arms, and the two cost ratios.
  lines.push('', '### Fit tasks, warm runs: median cost USD (range) / API calls / seconds / output tokens, correct', '')
  lines.push(`| task | ${NO_SKILL} | ${INLINE} | ${EXPORT} | ${EXPORT}/${NO_SKILL} cost | ${EXPORT}/${INLINE} cost |`)
  lines.push('|---|---|---|---|---:|---:|')
  const cost = rs => rs.map(r => r.costUsd)
  const ratioOf = (rs, base) => median(cost(rs)) / median(cost(base))
  for (const task of FIT) {
    const [a, p, x] = [NO_SKILL, INLINE, EXPORT].map(arm => cell(warm, arm, task))
    const show = rs =>
      rs.length === 0
        ? '-'
        : `${f4(median(cost(rs)))} (${f4(Math.min(...cost(rs)))}-${f4(Math.max(...cost(rs)))}) / ${median(rs.map(r => r.apiCalls))} / ${median(rs.map(r => r.seconds)).toFixed(1)} / ${median(rs.map(r => r.output))}, ${correct(rs)}/${rs.length}`
    lines.push(
      `| ${task}${MULTI.includes(task) ? ' (multi-call)' : ''} | ${show(a)} | ${show(p)} | ${show(x)} | ${f3(ratioOf(x, a))} | ${f3(ratioOf(x, p))} |`,
    )
    if (x.length > 0 && p.length > 0) {
      const r = ratioOf(x, p)
      if (r > LIMITS.fitVsInline + EPS)
        winFails.push(`${task}: cost against ${INLINE} is ${f3(r)}, above ${LIMITS.fitVsInline}`)
      if (MULTI.includes(task) && r > LIMITS.multiVsInlineLoss + EPS)
        loss.push(`${task}: cost against ${INLINE} is ${f3(r)}, above ${LIMITS.multiVsInlineLoss}`)
    }
  }
  // The multi-call jobs against no skill: the ratio, and ranges that do not overlap (the export arm's dearest run below the other's cheapest).
  for (const task of MULTI) {
    const [a, x] = [cell(warm, NO_SKILL, task), cell(warm, EXPORT, task)]
    if (a.length === 0 || x.length === 0) {
      winFails.push(`${task}: no warm runs to compare`)
      continue
    }
    const r = ratioOf(x, a)
    const apart = Math.max(...cost(x)) < Math.min(...cost(a))
    lines.push(
      `${task}: cost ${EXPORT}/${NO_SKILL} ${f3(r)} (limit ${LIMITS.multiVsNoSkill}), ranges ${apart ? 'do not overlap' : 'overlap'}`,
    )
    if (!(r <= LIMITS.multiVsNoSkill + EPS))
      winFails.push(`${task}: cost against ${NO_SKILL} is ${f3(r)}, above ${LIMITS.multiVsNoSkill}`)
    if (!apart) winFails.push(`${task}: the cost ranges of ${EXPORT} and ${NO_SKILL} overlap`)
  }

  // Unfit tasks against no skill: the median over the tasks of the per-task ratio of medians of total input, correctness, skill loads.
  const ratios = unfit.map(task => {
    const [a, x] = [cell(warm, NO_SKILL, task), cell(warm, EXPORT, task)]
    return a.length > 0 && x.length > 0 ? median(x.map(totalInput)) / median(a.map(totalInput)) : NaN
  })
  const input = median(ratios.filter(Number.isFinite))
  const unfitExport = armRows(ran, EXPORT, unfit)
  const wrongUnfit = unfitExport.filter(r => !r.correct).length
  const loaded = unfitExport.filter(r => r.skillLoaded).length
  lines.push(
    '',
    `unfit tasks (${unfit.join(', ')}): total input ${EXPORT}/${NO_SKILL}, median over ${ratios.filter(Number.isFinite).length} tasks of the per-task ratio of medians ${f3(input)} (win at most ${LIMITS.unfitInputWin}, loss above ${LIMITS.unfitInputLoss}); ${EXPORT} correct ${unfitExport.length - wrongUnfit}/${unfitExport.length}; a skill loaded in ${loaded} of ${unfitExport.length} runs (win at most ${LIMITS.unfitSkillWinMax}, loss at ${LIMITS.unfitSkillLossMin} or more)`,
  )
  if (input > LIMITS.unfitInputLoss + EPS)
    loss.push(`unfit total input is ${f3(input)} against ${NO_SKILL}, above ${LIMITS.unfitInputLoss}`)
  if (loaded >= LIMITS.unfitSkillLossMin)
    loss.push(`a skill loaded in ${loaded} of ${unfitExport.length} unfit runs of ${EXPORT}`)
  if (!(input <= LIMITS.unfitInputWin + EPS))
    winFails.push(`unfit total input is ${f3(input)} against ${NO_SKILL}, above ${LIMITS.unfitInputWin}`)
  if (wrongUnfit > 0) winFails.push(`${EXPORT} is wrong in ${wrongUnfit} unfit runs`)
  if (loaded > LIMITS.unfitSkillWinMax) winFails.push(`a skill loaded in ${loaded} unfit runs of ${EXPORT}`)

  // Rule 25: the load rate, and the loaded runs judged apart (a fit run of the export arm with no load measures the arm with no skill).
  const heldFit = fitExport.filter(r => r.skillLoaded && !r.cold)
  lines.push(
    '',
    `### skillLoaded in the fit runs of ${EXPORT}: ${fitExport.length - notLoaded.length} of ${fitExport.length} loaded`,
  )
  lines.push(
    `loaded warm runs apart: ${correct(heldFit)}/${heldFit.length} correct` +
      MULTI.map(task => {
        const [a, x] = [cell(warm, NO_SKILL, task), heldFit.filter(r => r.task === task)]
        return x.length > 0 && a.length > 0
          ? `; ${task} cost ${f3(ratioOf(x, a))} against ${NO_SKILL} (${x.length} runs)`
          : ''
      }).join(''),
  )
  // Output tokens apart: the export arm types one call, not the program.
  lines.push(
    '',
    '### Output tokens, median of warm runs, fit tasks',
    '',
    `| task | ${NO_SKILL} | ${INLINE} | ${EXPORT} |`,
    '|---|---:|---:|---:|',
  )
  for (const task of FIT)
    lines.push(
      `| ${task} | ${[NO_SKILL, INLINE, EXPORT].map(arm => median(cell(warm, arm, task).map(r => r.output))).join(' | ')} |`,
    )

  const result =
    nonResult.length > 0 ? 'non-result' : loss.length > 0 ? 'loss' : winFails.length === 0 ? 'win' : 'non-result'
  const reasons = nonResult.length > 0 ? nonResult : loss.length > 0 ? loss : winFails
  lines.unshift(`verdict: ${result.toUpperCase()}${reasons.length > 0 ? `: ${reasons.join('; ')}` : ''}`, '')
  return { result, reasons, lines }
}
