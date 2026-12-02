# Tasks POC results (issue #91, decision 050)

Bar: `references/bars/tasks-poc.md` of the dev skill. Result: a non-result (bar rule 15). The POC does not say go or no-go for #91.

## Setup
- Windows 11, a Claude Team login in a separate config folder (`--claude-config`), `MCP_PROTOCOL_NEGOTIATION=auto`, Haiku 5.5, interactive pty, a temp HOME and config for each run, real time, one run at a time.
- Claude Code: step 0 (2026-11-30) ran v2.1.332. The cells ran on 2026-12-01 on v2.1.333 (the screens of 24 of 30 cells say so). The rerun of 2026-12-02 (6 cells) ran on v2.1.334. The result therefore mixes two builds; no cell was run on both.
- The variables: `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` in `sync`, unset (the default) in `autobg`. The task arms have no toolscript in front (`bench/task-server.mjs`; `task-keeper` for the exit cell only).
- The run folder was `C:\ts-bench`, outside the home folder. Under `%TEMP%` in the home folder, Claude Code read `~/.claude/CLAUDE.md` while walking up from the cwd as a project file, and stopped at "Allow external CLAUDE.md file imports?". A run folder must not sit under the operator's home.
- Harness note: the runs above set no `TEMP` or `TMP` for the server side, so the exchange folder of toolscript's runner (in the `sync` and `autobg` arms) was under the real `%TEMP%`, and the leftover check (`procsLeft30s`, which matches the run folder in a command line) could miss a runner process. No leftover was seen by hand either. The driver now sets both to a folder inside the run folder; no cell ran with that.
- Harness note: Windows only. The process table (leftover and keeper counts, memory) is read on Windows only, so `tasks-run.mjs` refuses a paid run on another platform with exit 1; `--verdict` and `--dry-run` work everywhere.
- Harness note: `AttachConsole failed` stack traces in the run log come from node-pty's console list helper at pty close. They stopped no cell.
- Data: `rows.jsonl` of the run folder holds 38 lines. A later line for a key replaces an earlier one (a rerun), so there are 30 distinct cells. 8 lines were replaced: 4 incomplete rows of the first pass (`autobg-plain-60s-r2`, `task-plain-60s-r2`, `sync-plain-60s-r3`, `autobg-plain-60s-r3`), `sync-clear-300s`, and 3 incomplete exit rows (`sync-exit-300s`, `autobg-exit-300s`, `task-keeper-exit-300s`). `sync-clear-300s` was run once (folder `sync-clear-300s-jAopAl`, 2026-12-01). Its two lines (22 and 31 of the file) are that one run: line 31 re-scores it from `screen-final.txt` ("UNKNOWN") under the lost-result rule of commit 07e8aeb. They differ only in `complete`, `error` and `lostResult`; `totalUsd` is 0.0504 in both, so it was paid once. The rerun of 2026-12-02 is the last 6 lines: `task-plain-60s-r2`, `sync-plain-60s-r3`, `autobg-plain-60s-r3` and the three exit cells. All 30 distinct cells are complete.
- A third attempt at `task-plain-60s-r2` (folder `Fe8C5s`, 2026-12-01 17:23) holds only `mcp.json`, `cwd`, `home` and `keeper`: no trace, no log and no row. It was stopped before the first prompt and cost nothing.

## Step 0: does Claude Code make an MCP task? (2026-11-30)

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
| Estimated cost of the turn | $0 | $0.0285: 3 API calls, Haiku list prices, cache read 119,936, cache write 11,624, output 386 |

Step 0 verdict: a task is created on this login, so the POC went on. Probe leftovers: none matched the server, the probe or the job after both cells.

## The cells
Each row is the last complete run of its key. B = blocked seconds (start of the call to the answer of the second prompt, typed 20 s after the call). "2nd<end" = the second answer came before the job ended. E = seconds from the job's end to the final answer. Starts = starts of the job (expected 1; 2 for the two-jobs cell). Poll = the API calls between the start and the result and their estimated cost. `tasks/get` calls cost no tokens and are counted apart. Cost is the API-equivalent estimate at Haiku list prices (a Team plan is not metered per token).

