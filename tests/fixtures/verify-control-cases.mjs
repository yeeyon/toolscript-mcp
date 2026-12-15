// The table of the failing control of scripts/verify.mjs: tests/fixtures/verify-control.mjs holds three of the four titles.
export const CONTROL = [
  { id: 'passes', mode: 'fast', title: 'control case that passes and traces' },
  { id: 'skipped', mode: 'fast', title: 'control case that is skipped' },
  { id: 'untraced', mode: 'fast', title: 'control case that passes and writes no trace' },
  { id: 'missing', mode: 'fast', title: 'control case that the file does not have' },
]
export const CONTROL_IDS = CONTROL.map(c => c.id)
