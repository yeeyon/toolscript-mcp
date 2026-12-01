# Bench results: ToolScript 1.1.0 and Droid native Script

## Result and scope

This test compares two ways to call the same MCP tools from one Droid session.
It measures execution, not model quality, billed tokens, or cost.

ToolScript has lower latency on the multi-call tasks in this installation.
Native Script has lower latency for one small call.
Both paths produce the same correct answers.

The raw-MCP control reverses the result: direct MCP is faster without the Droid dispatcher.
The large gap does not prove that ToolScript runs JavaScript or MCP servers faster.
It is evidence of integration overhead in this session, not a universal speed claim.

## Setup

- Date: 2026-12-01.
- System: Windows build 10.0.26320, 12 CPUs, 15 GB memory.
- Node: 24.19.0. Droid: 1.24.0.
- Package: published [ToolScript MCP v1.1.0](https://github.com/yeeyon/toolscript-mcp/releases/tag/v1.1.0), not a build of current main.
- Fixture: the package's unmodified `demo/server.mjs` and `demo/data.mjs`.
- Data: 40 fixed, invented pull requests. No account, network, or real MCP data.
- Direct arm: native Droid `Script` calls the demo tools.
- ToolScript arm: the same outer `Script` calls `run_code`, which calls the same demo tools.
- Each arm has a separate stdio demo process with the same data.
- ToolScript allows only `list_pull_requests` and `get_pull_request`.
- The original run uses the existing user HOME. It does not isolate learned shapes or logs.

Both arms run the exact same [workload function](droid-20261201/workload.mjs).
The direct adapter parses MCP text as JSON. ToolScript supplies the decoded value through `call()`.

## Controls

- One timed arm runs at a time. The first arm alternates within each task.
- Each task has two warmups per arm, then ten measured runs per arm.
- Parallel tasks request eight calls at once. Equivalent effective concurrency is not proven.
- Both arms use identical inputs, downstream call counts, and decoded JSON character counts.
- Expected answers come separately from the original fixture data.
- The pagination answer also matches the published `OPEN_BY_AUTHOR` example.
- The 100-call task runs first on each newly registered connection, before warmups.

The four tasks are:

1. Get one pull request.
2. Count open pull requests by author through six sequential pages of five records.
3. Get all 40 pull requests in batches of eight, then compute counts and a number sum.
4. Get 100 records in batches of eight. Requests cycle through the same 40 records.

The last task tests dispatch overhead, not 100 unique records.

## Warm execution

The timer runs inside the common outer Droid Script.
Native timing includes MCP dispatch and JSON parse.
ToolScript timing includes the `run_code` round trip, its sandbox process, serialization, and trace.

Excluded from both timings:

- Model generation.
- Tool discovery and schema load.
- Initial MCP connection.
- Outer Script startup.

| Task | Native median, ms | ToolScript median, ms | Native maximum, ms | ToolScript maximum, ms |
|---|---:|---:|---:|---:|
| One read | 298.5 | 324.0 | 308 | 376 |
| Six sequential pages | 1957.5 | 425.5 | 2027 | 538 |
| 40 reads, batches of eight | 15482.5 | 475.5 | 17684 | 585 |
| 100 reads, batches of eight | 57814.5 | 718.0 | 64707 | 982 |

All 80 measured runs, 16 warmups, and two first-request checks pass: **98/98**.

The first 100-call request takes 29.374 seconds through native Script and 0.688 seconds through ToolScript.
The connections already exist, so this is not a cold-start result.

The native medians increase during the long session.
Workload blocks run in a fixed order, with alternate arm order inside each block.
There is no CPU or system-load isolation.

## Output size

The intermediate JSON size is identical for both arms.
It counts decoded result characters, not wire bytes or tokens.

| Task | Intermediate JSON chars, both | Formatted return chars, both | ToolScript response chars |
|---|---:|---:|---:|
| One read | 186 | 311 | 486 |
| Six sequential pages | 5059 | 316 | 1366 |
| 40 reads | 7380 | 318 | 519 |
| 100 reads | 18434 | 326 | 531 |

The formatted return includes the answer and benchmark counters.
Its native size is computed with `JSON.stringify(value, null, 2)`.
The native program does not print each raw result.
ToolScript adds its default trace and footer.

Both programs can keep intermediate records out of model context.
ToolScript does not reduce the final character count in this test.

The outer Script captures the ToolScript responses.
These boundary sizes do not measure actual model context or billed tokens.
Prompt, discovery, reasoning, and monetary costs are not measured.

## Fresh-process raw-MCP control

A separate local stdio client starts a fresh Node server for each sample.
The timer includes process start, initialization, and the first task.
There are four samples per arm and task, with alternate arm order.
All **16/16** pass.

This control bypasses Droid dispatch.
It is not full Droid startup or agent latency.
ToolScript uses its installed Node entry point, without the Windows `cmd` shim.

| Task | Direct MCP median cold total, ms | ToolScript median cold total, ms |
|---|---:|---:|
| One read | 66.9 | 364.8 |
| 100 reads | 67.5 | 554.2 |

Direct MCP is faster in this control.
The main result is consistent with per-call integration overhead that a single ToolScript call avoids.
It does not identify the component responsible for that overhead.

The first control attempt rejects the valid MCP field `isError: false` because of a harness assertion.
The assertion changes to reject only `true`.
The full control suite then passes. There is no product error.

## Eight-call diagnostic

One additional batch requests eight calls at once.

| Path | Outer elapsed, ms | First completion, ms | Last completion, ms |
|---|---:|---:|---:|
| Native Script | 5389 | 2942 | 5389 |
| ToolScript | 794 | Not measured at outer boundary | 794 |

Inside the ToolScript program, all eight calls complete within 12 ms.
The native callbacks start within 1 ms of each other.
Completion timestamps do not prove where a queue exists.

## Limits

- One machine, one Droid session, one package version, one fixture, and two tool definitions.
- Hand-written programs, not autonomous model tasks.
- No fresh HOME for the original run.
- No measured protocol negotiation transcript for the main comparison.
- No network-heavy tools, native file tools, Factory connectors, or memory profile.
- No proof that actual concurrency matches across the two integrations.
- No security-equivalence claim. Nested ToolScript policy differs from native per-tool permissions and hooks.
- No billed-token or cost comparison.
- Ten samples do not establish production tail latency. The nearest-rank p95 is the maximum.
- Session/load drift can affect the size of the measured gap.

Use these results as one installation's execution measurements.
Do not generalize them as an “80x faster” product claim or as token savings.

## Evidence and repeat procedure

- [Warm samples and expected answers](droid-20261201/warm-results.json).
- [Cold-process samples](droid-20261201/cold-process-results.json).
- [Dispatch timestamps](droid-20261201/dispatch-diagnostic.json).
- [Shared workload](droid-20261201/workload.mjs).
- [Archive verifier](droid-20261201/verify.mjs).

Run `node bench/droid-20261201/verify.mjs` from the repository root.
The verifier recomputes fixture answers, payload sizes, sample counts, and summary statistics.
It checks the archive without a model, an MCP connection, or a paid run.

To repeat the live comparison:

1. Install `toolscript-mcp@1.1.0` in a separate folder.
2. Register its demo directly with Droid as `ptc_bench_source`.
3. Create a separate ToolScript config with that same demo as `demo`.
4. Allow only the demo's two read-only tools.
5. Register that ToolScript instance as `ptc_bench_toolscript`.
6. Load both direct tools and ToolScript `run_code`.
7. Use the shared workload with a direct adapter that parses MCP text as JSON.
8. Send the exact same function source to `run_code`, with ToolScript's `call` adapter.
9. Apply the warmup counts and alternate order above.
10. Check every answer and call count before recording a successful sample.
11. Measure fresh-process raw-MCP starts separately from the live Droid run.
12. Remove the two temporary registrations.

The archived verifier does not reproduce the live Droid timing.
The original cold-process launcher is not included because it has machine-specific installation paths.
No user MCP configuration or local installation path is included in this archive.
