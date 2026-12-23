import assert from 'node:assert/strict'

/** The archived reply starts at 1. Check both copies of the live session handle before comparing all other bytes. */
export const goldenRecall = (text: string): string => {
  const footer = /\n#([1-9]\d*)( mcp__demo__list_pull_requests [^\n]+ -> await recall\()\1\)$/u
  const match = footer.exec(text)
  assert.ok(match, 'the accepted call must show the same number in its label and recall example')
  const first = Number(match[1])
  assert.ok(Number.isSafeInteger(first) && first >= 100_000_000 && first < 1_000_000_000)
  return text.replace(footer, (_, _ref, middle) => `\n#1${middle}1)`)
}
