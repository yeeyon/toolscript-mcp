// The answer to a prompt of Claude Code (bench/arms.mjs dialogAction): the option is found by its text, never by a key count.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { dialogAction } from '../bench/arms.mjs'

const OPTION = 'Yes, I trust this folder'
const screen = (cursor: number) =>
  [
    'Do you trust the files in this folder?',
    '',
    `${cursor === 1 ? '❯' : ' '} 1. No, exit`,
    `${cursor === 2 ? '❯' : ' '} 2. Yes, I trust this folder`,
  ].join('\n')

describe('dialogAction', () => {
  test('the cursor on the option: accept', () => assert.equal(dialogAction(screen(2), OPTION), 'accept'))
  test('Claude Code 2.1.333: the cursor on "No, exit" above the option: down, never accept', () =>
    assert.equal(dialogAction(screen(1), OPTION), 'down'))
  test('the option is not on the screen: absent, so the driver stops and never presses Enter', () => {
    assert.equal(dialogAction('Loading...', OPTION), 'absent')
    assert.equal(dialogAction('❯ 1. No, exit', OPTION), 'absent')
    assert.equal(dialogAction('', OPTION), 'absent')
  })
  test('a cursor on another line that holds no option text is not an accept', () =>
    assert.equal(dialogAction('❯ Allow once\n  Yes, I trust this folder', OPTION), 'down'))
})
