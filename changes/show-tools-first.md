- Claude Code and Codex now read the tools they need before they search, so a task takes fewer model requests: every
  tool of a small catalog, or the tools that a program called before. `TOOLSCRIPT_INLINE=0` turns it off, and `doctor`
  says what shows. See `docs/show-tools.md`.
