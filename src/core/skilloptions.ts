/** The default caps for a served skill list, also used by local skill export. */
export const SKILLS_MAX = 8
export const SKILLS_LIST_CHARS = 1000

export const SKILL_LIMITS = {
  TOOLSCRIPT_SKILLS_MAX: { min: 1, max: 100, fallback: SKILLS_MAX },
  TOOLSCRIPT_SKILLS_CHARS: { min: 200, max: 8000, fallback: SKILLS_LIST_CHARS },
} as const

export type SkillCaps = { readonly max: number; readonly chars: number }

/** The reason a file with a bad skill directive is skipped. It never repeats the value. */
export const SKILL_REASON = 'skill must be off, or leave the line out'

/** The directive is absent, or one `skill` line with the exact value `off`. Lookalike keys are invalid. */
export const skillDirective = (lines: readonly string[]): 'off' | 'invalid' | undefined => {
  let off = false
  for (const line of lines) {
    const at = line.indexOf(':')
    if (at < 0) continue
    const key = line.slice(0, at).trim()
    if (!/^skills?$/i.test(key)) continue
    if (key !== 'skill' || off || line.slice(at + 1).trim() !== 'off') return 'invalid'
    off = true
  }
  return off ? 'off' : undefined
}
