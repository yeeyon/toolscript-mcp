# Skills probe: what Claude Code 2.1.332 does (probe, not a benchmark)

`bench/skills-probe.mjs` records the methods between Claude Code and toolscript-mcp. It counts nothing and compares nothing, so
none of the rows below is a measure of tokens, time or cost. Each row says the date, the Claude Code version, the login and
where the evidence is.

```
node bench/skills-probe.mjs auto --claude <claude.exe> --claude-config <folder with a login> --pty-dir <folder with node-pty>
node bench/skills-probe.mjs legacy ...
node bench/skills-probe.mjs auto-haiku ... --max-spend 0.10
node bench/skills-probe.mjs <cell> --dry-run      (prints the plan and starts nothing; the cells are auto, legacy, auto-haiku, approval, roots)
```

## Findings of issue #229 (the first probe, by hand, before this script)

All rows: Claude Code 2.1.332 on Windows 11, `MCP_PROTOCOL_NEGOTIATION=auto`, a raw probe server and the build of `origin/skills-serve`
at `b0b3560` with `TOOLSCRIPT_PROTOCOL=auto`. The logs are in the comments of issue #229 (2026-11-28 to 2026-11-29).

| Login | Claude Code sent `skills/list` | Slash menu `/<server>:<skill>` | Body fetched by |
|---|---|---|---|
| Claude Team plan (2026-11-28) | no | no | `resources/read` after `resources/list`, by the model |
| custom API (`ANTHROPIC_BASE_URL`, 2026-11-29) | no | no | `resources/read`, by the model |
| Claude Pro (2026-11-29) | yes, right after `server/discover` | yes | `resources/read` of the skill URI; `skills/get` never sent |

- The client sends the Skills extension only in the capabilities of the `skills/list` request. The other requests carry
  `io.modelcontextprotocol/tasks` only. So the probe takes the client extensions as the union over all messages, and a server must not
  decide `skills/list` from the capabilities of `server/discover`.
- A custom API login loads no feature flags, so MCP skills stay off there. The Team plan setting turns them off for the organization.
- With 1.0.5 (an `initialize` opening, no `resources`, no extension) no skill is offered.
- Permission: see `RESULTS-skills.md`. Only a `Skill(<name>@sha256:...)` rule or a `Skill(mcp__<server>__*)` rule in the user or policy
  settings, or a person's "Allow once", allows an MCP skill. `--allowedTools` and project settings never do, and `dontAsk` refuses it.

## Findings of `bench/RESULTS-v2-checks.md` (2026-11-29, Claude Pro login)

- `TOOLSCRIPT_PROTOCOL=auto`: Claude Code sends `server/discover`, `subscriptions/listen`, `server/discover` again, `skills/list`,
  `resources/list` and `tools/list` with the 2026-07-28 envelope. With 1.0.5 it gets -32601 for `server/discover` and sends `initialize`.
- An `ask` rule on a modern connection (`modern-approval`): Claude Code got `input_required`, showed the form, and sent `tools/call`
  again with `inputResponses` and the `requestState`. Accept ran the call; Esc and Decline ran nothing.

## Runs of this script

| Date | Cell | Claude Code | Login | Result |
|---|---|---|---|---|
| 2026-11-29 | `auto` with a new temp Claude config (no login) | 2.1.332 | none | Claude Code stopped at its first-run screen ("Choose the text style"), before it connected any MCP server: no message reached the tee. The run printed `error: timeout waiting for the input box` and the hint to pass a config with a login. |

A cell needs a Claude Code config with a login (`--claude-config`) or an API key in a file (`--api-key-file`). The cells `approval` and
`roots` are written from the first probe and have not been run by this script.