Plain runs (no event; the second prompt at 20 s):

| Arm | Job | Run | B | 2nd<end | E | Correct | Starts | Poll calls / USD | `tasks/get` | Total USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| sync | 60 s | r1 | 62.7 | no | 8.7 | yes | 1 | 2 / 0.0111 | 0 | 0.0341 |
| sync | 60 s | r2 | 62.7 | no | 2.6 | yes | 1 | 1 / 0.0063 | 0 | 0.0292 |
| sync | 60 s | r3 | 62.2 | no | 2.2 | yes | 1 | 1 / 0.0064 | 0 | 0.0694 |
| autobg | 60 s | r1 | 63.8 | no | 3.8 | yes | 1 | 1 / 0.0070 | 0 | 0.0300 |
| autobg | 60 s | r2 | 62.9 | no | 2.9 | yes | 1 | 1 / 0.0068 | 0 | 0.0298 |
| autobg | 60 s | r3 | 62.7 | no | 2.7 | yes | 1 | 1 / 0.0067 | 0 | 0.0311 |
| task | 60 s | r1 | 23.7 | yes | 1.6 | yes | 1 | 3 / 0.0153 | 13 | 0.0330 |
| task | 60 s | r2 | 22.2 | yes | 1.0 | yes | 1 | 3 / 0.0155 | 13 | 0.0719 |
| task | 60 s | r3 | 24.0 | yes | 4.8 | yes | 1 | 3 / 0.0151 | 13 | 0.0328 |
| sync | 300 s | r1 | 302.2 | no | 4.9 | yes | 1 | 2 / 0.0113 | 0 | 0.0345 |
| sync | 300 s | r2 | 302.9 | no | 2.9 | yes | 1 | 1 / 0.0063 | 0 | 0.0293 |
| autobg | 300 s | r1 | 121.7 | yes | 2.1 | yes | 1 | 2 / 0.0111 | 0 | 0.0341 |
| autobg | 300 s | r2 | 120.8 | yes | 1.1 | yes | 1 | 2 / 0.0104 | 0 | 0.0334 |
| task | 300 s | r1 | 22.5 | yes | 3.5 | yes | 1 | 3 / 0.0154 | 61 | 0.0391 |
| task | 300 s | r2 | 21.9 | yes | 1.9 | yes | 1 | 3 / 0.0151 | 61 | 0.0386 |
| sync | 900 s | r1 | 902.4 | no | 5.8 | yes | 1 | 2 / 0.0121 | 0 | 0.0356 |
| autobg | 900 s | r1 | 120.9 | yes | 0.8 | yes | 1 | 2 / 0.0102 | 0 | 0.0334 |
| task | 900 s | r1 | 22.2 | yes | 2.1 | yes | 1 | 3 / 0.0156 | 181 | 0.0392 |

Event cells (300 s job, one run each; an observation, not a rate):

| Arm | Event | Result | Cancel logged after | Jobs left 10 s later | Starts | Poll calls / USD | Total USD |
| --- | --- | --- | --- | --- | --- | --- | --- |
| sync | cancel at 30 s (Esc) | B 31.1 | 1.073 s | 0 | 1 | 1 / 0.0051 | 0.0281 |
| autobg | cancel at 30 s (Esc) | B 31.7 | 1.083 s | 0 | 1 | 1 / 0.0052 | 0.0283 |
| task | cancel at 30 s (`/tasks`) | B 22.0 | 0.006 s | 0 | 1 | 2 / 0.0103 | 0.0336 |
| sync | `/clear` at 30 s, then ask | result lost (B 302.4, the answer after the clear did not hold the number) | | | 1 | 3 / 0.0273 | 0.0504 |
| autobg | `/clear` at 30 s, then ask | correct, E 19.0 | | | 1 | 5 / 0.0406 | 0.0638 |
| task | `/clear` at 30 s, then ask | correct, E 18.2 | | | 1 | 6 / 0.0443 | 0.0673 |
| sync | exit at 30 s, `claude --continue` at 6 min | result lost | | | 1 | 2 / 0.0060 | 0.0303 |
| autobg | exit at 30 s, `claude --continue` at 6 min | result lost | | | 1 | 2 / 0.0066 | 0.0309 |
| task-keeper | exit at 30 s, `claude --continue` at 6 min | correct (918201), from a new server process that found the keeper | | | 1 | 3 / 0.0152 | 0.0450 |
| sync | two jobs in one turn | correct, B 304.1 | | | 2 (expected 2) | 1 / 0.0082 | 0.0316 |
| autobg | two jobs in one turn | correct, B 120.9 | | | 2 (expected 2) | 2 / 0.0106 | 0.0338 |
| task | two jobs in one turn | correct, B 22.3 | | | 2 (expected 2) | 4 / 0.0210 | 0.0496 |

