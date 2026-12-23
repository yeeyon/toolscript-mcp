# A long task behind a 60-second tool limit (issue #384)

One run on one Windows laptop, by `bench/long-tasks.mjs`. It shows that a background task of the built-in Workspace
runs longer than a client that cuts a tool call at 60 s, and that a program can return only the failing lines.

## Command

```sh
npm run build
node bench/long-tasks.mjs          # these numbers, about 3 minutes
node bench/long-tasks.mjs --fast   # the same checks in about 15 s, a CI step
```

## Measured

2026-12-24, Windows 11 Pro 10.0.26300 x64, Node v24.23.0, toolscript-mcp 1.1.5 with `start_task` and `read_task`
of issue #384. The laptop was in use by other work.

| | |
|---|---|
| Time of the task | 150 s |
| Output of the task, stdout and stderr | 59,730 bytes, 782 lines |
| Returned by all `run_code` calls | 3,816 bytes |
| Failing lines returned | 6 of 6, each one time |
| Exit code returned | 3, one time |
| `run_code` calls | 5: one start and four waits |
| Longest call | 40.8 s |
| From the first call to the result | 153.7 s |
| Processes of the task that were left | 0 |
| Bytes of the programs that the client sent | 2,254 bytes |

The returned bytes are the whole text of each result: the value, the wrapper for untrusted content and the footer that
lists each nested call. The programs are not in that number. They are the last row.

The task began 2.9 s after the call that started it. The job helper of Windows starts with the first task. The
`ms` of `read_task` counts that wait: it was 152.2 s for a task that ran 150.0 s. An earlier run on the same day gave
156.6 s for `ms`.

## Method

- The script starts `dist/host/main.js` with a temp HOME, a temp config and a temp project. The config has one root with one
  background task, `build`, and one rule that allows `mcp__workspace__start_task`.
- The client of the script opens with `initialize` (protocol 2025-06-18) and declares no capability. So there are no MCP
  Tasks and no prompt. It fails a request at 60 s.
- The task is the same script. It writes the log of a made-up typecheck, build and test run in 120 parts over the time,
  starts a detached process that sleeps, and exits 3. It uses no CPU between the parts.
- The failing lines are two TypeScript errors and two `not ok` tests on stdout, and a `FAIL` line and an `npm error` line
  on stderr. Other lines hold the words `error` and `fails` too.
- After the end, the script reads the whole output one more time with `saveFile` and compares it byte for byte. That call is
  in no number above.
- The process check looks for the task and its detached process while the server still runs.

## The programs

The start:

```js
return await call("mcp__workspace__start_task", { task: "build" })
```

Each wait, until `status` is not `working`. Put the run of the start in place of `<run>`.

```js
const until = Date.now() + 40000
let s
do {
  await sleep(10000)
  s = await call("mcp__workspace__read_task", { run: "<run>" })
} while (s.status === "working" && Date.now() < until)
if (s.status === "working") return { status: s.status, seconds: Math.round(s.ms / 1000) }
const failures = s.output.split("\n").filter(l => /^(not ok |FAIL |npm error )|: error TS\d+:/.test(l))
return { status: s.status, exitCode: s.exitCode, ms: s.ms, timedOut: s.timedOut, truncated: s.stdoutTruncated || s.stderrTruncated, failures }
```

- A wait takes at most the window and one pause, so keep their sum under the limit of the client. A 45 s window with a 10 s
  pause gave a call of 51.5 s.
- Each poll adds a line to the footer of the result, so a short pause costs bytes. The end shows up to one pause late.
- The filter fits this log. A real project needs the pattern of its own test runner.

## Not measured

- No model ran. Nobody measured if a model writes these programs.
- No token count. Bytes are not tokens.
- No real client: not Claude Code, Codex, Cursor or the Claude desktop app. The 60 s limit is that of the script.
- No comparison with a shell tool or with MCP Tasks.
- No real build: the task sleeps and writes.
- No Linux or macOS run. The `--fast` step of CI covers them when it runs.
- One full run of the published script. It is not a spread.
