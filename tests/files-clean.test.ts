// The pure parts of the cleanup of the saveFile folders.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  FIRST_PASS_MS,
  MAX_AGE_MS,
  TOUCH_MS,
  clockSteady,
  firedLate,
  isOld,
  isSessionFolder,
  needsTouch,
  removedLine,
} from '../src/core/filesclean.ts'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 29)

describe('files clean, pure', () => {
  test('only a lowercase UUID names a session folder', () => {
    const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
    assert.equal(isSessionFolder(id), true)
    for (const name of [
      id.toUpperCase(),
      `${id}.bak`,
      `x${id}`,
      id.slice(1),
      id.replaceAll('-', ''),
      'notes',
      '',
      '..',
    ])
      assert.equal(isSessionFolder(name), false, name)
  })

  test('old is more than 7 days, and a time after now is not old', () => {
    assert.equal(MAX_AGE_MS, 7 * 24 * HOUR)
    assert.equal(isOld(NOW - MAX_AGE_MS - 1, NOW), true)
    assert.equal(isOld(NOW - MAX_AGE_MS, NOW), false)
    assert.equal(isOld(NOW - 6 * 24 * HOUR, NOW), false)
    assert.equal(isOld(NOW + 24 * HOUR, NOW), false)
  })

  test('a touch is due after 6 hours, or when the last one lies after now', () => {
    assert.equal(needsTouch(NOW - 7 * HOUR, NOW), true)
    assert.equal(needsTouch(NOW - TOUCH_MS, NOW), true)
    assert.equal(needsTouch(NOW - HOUR, NOW), false)
    assert.equal(needsTouch(NOW + 1, NOW), true)
  })

  test('the clocks must agree within an hour', () => {
    assert.equal(clockSteady(10 * HOUR, 10 * HOUR), true)
    assert.equal(clockSteady(10 * HOUR, 9 * HOUR), true)
    assert.equal(clockSteady(3 * HOUR, HOUR), false)
    assert.equal(clockSteady(HOUR, 3 * HOUR), false)
  })

  test('a timer that fires long after its time slept', () => {
    assert.equal(firedLate(FIRST_PASS_MS), false)
    assert.equal(firedLate(FIRST_PASS_MS + 59_000), false)
    assert.equal(firedLate(8 * 24 * HOUR), true)
  })

  test('the line holds a count and no name', () => {
    assert.equal(removedLine(3), 'files: removed 3 saveFile folders that were not used for 7 days')
  })
})
