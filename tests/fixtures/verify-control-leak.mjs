// A test file for the leak case of tests/verify.test.ts: its one case traces an id that is the OS user name.
import os from 'node:os'
import test from 'node:test'
import { trace } from '../verify-trace.mjs'

const name = os.userInfo().username

test('control case named after the user', () => {
  trace(name, { elapsedMs: 1 }, [name])
})
