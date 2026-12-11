# Background command exit and MCP Events (#91)

The follow test runs the built ToolScript host over stdio against a local process owner that starts real Node child processes. A 7 s job exits with status 23 under a 5 s `sandbox.timeoutSeconds`. The Events observer test reports an externally started failure once after replay. The process owner and the reference client are local fixtures. No model provider participates.

| Observation | Result |
| --- | --- |
| Run limit | The program returned the receipt and ended at once. The host kept reading after the 5 s limit, so the 7 s job's exit still arrived. The wait is not part of the run limit. |
| Task while the job ran | The reference client read `working` twice with no result and no model callback. |
| Task after the exit | The process owner recorded one start and one exit. The task completed once, with a non-error result that starts with `Background command finished: FAILED, exit code 23, after <n> s.`, then the last output lines inside the untrusted wrapper and the reader to call for the rest. |
| Program past its own limit | A program that polled the reader itself until its 5 s limit, while the 7 s job ran on, got a completed, non-error task. The finished line came first, then a note that the program stopped at its time limit while ToolScript kept waiting, then the program's own text. |
| Repeated terminal reads | Two more reads returned byte-identical results. The reference client delivered one terminal report in total. |
| Model boundary | Zero report callbacks during the wait and zero MCP sampling requests. The callback is instrumented. Provider billing and other hosts' scheduling behavior were outside this test. |
| Wait cap, cancel, ninth command | At the cap (shortened to 2 s for the test) the task completes as not finished, with no read after it. A cancel stops the reads and leaves no result. A ninth concurrent command is not promoted and says so. |
| Independent command owner | A separate MCP client started one successful child and one failing child. No ToolScript task handle was available to the observer. |
| Failure subscription | The observer discovered `command.failed` and polled the source. Idle checks and the successful child produced no ToolScript calls. |
| Replay | Polling the old cursor delivered the same event ID again. The observer verified the exit through one ToolScript call and reported exit 23 once. |

## Reproduce

From the repository root with Node 22.13 or later:

```sh
npm ci
npm run build
node --test tests/mcp-tasks.e2e.mjs
```

## Use the prototype

Set `TOOLSCRIPT_TASKS=1` and `TOOLSCRIPT_BACKGROUND_SERVER=<key>` on the ToolScript host. The key selects a trusted local stdio server. On a modern request with the Tasks capability, a call to that server's `start_command` can return a receipt with a nonempty `backgroundOutputPath`. ToolScript promotes the run to a task and calls the same server's `read_command_output({backgroundOutputPath})` through the existing policy and path checks. Configure permission for the reader. A reader can return `{status:"working"}` or `{status:"exited",exitCode:23,output:"..."}`. The process owner must obtain the exit code from the child. A log message cannot verify it.

The command client in [command-watch.mjs](../demo/command-watch.mjs) provides `watchTask` and `waitForTask`. Only the delivery callback needs to reach a user or model. A terminal task remains readable. The client suppresses repeat delivery for that watch.

For commands started elsewhere, connect the observer to a source that offers poll delivery for `command.failed`. Use `watchFailures(sourceRequest, commandStatusReader(toolscriptRequest, serverKey), report)`. Both request functions return the JSON-RPC result or throw on error. Call the returned function at the interval in `nextPollMs` and checkpoint its cursor after success. The reference adapter uses UUID job IDs and log names of the form `<jobId>.log`. ToolScript reads the status through its ordinary `run_code` path. No event starts a shell command.

The program ends at its own `sandbox.timeoutSeconds`; the host then waits for the exit by itself, for at most 9 minutes from the receipt (`TOOLSCRIPT_BACKGROUND_WAIT_MS` shortens it). At the cap the result says the command is not finished and must not be started again. The report is the first block of the result and holds the exit code, the host's clock and the last 1,200 characters of output inside the untrusted wrapper. At most 8 commands are followed at once. Task handles live in the host process for ten minutes. The configured process owner supplies the status-reader contract. Other shell providers need an adapter. Cancellation stops the wait; terminating an already detached third-party process depends on its owner. The Events example uses polling on a separate connection, with in-memory deduplication of the last 512 event IDs. A production observer that needs crash-safe delivery must persist the checkpoint and make its reporting sink idempotent.
