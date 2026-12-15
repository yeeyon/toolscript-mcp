# Real interactive Claude Code: the task pause of #331 against v1.1.2 (#329)

A measurement, not a verdict. The owner reads the deltas and decides the merge. Tables of every figure: [task-input-claude-comment.md](task-input-claude-comment.md) (printed by `--report`). Raw rows: [task-input-claude-rows.jsonl](task-input-claude-rows.jsonl) (step 0, warm-ups, scored runs, arm C; a `started` line is the estimate written before a run).

## What was measured
- This machine (Windows 11), Claude Code 2.1.345 in a pseudo terminal, the bench login (Claude Team), Haiku (`claude-haiku-5-5`), the fixture `bench/task-input-server.mjs` behind a tee, the answer `blue` after a fixed 5 s, `--disallowedTools AskUserQuestion`, `MCP_PROTOCOL_NEGOTIATION=auto`.
- A = v1.1.2 (1381adb, main.js 39b5a571623abcc3e1541c4a5da3ad506e5426b743b5730dd40007b39c7d57ee). B = #331 (ced6806, main.js a473166117bd348fc6f47b48403316059937c1c9b30d91ecf27547d0db8823d3) with `TOOLSCRIPT_TASKS=1` and `TOOLSCRIPT_TASK_ELICIT_SERVER=bench` in every B run. The driver commits after ced6806 change no file of `src/` or `runtime/` (checked: empty diff, and the driver refuses a build when it is not).
- 4 cells, 20 scored runs each, one run at a time, the arm order flipping every rep, the scenario order every second rep, 2 unscored warm-ups first. 80 of 80 runs completed, no rerun, no cold run, no process left.
- Prompt v2 is the frozen form prompt (v1 made both arms ask before `finish`; see step 0).

## Result per cell (successful / attempted, path labels)
| cell | A | B |
|---|---|---|
| ordinary | 20/20 | 20/20 (no task: 0 of 20 were a task) |
| form | 20/20, all `two-call` | 20/20, all `pause` |

"#331 pauses and resumes once" holds for 20 of 20 B form runs: the `tools/call` answer was a task, `tasks/get` carried the input request, Claude Code showed the form, the driver's keys (→, space, ↓, Enter) answered it, the answer went by `tasks/update`, one `run_code` call, one `commit` after the answer.

## Form scenario, p50 (p95) over 20 successful warm runs
| | A (two programs) | B (task pause) |
|---|---|---|
| wall ms | 20001 (24687) | 14822 (16149) |
| machine ms | 13533 (18191) | 7069 (8404) |
| human ms | 6543 (6797) | 7741 (7761) |
| API calls (transcript) | 6 | 4 |
| prompt total, transcript | 259820 | 172549 |
| prompt total, cost-state | 305311 | 217832 |
| output tokens, transcript / cost-state | 896 / 1231 | 978 / 1307 |
| Claude Code costUSD | 0.0065 | 0.0056 |
| first-call cache creation | 12564 | 12567 (0.0 % apart) |

Both token sources are given: the transcript rows hold the calls of the session, the cost-state rows Claude Code's own total (they add the side calls, about 44k cache-read tokens). The B column is below the A spread (p25 to p75 of A: wall 17135 to 21593, prompt total 259607 to 260013).

## Ordinary scenario (the short call), p50 (p95)
| | A | B |
|---|---|---|
| wall ms | 4671 (7400) | 4444 (6581) |
| run_code latency ms (tee, n 20) | 139 (344) | 130 (339) |
| prompt total, transcript | 85125 (128141) | 127966 (128083) |

The prompt total of both arms has two levels (2 or 3 API calls, 85k or 128k); A and B fall in both, and the difference is within the spread of A.

## Explain the number
- Wall time is model inference: it cannot show a host difference of 8 ms. The no-regression line for the short call rests on the tee latency of `run_code` (139 against 130 ms at p50, 344 against 339 at p95, 20 each) and on the token rows (the same, within the spread). It says nothing about the scripted 66.30 and 74.47 ms: those are a host alone, these include Claude Code's own dispatch.
- Cost holds at the same cache state: the median cache creation of the first API call differs by 0.0 % in both cells, so the cost rows are comparable.
- `tools/list` is 4065 bytes with 3 tools on A and on B: the token delta is not a larger fixed context.
- A's answer is a typed prompt and a model turn; B's is a form outside the model. In A the model makes 4 API calls before the answer and 2 after (prompt tokens after the answer 87628, output 131); in B 3 before and 1 after (43894, output 362). The A cost after the answer is the extra turn: about 44k prompt tokens and one call more than B.
- On B the form waits for Claude Code's next `tasks/get`: median `formLagMs` 290 ms, taken from the fixture's `ask` line to the first frame with the form (the screen is sampled every 500 ms). B's fixture advertises `pollIntervalMs` 20; Claude Code read `input_required` once and made no further `tasks/get` while the form was open (2 reads per run, 8.3 s apart), so the honoured interval was not observed. The next read came 0.26 s after `tasks/update`.
- humanMs is a fixed 5 s plus the driver's key mechanics: 6.5 s on A, 7.7 s on B. It is not the same cost and not a person's time. machineMs is wall minus humanMs.

## Step 0 (not scored)
- Claude Code opens with `server/discover` (modern era), declares the Tasks extension and `elicitation: {form:{}, url:{}}` in every message. `--disallowedTools AskUserQuestion` holds in interactive mode (the tool is not declared and the model asked in plain text).
- Prompt v1 ("ask me if a choice is needed") made both arms ask after `prepare`, so B never made a task. Prompt v2 asks for `finish` with only the receipt in the same program. This removes the cheaper ask-first path of A (Af-XDpJnA against Af-p5I5zi), so the token delta holds only when the model reaches the question.
- The first form keys of the driver cycled the Accept and Decline buttons and the run stalled (driver bugs, fixed); the working sequence is → (expand), space, ↓, Enter on Accept.

## Arm C: the background exit of #342 (probe, 3 runs, not in the tables)
Claude Code 2.1.345 polls a #342 task about every 250 ms (about 120 `tasks/get` in 30 s), reads `working` every time before the gate, and gets the exit once: a failed task notice holding "Background command exited with status 23" for the two exit-23 runs (final answers say it did not pass, 23), a completed notice for the control (final answer: passed, exit code 0, and that the output was `PASS (preliminary)`). No claim before the gate. The turn ends at task creation and resumes on the notice (Claude Code's behaviour). The Events half of #342 is not exercised: Claude Code declares no Events capability and sends no `events/*` method (30 s, fixture registered directly). Runs Cx-0DO32B (superseded: the driver left the /tasks panel open), Cx-ytyzkO (killed, no row), Cx-n67ZWM, Cx-31G7qG, Cp-CVVQYI.

## What may be said
This machine, Claude Code 2.1.345, this login kind, Haiku, this fixture, a 5 s answer. No go or no-go, no README or docs claim, nothing for another client, another model or a slow person. Cancel, restart and isolation of tasks are not measured. Spend: about 3.3 USD at list prices for the transcript calls (a guess, not the Team plan's metering), under the cap of 6. The `src/` of #331 is unchanged since ced6806; a later change there makes these numbers stale.

## Reproduce
```sh
node bench/task-input-claude.mjs --reps 20 --max-spend 6 --claude-config <login folder> --claude <claude.exe> --pty-dir <folder with node-pty and @xterm/headless>
node bench/task-input-claude.mjs --report --rows bench/task-input-claude-rows.jsonl
```
The build folders default to `../v1.1.2` (A), the repo (B) and `../pr-342` (C); build each first.
