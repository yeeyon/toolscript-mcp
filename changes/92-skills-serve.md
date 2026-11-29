- With `TOOLSCRIPT_PROTOCOL=auto`, a client that opens with `server/discover` (the 2026-07-28 protocol) finds the hint notes of
  toolscript-mcp as MCP Skills (`skills/list`, `skills/get`) and as resources (`resources/list`, `resources/read` of
  `skill://toolscript/<name>/SKILL.md`), when a bundled or approved hint applies to a server of the config. A client that opens
  with `initialize` sees no change. `TOOLSCRIPT_SKILLS=0` turns Skills off (environment only; any other value but 1 is a config
  error that does not repeat the value). A skill grants nothing: no policy rule, approval or tool changes.
