# Tasks POC results (issue #91, decision 050)

Bar: `references/bars/tasks-poc.md` of the dev skill. This file holds step 0 only. The arms and cells are not built yet.

## Step 0: does Claude Code make an MCP task? (2026-11-30)

Setup:
- Windows 11, Claude Code v2.1.332, a Claude Team login in a separate config folder (`--claude-config`), with `MCP_PROTOCOL_NEGOTIATION=auto`.
- `bench/task-server.mjs` behind `bench/tee.mjs`, with no toolscript in front.
- The run folder was `C:\ts-bench`, outside the home folder. Under `%TEMP%` in the home folder, Claude Code read `~/.claude/CLAUDE.md` while walking up from the cwd as a project file, and stopped at "Allow external CLAUDE.md file imports?". A run folder must not sit under the operator's home.

| Item | Free cell (no model call) | Paid cell (one Haiku turn, `long_job` for 60 s) |
| --- | --- | --- |
| First method | `server/discover`, version 2026-07-28 | same |
| `/mcp` protocol row | `Protocol: 2026-07-28` | same |
| Tasks extension in client messages | yes, 2 of 2 (`server/discover`, `tools/list`) | yes, 9 of 9 (`server/discover`, `tools/list`, `tools/call`, `tasks/get`) |
| The call carried the opt-in | no call | yes |
| A task was created | no call | yes: the `tools/call` answer was a task, status `working` |
| `tasks/*` methods | none | `tasks/get` every 5 s, from +20.2 s to +45.4 s |
| Prompt to end of turn | n/a | 24.2 s. The turn ended about 4 s after the call, while the job ran |
| `/tasks` screen | none | "tasks/long_job · MCP task · Status: working · Runtime: 20s · checks every 5s · Runs on the server, and keeps running after you exit this session. · x to stop" |
| Estimated cost of the turn | $0 | $0.0285: 3 API calls, Haiku list prices, cache read 119,936, cache write 11,624, output 386. This is an API-equivalent estimate; the Team plan is not metered per token |

Verdict of step 0: a task is created on this login, so the POC goes on (bar item 4 does not stop it).

Not observed in step 0 (the arms measure these):
- The delivery of the result after the job ends. The probe ends the session at the end of the turn, so the 60 s job was cut by `stdin-closed`.
- Whether the job survives an exit. The `/tasks` screen says it keeps running, but in `task-server.mjs` the task state lives in the server process, which ends with the session. The `task-keeper` form of the exit cell tests this.
- Leftover processes: none matched the server, the probe or the job after both cells.