Per length (plain runs), blocked seconds, mean:

| Arm | 60 s (3 runs) | 300 s (2 runs) | 900 s (1 run) |
| --- | --- | --- | --- |
| sync | 62.5 | 302.5 | 902.4 |
| autobg | 63.1 | 121.3 | 120.9 |
| task | 23.3 | 22.2 | 22.2 |

Mean polling cost per plain run (USD): 60 s: sync 0.0079, autobg 0.0068, task 0.0153. 300 s: sync 0.0088, autobg 0.01075, task 0.01525. 900 s: sync 0.0121, autobg 0.0102, task 0.0156.

Server side during the wait (Windows, mean over cells): `sync` 4.0 processes and 112 MB private bytes, `autobg` 4.9 and 115 MB, `task` 3.4 and 35 MB (no toolscript in front, so this is not a like-for-like cost). Processes left 30 s after the session ended: 0 in every cell. The `task-keeper` row counts 1 keeper process alive at that point, by design: it is the stand-in for the broker and ends after 10 idle minutes. No process matching the server, the probe, the job or the keeper was running when this file was written.

## The verdict
`node bench/tasks-run.mjs --verdict --out 'C:\ts-bench\full'`, last lines, verbatim:

```
verdict: non-result
gains: {"clear":false,"exit":true,"cancel":false,"fewerStarts":false}
- polling cost of the task arm (0.01525) is over +10% of autobg (0.01075) on the 5 minute job
- the task arm gains in 1 of 4 over autobg
```

Rule 13 (win), checked against the rows:
- Every task run correct with 1 start: yes (10 of 10 task and `task-keeper` runs, none a re-run, none a lost result).
- Blocked seconds of 30 or less on the 5 and 15 minute jobs: yes (22.5, 21.9, 22.2).
- A gain over `autobg` in at least 2 of 4: no, 1 of 4. Exit: yes (task-keeper correct, `autobg` lost the result). Clear: no (`autobg` was also correct, because the call had moved to the background at 120 s). Cancel: no (`autobg` also reached the server in 1.083 s with no job left). Fewer starts: no (0 extra starts in both arms).
- Polling cost at most +10% over `autobg` on the 5 minute job: no. The task arm is 0.01525 against 0.01075 (+42%, about $0.0045 a run). None of the 3 API calls of the task arm polls (the 60 s fixture `tests/fixtures/tasks-poc/task.transcript.jsonl`; at 300 s, `task-plain-300s-r1-48Wbrf/facts.json` has a `finalText` that holds the task-started reply, then PING-ACK-7731, then the result): (1) the reply after the task was created, which ends the turn; (2) the answer to the driver's second prompt (the PING); (3) the final answer on the task notification. The +42% is the cost of a turn that does not block: one extra call, and the second prompt answered in its own call. In `autobg` at 300 s the PING answer and the background notice share one call (inferred from `autobg-plain-300s-r1-BcJHQa/facts.json`: its `finalText` holds PING-ACK-7731 and then the result, and `secondAnswerAt` is 121.7 s after `callAt`, the moment of backgrounding; the 300 s transcripts are not on disk). The same 3 calls occur at every length; the client's `tasks/get` calls (13, 61, 181 for 1, 5, 15 minutes) cost no tokens.

