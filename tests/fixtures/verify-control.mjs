// A test file for the failing control of scripts/verify.mjs. Run only by tests/verify.test.ts, through runVerify.
import test from 'node:test'
import { trace } from '../verify-trace.mjs'
import { CONTROL, CONTROL_IDS } from './verify-control-cases.mjs'

const title = id => CONTROL.find(c => c.id === id).title

test(title('passes'), () => {
  trace('passes', { elapsedMs: 1, starts: 1 }, CONTROL_IDS)
})

test(title('skipped'), { skip: true }, () => {
  trace('skipped', { elapsedMs: 1 }, CONTROL_IDS)
})

test(title('untraced'), () => {})
