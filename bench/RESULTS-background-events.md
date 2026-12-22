# Background command exit and MCP Events (#91)

The follow test runs the built ToolScript host over stdio against a local process owner that starts real Node child processes. A 7 s job exits with status 23 under a 5 s `sandbox.timeoutSeconds` with a shorter promotion cutoff. The Events observer test reports an externally started failure once after replay. The process owner and the reference client are local fixtures. No model provider participates.

| Observation | Result |
| --- | --- |
| Run limit | The program returned the receipt and ended at once. The host kept reading after the 5 s limit, so the 7 s job's exit still arrived. The wait is not part of the run limit. |
| Task while the job ran | The reference client read `working` twice with no result and no model callback. |
| Task after the exit | The process owner recorded one start and one exit. The task completed once, with a non-error result that starts with `Background command finished: FAILED, exit code 23, after <n> s.`, then the last output lines inside the untrusted wrapper and the reader to call for the rest. |
| Program past its own limit | A program that polled the reader itself until its 5 s limit, while the 7 s job ran on, got a completed, non-error task. The finished line came first, then a note that the program stopped at its time limit while ToolScript kept waiting, then the program's own text. |
| Repeated terminal reads | Two more reads returned byte-identical results. The reference client delivered one terminal report in total. |
| Model boundary | Zero report callbacks during the wait and zero MCP sampling requests. The callback is instrumented. Provider billing and other hosts' scheduling behavior were outside this test. |
| Wait cap, cancel, ninth command | At the cap (shortened to 2 s for the test) the task completes as not finished, with no read after it. A cancel stops the reads and leaves no result. A ninth concurrent command is not followed and says so. |
| Independent command owner | A separate MCP client started one successful child and one failing child. No ToolScript task handle was available to the observer. |
| Failure subscription | The observer discovered `command.failed` and polled the source. Idle checks and the successful child produced no ToolScript calls. |
| Replay | Polling the old cursor delivered the same event ID again. The observer verified the exit through one ToolScript call and reported exit 23 once. |

## Reproduce

From the repository root with Node 22.13 or later:

```sh
npm ci
npm run build
npm run verify -- tasks
```

Run the wall-clock cutoff case (about 100 s). Each command writes `verify-out/<mode>/tasks.jsonl`, a trace with no free text:

```sh
npm run verify -- tasks --real-time
```

The local stdio test returned the 88 s job inline at 88.527 s. It returned a handle for the 94 s job at 90.019 s. Both commands started once and reported exit 23.

## Compare with Claude Code

Use Claude Code **2.1.355** and an existing Claude subscription sign-in that permits a local test server.
The live test uses subscription quota. Keep API keys, custom endpoints and raw transcripts out of this test.
Use `--claude <path>` for a separate installation of the pinned CLI.

```sh
npm ci
npm run build
node bench/background-cutoff.mjs --dry-run
node bench/background-cutoff.mjs --reps 1
node bench/background-cutoff.mjs --reps 5 --parallel
node bench/background-cutoff.mjs --only 90:auto --keep verify-out/one-cell
```

The dry run starts no sessions. A round runs eight fresh sessions in series, about 20 minutes of fixture time.
Use `--reps 10` for ten samples per cell (80 sessions, at least 200 minutes). Arm order reverses each round.
`--parallel` runs the eight cells of a round together, about 7 minutes a round. The starts are 8 seconds apart.
Claude Code gives a server about 2 seconds for its first answer. After that, it uses the old protocol, which has no Tasks.
The runner prints such a session as `dropped` and runs it again, in both arms alike.
`--only` runs one cell for a diagnosis. `--keep` keeps the wire log and the transcript of each cell. Keep them private.
Each session starts in an empty directory with a fresh ToolScript home. Restricted mode and the explicit MCP list isolate the fixture.
Safe mode disabled the explicit server in 2.1.347.

Both arms use the same build, Haiku model and jobs of 30, 90, 180 and 300 seconds.
The poll arm sets `TOOLSCRIPT_TASKS=0` and polls inside ToolScript in blocks of up to 100 reads.
The auto arm sets `TOOLSCRIPT_TASKS=auto` and returns the receipt from the program so the host can check status.
The prompts give each arm its own program. This measures the two workflows, including their prompt differences.

Every job must start once, exit once with code 23, and get a status read after exit before the verified answer.
The auto arm must return inline at 30 seconds and complete a matching task at 180 and 300 seconds.
At 90 seconds the final read can find an exit or a command still at work. The report counts promotions separately.
The runner rejects early task handles, missing provider usage, mixed models, version changes and partial comparisons.
It also rejects a session that names another exit code first. An extra call that starts nothing is a cost, in `toolCalls`.

Save stdout as JSON Lines. The first line identifies the CLI and the build. Each session has one row.
The last line gives medians, nearest-rank p95 and median differences (`autoMinusPoll`, negative means less).
`wallMs` starts before CLI launch. `exitToAnswerMs` starts at the process owner's exit record. Both end at the verified answer.
Prompt tokens include fresh input, cache reads and cache writes. Total tokens also include output.
The tokens are the session total of the CLI (`modelUsage`). The output count of an assistant event is 10 to 45 times too low.
`apiCalls` counts distinct assistant message IDs with usage. `taskGets` counts separate MCP requests.
Review token and timing results at every duration before changing the default. The benchmark never changes settings.

### 2.1.355 live comparison