Rule 14 (loss): not met. It needs `autobg` correct with 1 start and 30 blocked seconds or less in every length, and that is not so: `autobg` blocked 63 s on the 60 s job and 121 s on the 300 s and 900 s jobs. The task arm had no lost result, no second start and no job or process left after a cancel or exit.

Rule 15 (non-result): applies, because the result lies between win and loss.

## Explaining the numbers (bar item 12)
- No `sync` run ended at a time limit. The raised limits held for 900 s, so `sync` measures the wait, not a limit.
- Automatic backgrounding did not fire in any `sync` run (`backgrounded` false) and fired in every `autobg` run of 300 s and 900 s, at about 120 s (blocked 121 s). On the 60 s job it did not fire, because the job ends first. The arms are therefore two arms.
- No model called the tool again instead of waiting: 0 re-runs. The extra starts of the two-jobs cell are the expected 2.
- Cache: the 5 to 10 thousand cache-write tokens of the `/clear` cells come from the new session after the clear, not from polling. The 15-minute `task` run wrote 806 cache tokens against about 570 in the shorter ones; the same job in `autobg` wrote 693. No cell shows a cache entry that expired during a wait.
- The task arm has no toolscript in front: compare blocked time, re-runs and polling calls only, never the fixed context.
- The job sleeps, so memory is that of idle processes.
- In the exit cells `blockedS` is not a measure (`sync` null; `autobg` 369.2 s spans the resume). The `task-keeper` 76.4 s "job end to final answer" is the gap between the job's end at 5 minutes and the resume prompt at 6 minutes.

## What may be said
Said for this setup only: Windows 11, Claude Code v2.1.333 and v2.1.334, a Claude Team login, Haiku 5.5, 60, 300 and 900 second jobs, one machine.
- A task is created and its result reached the model correctly in every task run, with 1 start. The turn is not blocked: the second prompt was answered in 22 to 24 s whatever the job length, against 63 s (60 s job, both baselines), 121 s (`autobg`, 300 s and 900 s jobs) and the full job length (`sync`).
- `autobg` also moves a call to the background, at about 120 s, and keeps the result across `/clear`. It lost the result in the one exit run, an exit at 30 s followed by `claude --continue`, before automatic backgrounding fired (`backgrounded` false); `sync` loses it after `/clear` and after an exit.
- Only the task form with the job in a separate keeper process returned the result after an exit and resume (1 run). The task form with the state in the server process was not run for the exit cell, so how it behaves is not measured.
- A cancel at 30 s, before automatic backgrounding fired, reached the server in about 1 s in `sync` and `autobg` (both `backgrounded` false) and in 0.006 s in the task arm; no job was left in any arm. This is no gain for tasks over `autobg` at 30 s.
- The task arm costs more in API calls than `autobg` on the 300 s job (3 calls, $0.01525 against 2 calls, $0.01075 a run). The difference is small in dollars, but it is over the +10% line of the bar.

Not said: a go or no-go for #91; an exit or a cancel after automatic backgrounding fired (at about 120 s) was not measured, in any arm; anything about another client, login, plan or operating system; any length other than 60, 300 and 900 s; HTTP servers; a rate for the event cells (one run each); that the tasks runtime would hold in the product, since the task arm has no toolscript in front. Where the state must live in the product is not decided here: the one exit run points at a process outside the server (the keeper stand-in for the broker), but it is one run.

## Spend
- The 38 lines of `rows.jsonl` sum to $1.2959. Line 31 is the same paid run as line 22 (`sync-clear-300s`, $0.0504), so the paid runs sum to $1.2455 (37 runs, including 7 replaced incomplete ones, 4 of them $0 because they ended before the first prompt: lines 5 to 8). The 30 rows of the table sum to $1.1712. The cap check of `tasks-run.mjs` sums every line (it counts that run twice, the safe side).
- The first pass up to the log's start of the rerun: $0.967 on its distinct cells. The rerun of 2026-12-02 (6 cells): $0.2786, against an estimate of $0.47 and a cap of $2.44.
- Step 0 (2026-11-30): $0.0285, not in `rows.jsonl`. Total about $1.27 ($1.2455 + $0.0285) of the cap of $3. These are API-equivalent estimates.
