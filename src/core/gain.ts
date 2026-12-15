// Pure text of `toolscript-mcp gain`: the units, the estimate and the report lines. No Node modules.

/** The estimate counts this many UTF-8 bytes as one token, rounded up on each side. */
export const BYTES_PER_TOKEN = 4

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const
const TOKEN_UNITS = ['', 'K', 'M', 'B'] as const

/** One decimal of `value / 1000 ** step`, moving up a step when the rounding reaches 1000. */
const scaled = (value: number, units: readonly string[]): { text: string; unit: string } => {
  let step = 0
  let n = value
  while (step < units.length - 1 && Math.round(n * 10) / 10 >= 1000) {
    n /= 1000
    step++
  }
  return { text: (Math.round(n * 10) / 10).toFixed(1), unit: units[step]! }
}

const signed = (n: number, text: string): string => (n < 0 ? `-${text}` : text)

/** Whole numbers with a fixed "," between groups of three digits, whatever the locale. */
export const formatCount = (n: number): string => {
  const digits = String(Math.abs(Math.trunc(n)))
  return signed(n, digits.replace(/\B(?=(\d{3})+$)/g, ','))
}

/** Decimal sizes (1 KB is 1000 bytes): "512 B", "47.4 MB". Below 1000 the count is exact. */
export const formatBytes = (n: number): string => {
  const abs = Math.abs(n)
  if (abs < 1000) return `${formatCount(n)} B`
  const { text, unit } = scaled(abs / 1000, BYTE_UNITS.slice(1))
  return signed(n, `${text} ${unit}`)
}

/** Token counts with K, M or B and one decimal: "820", "11.5M". Below 1000 the count is exact. */
export const formatTokens = (n: number): string => {
  const abs = Math.abs(n)
  if (abs < 1000) return formatCount(n)
  const { text, unit } = scaled(abs / 1000, TOKEN_UNITS.slice(1))
  return signed(n, `${text}${unit}`)
}

export type GainTotals = { measured: number; skipped: number; downstreamBytes: number; returnedBytes: number }

/** The exact numbers of a report: the JSON of `gain --json`. */
export type GainReport = GainTotals & {
  version: 1
  bytesPerToken: number
  tokensSaved: number
  reductionPercent: number | null
}

/** The saving as a percent with one decimal: the magnitude is rounded, the sign is kept, and it is never -0. */
const percentOf = (downstream: number, returned: number): number => {
  const magnitude = Math.round((1000 * Math.abs(downstream - returned)) / downstream) / 10
  return returned > downstream && magnitude > 0 ? -magnitude : magnitude
}

export const gainReport = (totals: GainTotals): GainReport => {
  const { downstreamBytes, returnedBytes } = totals
  return {
    version: 1,
    ...totals,
    bytesPerToken: BYTES_PER_TOKEN,
    tokensSaved: Math.ceil(downstreamBytes / BYTES_PER_TOKEN) - Math.ceil(returnedBytes / BYTES_PER_TOKEN),
    reductionPercent: downstreamBytes === 0 ? null : percentOf(downstreamBytes, returnedBytes),
  }
}

const runsText = (n: number): string => `${formatCount(n)} text-only run${n === 1 ? '' : 's'}`

/** The text for a person: the saving first, then the coverage and the sizes. */
export const gainLines = (r: GainReport): string[] => {
  const coverage = `Measured ${runsText(r.measured)}. Skipped ${formatCount(r.skipped)} log ${r.skipped === 1 ? 'entry' : 'entries'}.`
  if (r.measured === 0) {
    return [coverage, 'Run a program that calls a text tool with the run log on to get an estimate.']
  }
  const p = r.reductionPercent
  const more = r.returnedBytes > r.downstreamBytes
  const detail = p === null ? '' : ` (${Math.abs(p).toFixed(1)}% ${more ? 'more' : 'less'} result text)`
  return [
    `Estimated tokens saved: ${formatTokens(r.tokensSaved)}${detail}`,
    coverage,
    `Tool results: ${formatBytes(r.downstreamBytes)}. Returned to the model: ${formatBytes(r.returnedBytes)}.`,
  ]
}