Windows 11, Haiku 5.5, a Team login, 2026-12-22. Each cell has 5 correct sessions with one start and exit code 23.
The host build is `e535523f` (SHA-256 of `dist/host/main.js`). No session fell back to the old protocol. Values are medians, with p95 in brackets.

| Job | Total tokens, poll | Total tokens, auto | Change | Model calls | Exit to answer, poll | Exit to answer, auto | Tasks |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| 30 s | 12,371 | 12,268 | -1% | 2, 2 | 1.4 s (2.3) | 2.1 s (2.6) | 0 of 5 |
| 90 s | 12,387 | 19,111 | +54% | 2, 3 | 1.8 s (2.4) | 3.1 s (4.0) | 5 of 5 |
| 180 s | 19,447 | 19,110 | -2% | 3, 3 | 1.2 s (1.8) | 3.2 s (3.4) | 5 of 5 |
| 300 s | 27,145 | 19,020 | -30% | 4, 3 | 1.4 s (1.7) | 3.0 s (4.2) | 5 of 5 |

- Auto costs one model turn after the cutoff and then stays flat. Poll costs one more turn for each 100 seconds.
- Auto answers 1 to 2 seconds later at every length.
- A job that ends soon after 90 seconds is the worst case for auto.
- One of 20 auto sessions made an extra `run_code` call (180 s, 27,296 tokens).
- The poll arm got its loop in the prompt. A model that must write its own loop was not measured.

The 300 s poll cell is from a second run on the same build. The old prompt told the model to run the loop "again", and 3 of 5 sessions stopped after two loops.
The new prompt says "as many times as it takes". The other cells are from the first run, with the old prompt.

An earlier build gave the model no advice about a call in the background. The model then waited with `sleep` and `recall`.
At 90 seconds the answer came 24 seconds after the exit, in 2 of 2 sessions. At 180 seconds, 1 of 1 sessions had no answer after 61 seconds.
The description of `run_code` now tells a client with Tasks to end its turn.

Keep the default off. Auto is worth its cost for jobs of more than about 3 minutes, or when the person needs the chat during the job.

### 2.1.347 local compatibility check

The actual CLI ran each arm once with real Node processes and scripted responses from a loopback test server.
The server returned the indicated program, repeated the polling loop for a receipt, waited on a task notification, and acknowledged the verified exit.
The eight sessions ran concurrently. Each command started and exited once with code 23. Each promoted task delivered a completion.
These are local request counts and milliseconds from process exit to the scripted answer. No provider participated.
Provider token use, live answer speed and performance across repeated runs remain unmeasured.

| Job | Poll requests | Auto requests | Poll ms | Auto ms | Auto handle |
| --- | ---: | ---: | ---: | ---: | ---: |
| 30 s | 2 | 2 | 301 | 213 | Inline |
| 90 s | 2 | 3 | 1,012 | 1,031 | 90,028 ms |
| 180 s | 3 | 3 | 1,150 | 1,594 | 90,042 ms |
| 300 s | 4 | 3 | 1,230 | 498 | 90,024 ms |

The extra request at 90 seconds and the slower local response at 180 seconds warrant a live comparison. Keep the default off.

## Use the prototype

Set `TOOLSCRIPT_TASKS=1` and `TOOLSCRIPT_BACKGROUND_SERVER=<key>` on the ToolScript host. The key selects a trusted local stdio server. On a modern request with the Tasks capability, a call to that server's `start_command` can return a receipt with a nonempty `backgroundOutputPath`. After the program ends, the host calls the same server's `read_command_output({backgroundOutputPath})` through the existing policy and path checks. If a read started at least 90 s after the receipt reports that the command is still working, the host promotes the call to a Task. An exit seen before promotion returns on the original call. Set `TOOLSCRIPT_BACKGROUND_PROMOTE_MS` below 90,000 ms to shorten the cutoff for local tests. Configure permission for the reader. A reader can return `{status:"working"}` or `{status:"exited",exitCode:23,output:"..."}`. The process owner must obtain the exit code from the child. A log message cannot verify it.

The command client in [command-watch.mjs](../demo/command-watch.mjs) provides `watchTask` and `waitForTask`. Only the delivery callback needs to reach a user or model. A terminal task remains readable. The client suppresses repeat delivery for that watch.

For commands started elsewhere, connect the observer to a source that offers poll delivery for `command.failed`. Use `watchFailures(sourceRequest, commandStatusReader(toolscriptRequest, serverKey), report)`. Both request functions return the JSON-RPC result or throw on error. Call the returned function at the interval in `nextPollMs` and checkpoint its cursor after success. The reference adapter uses UUID job IDs and log names of the form `<jobId>.log`. ToolScript reads the status through its ordinary `run_code` path. No event starts a shell command.

The program ends at its own `sandbox.timeoutSeconds`; the host then waits for the exit by itself, for at most 9 minutes from the receipt (`TOOLSCRIPT_BACKGROUND_WAIT_MS` shortens it). At the cap the result says the command is not finished and must not be started again. The report is the first block of the result and holds the exit code, the host's clock and the last 1,200 characters of output inside the untrusted wrapper. At most 8 commands are followed at once. Task handles live in the host process for ten minutes. The configured process owner supplies the status-reader contract. Other shell providers need an adapter. Cancellation stops the wait; terminating an already detached third-party process depends on its owner. The Events example uses polling on a separate connection, with in-memory deduplication of the last 512 event IDs. A production observer that needs crash-safe delivery must persist the checkpoint and make its reporting sink idempotent.
