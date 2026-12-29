- Claude Code and Codex now read the tools they need before they search, so a task takes fewer model requests: every
  tool of a small catalog that can show, or the tools of a big one that a program called before. The list includes the result keys that earlier runs saw.
  `TOOLSCRIPT_INLINE=0` turns it off, and `doctor`
  says what shows. See `docs/show-tools.md`.
- For Claude Code and Codex, the start waits up to 1 second for the servers that are still connecting, so that their
  tools can show. With a slow or a dead server, the first reply that holds the tools comes about that much later.
- `init` and `docs/install.md` name an optional Codex setting, `omit_tools_from`, that loads the toolscript tools with no
  tool search. `init` never writes it.
