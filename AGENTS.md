# toolscript-mcp

A standalone MCP server, version 1.1.6: the model writes one JavaScript program that calls the tools of other MCP
servers in a sandbox, and only the return value goes back into the context. It is derived from the MIT project
claude-code-mode (see `NOTICE`). The server lists `run_code` and `search_tools`, and on a 2026-07-28 connection of a process
with Skills on also `add_hint` (`listedFor` in `src/core/tools.ts`; `SERVED` stays the two tools of a legacy connection).

## Layout
- `src/core/` holds the pure helpers, with no Node modules and no host types: `protocol.ts` (runner protocol,
  results, kept results for recall, search, model-facing text), `hints.ts` (hint files and matching), `functions.ts`
  (saved functions: the file format, `functionsOf`, the one set of functions that the run, `search_tools` and the skills all take, `mentionsLib` and `usedFunctions`, the failure nudge, and the front matter line `skill: off`: `SavedFunction.skill`, `SKILL_REASON`, `parseFunctionWhy` (the file as a function or the reason it is not one); such a function runs and `search_tools` lists it, and no skill, `more-hints` entry or export is made for it), `paths.ts` (folders and guarded ones), `tools.ts` (the tool table and `SERVED`), `config.ts`
  (config parse, `${VAR}` expansion, config location, self-loop guard, the Claude Code bridges), `catalog.ts`
  (downstream tools, the `search_tools` result, argument specs from input schemas, exact alias targets), `policy.ts` (the allow, deny and
  ask rules: the decision before a run, the check of each call and the refusal texts), `mux.ts` (the router of one
  child process that several sessions share, pure; it speaks the legacy era or the 2026-07-28 era to its child, fixed once, and `muxmodern.ts`
  holds the parts of the modern era: the discover test, the `_meta` size, the stream stamp and the `requestState` set. The legacy effects are
  those of 1.0.5, kept in `tests/fixtures/mux-1.0.5.ts` and compared by `tests/mux-diff.test.ts`), `share.ts` (the class of a stdio server when sharing is on and the
  text of its share key), `broker.ts` (the wire of the broker: limits, endpoint name, the mutual
  proof of the key, the entry, `PATH` resolve), `handover.ts` (the name of an OAuth handover file, `isHandoverName`, the chain rule `followChain` with its caps), `lock.ts` (the content of the OAuth refresh lock file, its parse and
  the stale decision, and the reason text of a silent token endpoint), `spawn.ts` (the reason text of a stdio command that cannot start: the command only, never an argument or a variable), `serial.ts` (the calls of one tool that a program awaited one after another, for the footer
  note on `Promise.all`), `workspace.ts` (the built-in Workspace, issue #144: the tool table with a class for each
  tool, the limits, the check of a path text, globs, exclusions, the refusal of a root, the binding of a session to its
  root, the input of each tool, with `mode` of `search`: `matches`, `files`, `count`, and its `regex` argument, the application of edits and the
  unified diff) and `task.ts` (its named tasks: the
  shape of a task, the checks of its text, the variable list, `argumentLine` (the command-line text of Windows), the
  texts of the cap and of an unknown task), `taskjob.ts` (the reports of the task helpers, the decision from them, the
  frames and the environment block), `roots.ts` (issue #150: `fileUriPath`, the path of a client root URI, and
  `narrowRoot`, the root that client roots narrow to, never wider than the bound root) and `ignore.ts` (the parse of a
  `.gitignore` and the test of a path, for `list` and `search` only; a `.gitignore` below the root hides names below
  its folder, with git's precedence: `decide` says what one file decides, and the walk of `provider.ts` reads the file
  of each folder it enters. `provider.ts` reads `.git/info/exclude` of the root with the same parser, as the lowest layer), `childenv.ts` (the variables that a stdio child inherits: the
  list of the first SDK, as our own constant) and `issuer.ts` (the texts of the two issuer checks of a login). An allow
  rule allows a tool of the exec class (`run_task`, `start_task`) only when its match is the exact name. An allow rule allows a tool
  of a bridge or a change tool of Workspace only when its match starts with `mcp__<key>__` (`needs` and `counts` in
  `policy.ts`). `policy.ts` takes one `Guards` value: the bridges, and whether the built-in Workspace is on, so that
  its read tools run with no rule and its change and exec tools ask. `runlog.ts` also holds the applied changes of a
  run and their text. `virtual.ts` (issue #203, `docs/adr/0203-virtual-mcp.md`) holds the views (`viewtools.ts`: the saved functions that a view offers as tools, `tools` of a view, read one time at the start; `src/host/viewtools.ts` loads them and checks the arguments): `inView`, the one decision of what a view holds,
  `narrowConfig`, which `main.ts` applies one time so that no reader of the config sees another server, `inViewTool` (the tool globs of a view),
  which `narrowDownstream` of `src/host/downstream.ts` applies to every tool list, and `functionsInView`, which the three
  readers of the saved functions apply (`run.ts`, `server.ts`, `skills.ts`). `loadViewConfig` of `src/host/start.ts` is where
  the server, `doctor`, `tools`, `login`, `run` and `functions try` apply a view. `parseVirtual` in `config.ts` reads the section. `virtualcommand.ts` holds the pure parts of `virtual list|check` (the view that a client entry selects, the warnings, the lines). Tests: `tests/virtual.test.ts`,
  `tests/virtual.e2e.mjs` (with `tests/virtual-server.mjs`). `doctor.ts` holds the line shape of `toolscript-mcp doctor` and the pure parts of its
  checks, such as `hiddenBy` (one glob covers another). `skills.ts` (issue #92, S1) is the pure mapping from hint files and saved
  functions to skill entries (`skillsOf`): which hint files apply, the name, the fixed description and the `SKILL.md` text of each
  skill, and the caps (8 skills, 1,000 characters of names and descriptions, `more-hints`). It reads no file and serves nothing. `usageHints` (the hint section of a `search_tools` result, with `USAGE_LINE`, the caps 1,200 and 4,000 and `usageCutLine`) is the same rule of `applies`, for the tools that a result shows (`catalog.ts` decides them in `rankedBlocks`, the one function of the full blocks). Each saved function that
  has an `ownDescription` is a skill of its own (kebab-case name, the person's description, a call block), listed before the hint skills; the others are entries of
  `more-hints`. A function with `skill: off` is in none of them and counts toward no cap. `functionSkills` says where each went, for `doctor`. `proposal.ts` (pure) holds the hint proposals: `checkProposal` (the checks of `add_hint`), `pendingText`, `inspectPending` (a proposal file read back as untrusted), `planApprove`, `pendingLine` (the `doctor` line) and the fixed texts. `functionstry.ts` (pure) holds `functions check|try`: `explainDraft` (a draft with the reason, through `parseFunctionWhy`), `toolsNamed`, `buildsNames`, `checkLines`, `argsFrom`, `tryProgram`, `writeTools` (the tools that are not marked read-only), `takenBy`, `withoutFooter` and `resultLines`. `skillsexport.ts` (slice 3, pure) holds `skills export`: `exportSet` (the function skills as local folders `toolscript-<name>`, pointer text, 8 and 1,000 characters), the manifest (`parseManifest`, read as untrusted, `manifestText`), the plan (`planExport`, `planRemove`, `Disk`, `Action`) and the drift of `doctor` (`driftOf`). A list with no function is the text of 1.1.0 (`tests/fixtures/skills-1.1.0.ts`).
  `guard.ts` holds the guard of the folders in `guardedDirs` at each nested call: the walk of the arguments, the
  markers, the path candidates and the compare. It takes `realpath` as a parameter. `toml.ts` (the strict reader of the `[mcp_servers]` tables of a Codex `config.toml`, for `init`) and `codex.ts` (the map of a Codex server to an entry, policy rules and notes) hold the Codex import of `init`, which `src/host/codex.ts` reads for (the Codex CLI first, then `config.toml`, cwd the home folder). `commands.ts` holds the commands
  that the CLI prints for a person or an agent to run: the allowlist of names and paths (`PLAIN_NAME`, `PLAIN_PATH`),
  the label lines, and the plan and lines of `toolscript-mcp allow`. `onboard.ts` (issue #216, P0) holds the pure parts of `toolscript-mcp onboard`: the shape check of the checkpoint (`~/.toolscript-mcp/onboard.json`, at most 4 KiB, read as untrusted), `advance` (a state never lowers), the marker line (`// toolscript-onboard <id>`, `hasMarker`), `verifyRuns` (ready only for a run with the stamp of the attempt, ended `done`, every call of the server ok, no unreadable or future line after it) and `planOnboard`. Imports between them use `.ts` extensions.
- `src/host/` holds the host code, which runs in Node. `tsconfig.host.json` checks its types. `scripts/build.mjs`
  bundles it with the SDK into `dist/host/main.js`, the file that the package runs, and the broker of the shared servers into
  `dist/host/broker.js`, which the host starts on demand (no SDK in it).
  - `main.ts`: the `toolscript-mcp` command. It reads the config, starts the server and closes the children.
  - `brokerlink.ts`: the host side of sharing (issue #63): `entryOf` (the entry of a server with its `PATH` resolved),
    `openLink` (find or start the broker, the mutual proof of the key, the entry) and `BrokerTransport`, an SDK
    `Transport` over one connection. `downstream.ts` uses it for a shared or per-folder server when sharing is on. A
    broker that cannot be reached fails the link with a reason (decision 024): it starts no direct child. A peer that closes before it sends one line is a broker that was killed a moment ago: `openLink` dials again on the same 10 s clock (one start of a broker for the whole link), and a silent or wrong peer is never taken for a dead one.
    `brokerwire.ts` holds the key file, the build id (SHA-256 of `broker.js`) and the endpoint name.
  - `broker.ts`: the broker process, built from `brokermain.ts` into `dist/host/broker.js`, a second bundle with Node
    built-ins and `cross-spawn` only. One router (`src/core/mux.ts`) and one child for each share key. The listen is the
    lock. A socket file that refuses a connect is removed only after the same file has refused for `guardMs` (1 s), because
    a broker between its bind and its listen refuses too (issue #133). `TOOLSCRIPT_BROKER_IDLE_MS` (at least 1000) shortens the 10-minute idle time, for tests and the bench. Log:
    `~/.toolscript-mcp/broker/broker.log`, lifecycle lines only. Frames of the broker to a host start with `MARK`
    (`src/core/broker.ts`), so no server line passes as one (`WIRE` 2). Child stderr goes to the hosts as `stderr`
    frames (rate, backlog and tail limits in `src/core/broker.ts`), never to the log. The caps `LINKS_MAX`,
    `CHILDREN_MAX` and `UNSENT_MAX` are options of `startBroker`, which tests make small. A stale recovery lock is
    broken by rename (`takeLock`), and a socket left by a kill is linked back or swept at the next start. `doctor`
    names the way out for a taken name and reads the Windows access rules of the broker folder (never the server).
    `scripts/broker-proc.mjs` is how `scripts/start-time.mjs` checks a pid before it ends the broker.
  - `server.ts`: `createHost` makes the state of the process one time (the kept results, the `saveFile` folder, the learned shapes, the
    policy and the runs in flight) and gives `make(era)`, a factory of `HostServer` instances (a v2 `Server`, built in `sdk/server.ts`),
    each with a handler for each tool in `SERVED`, the approval prompt (elicitation, legacy era only) and the policy read again at each
    run (a looser one waits for the person or a restart). With `TOOLSCRIPT_TASKS=auto`, a command owner makes a slow command
    an MCP Task (issues #91 and #384): the configured server (`COMMAND_PAIR`) or, with no
    `TOOLSCRIPT_BACKGROUND_SERVER`, the Workspace (`TASK_PAIR`, `workspaceFollow` in `main.ts`), whose own untrusted results
    do not stop the follow and whose `tasks/cancel` ends the task's tree. `main.ts` stops the runs at shutdown. `createServer` is one legacy instance. `Context.hints` is a thunk over `readHintFiles` (home and the package `hints/` folder): `searchResult` calls it only for a result that can show a hint, so the overview and a result with no match read no file.
    `serve.ts` (issue #154, PR 13): with `TOOLSCRIPT_PROTOCOL=auto`, `serveStdio` calls the factory for a `server/discover` probe and
    again for the connection, so the factory only builds an instance (no file, child, log line or timer). A modern instance asks by
    `input_required` (issue #154, P3-1): the approval stage that would push a prompt throws `NeedsInput`, and the `tools/call` handler
    answers with the prompt and a state sealed by the sealer of the process (`workspace/rootsstate.ts`, kind `approval`: HMAC-SHA256, a key
    made at process start, used once, 600 s). `src/core/state.ts` holds its fields (the stage, the round, and three hashes: the call's
    arguments, the sorted asked tools, the policy) and the answer of the client. Only a request whose own envelope declares elicitation is
    asked. Its Workspace follows the roots of its client: the first call returns `input_required` with a roots request and a sealed state
    of kind `roots`, the retry settles the list (`workspace/rootsround.ts`, issue #154, P3-2). A client that declares no `roots`, when
    no roots request was sent, settles an empty list: the bound root, as on legacy. With `legacy`, one legacy
    instance on a stdio transport, which pushes its prompt.
  - `inline.ts`: the tools shown before a search (1.1.7, `docs/show-tools.md`). The decision is `inlineCatalog` in `catalog.ts`
    (pure): all tools that can show when their blocks are at most 3,000 characters ("These are all n" only with nothing left out,
    and "of the servers that were connected at the start" when one was not, else "except for these k of n"), else the tools with a matching learned shape, newest change of a shape first; hints after
    them (1,500). Fixed lines say that the descriptions are the servers' text and that saved functions exist. Invisible
    characters are removed from descriptions and notes (`clean` of `skills.ts`), a tool whose call would change is left out,
    the text is well formed, rendering stops at the budget and a schema of
    over 2,000 values is never rendered. The Workspace tools count in n from the config
    (`workspaceNames`) and never show. `doctor` reports a cold start: a lazy server with a stored list is asleep. `inlineClient` gates by `clientInfo.name`:
    `claude-code` gets the server instructions (at most 4,096 characters, `instructionsFor` of `sdk/server.ts`, at
    `initialize` and `server/discover`), `codex-mcp-client` the `run_code` description (`inlineDescription`); any other
    client gets no new byte. Computed one time for each process. `TOOLSCRIPT_INLINE=0` turns it off; `doctor` has the
    `inline` line. Tests: `tests/inline.test.ts`, `tests/inline.e2e.mjs` (with `tests/inline-server.mjs`).
  - `run.ts`: one `run_code` call: the check before a run, the policy, the sandbox, the nested calls, saveFile,
    readFile (with `"base64"`, the bytes of a file in `written`, hash-checked, issue #287), recall and the result.
    A file of `saveFile` is the state between programs (issue #90): `SavedFiles` in `protocol.ts` holds the names, sizes
    and caps of the session (`reserveSave` counts a write before it starts), writes of one name in any case run in order
    (`inTurn`), a read waits for no write, a write not started when its run is over is dropped, and `savedLine` is the
    footer line, with no name after untrusted content. Tests: `tests/session-state.test.ts`, `tests/session-restart.e2e.mjs`.
    `sessionKept` picks a random first number for each client session. A restart discards all results (issue #90).
    Only a program that names `lib.<name>` reads the function folder (`readFunctions` of `skills.ts`); the check
    reads the program and the code of each used function alike (`Source`), and the sandbox gets the used functions only. A function grants nothing.
    The run log line has `functions`. `progress.ts` (issue #91) counts numeric updates across the nested calls of a single
    `run_code` request with a progress token. The host closes it on the first reply, including a task handle.
  - `downstream.ts`: `serverFetch` keeps an idle `https:` socket 30 s, `http:` as fetch does (`keptPool`, made of the class of fetch's own pool; a request is never sent again; `tests/http-keep-alive.test.ts`). It
    connects to the servers of the config in parallel. A failed or closed server connects again on
    next use, at most 3 times in 60 s.
  - `oauth.ts`: the token store under `~/.toolscript-mcp/oauth/` and the SDK OAuth provider over it, in login mode
    or in the mode of the running server, which never starts a login. When the store refuses the save of a rotated refresh
    token (Windows: another program holds the store open), the holder writes the new tokens to a handover file
    (`<store file>.<16 hex of SHA-256 of the used refresh token>.next`, 0600, exclusive, under the lock). Every reader that
    decides on tokens (`current`, `renew`, `rotated`, the save condition) takes the end of the chain from the store
    through those files (`chainOf`, `counting`; `readHandover` reads a file as untrusted), and the next save that works
    (`fold` of `updateStore`: a refresh or a login) removes them (`sweepHandovers`, which also removes old temp files of that store's writes and keeps the file named for the token the
    store now holds). `regularfile.ts` is `readRegular`, the capped no-link UTF-8 reader of untrusted files, shared by the hint
    proposals and the handover files.
  - `sigv4.ts`: the AWS SigV4 signing of an HTTP entry with `"sigv4"` (issue #135), with `node:crypto`. The credentials
    come from `aws configure export-credentials --profile <name>` and stay in memory until 5 minutes before they expire.
  - `oauthlock.ts`: the lock file of one OAuth refresh (`<store>.lock`), taken in `renew` of `oauth.ts`: the create
    with `wx`, the wait, the takeover of a stale lock through a claim file, and the removal.
  - `login.ts`: `toolscript-mcp login <server>`: the callback listener, the browser and the token exchange.
  - `launch.ts`: starts the runner with the sandbox layers of each OS, the host kill timer and the exchange dir.
  - `diagnose.ts`: `toolscript-mcp tools <server>` (connects to one server and prints each tool with its hint and
    policy decision, then the `allow` commands) and `toolscript-mcp runs` (reads the run log and gives the next step
    for each problem). With `runs --by server|tool|day`, `runsSummary` in `src/core/runlog.ts` summarizes both log files. `runs --json` uses the same selection and numeric summaries on stderr.
    It shares the run selection, warnings and exit status of the detailed report.
  - `gain.ts`, `gainstore.ts`, `runlog.ts` and `src/core/gain.ts` (issue #359): `toolscript-mcp gain [--daily|--weekly|--monthly|--graph] [--server <key>] [--json] [--reset [--yes]]` and the saved history `~/.toolscript-mcp/learned/gain.json` (`gainFile` in `paths.ts`): `{"version":1,"folded":<run id|null>,"resetAt":<ISO|null>,"rows":[{"day","servers","runs","skipped","downstreamBytes","returnedBytes"}]}`, counts only. `appendRunLog` (`runlog.ts`) folds `runs.1.jsonl`, the file that the rotation's rename overwrites, into the rows under the lock `gain.lock` beside the run log (`gainLockName`, `takeLock`, 2 s, stale 10 s; not in `learned/`, so a log with no old file makes no folder) just before the rename, and at no other time; `folded` is the id of the last run of the folded file, with `foldedFirst` (its first run) and `foldedBytes` (the bytes read) as a checkpoint: a later fold of the same file takes only the bytes after it (`unfolded` in `runlog.ts`, also used by the reader), so a file counts once (a crash between the write and the rename, a failed rename, or a late line in the file never folds a part twice). A run line is never written again, so a run is never counted twice; a writer that stalls across more than one whole rotation of the run log can leave its run out of the gain count. Every write of the history, also each retry of a blocked one, checks `holdsLock` first (`lockGuard`); a lost lock aborts the write and skips the rename. A busy lock means no rotation this time, an unreadable or newer history or a file over 16 MiB means a rotation with no fold and one stderr line. `gain` reads `gain.json`, `runs.1.jsonl` (unless `folded` is its last run) and `runs.jsonl`, takes no lock and reads again (at most 3 times) when `folded` or `resetAt` changed in between. `gainRows` in `src/core/gain.ts` is the one rule of what a run counts as (fold and reader), it takes the day function as a parameter, and `localDay` in `gainstore.ts` is the one local day function (never UTC, never a step of 24 hours: `shiftDay` is date arithmetic). `parseGain` reads the file as untrusted (2 MiB, server keys by the config rule, caps of 8 servers for a run and 16 sets for a day). `TOOLSCRIPT_GAIN_DAYS` (1 to 730, default 90) is an environment variable, never a config key. `--reset` writes `resetAt` and empties the rows under the same lock and never touches the run log. The views (slice 2) are pure in `src/core/gainviews.ts`: `weekStart` (Monday, a calendar step), `bucketKey`, `bucketsOf` (only buckets with a measured run; a bucket's tokens and percent come from its own bytes), `rowsOfServer` (`--server`: a run that called two servers counts for both), `tableViewLines`, `graphViewLines` (30 days of the window, 40 `#` at most, ASCII, under 80 characters) and `viewJson` (`view`, `dayZone`, `server`, `buckets`; `version` stays 1 until #358 is released). The table padding is `tableLines` in `runlog.ts`, shared with `runs`. One view at a time, `--graph` has no `--json`, `--reset` takes no view flag or `--server`: exit 2. Tests: `tests/gain-views.test.ts`, `tests/gain-history.test.ts` (pure), `tests/gain-history-fs.test.ts` (temp HOME), `tests/gain-history-proc.test.ts` with `tests/gain-history-child.ts` (two processes, and the zones through `TZ` in the child's environment).
  - `allow.ts`: `toolscript-mcp allow <tool>...`, a dry run that prints its `--apply` command, or with `--apply` the
    write of the policy. `configfile.ts` writes the config for init and allow: a 0600 temp file, then a rename.
  - `filesclean.ts` (with `src/core/filesclean.ts`): removes the `saveFile` folders under `files/` that no session used for 7 days (one pass 20 minutes after a server start) and touches the folder of its own process; only `main.ts` starts it; `TOOLSCRIPT_FILES_KEEP=1` turns the pass off. Tests: `tests/files-clean.test.ts`, `tests/files-clean-fs.test.ts` (temp HOME).
  - `shapes.ts`: the learned result shapes in `~/.toolscript-mcp/learned/shapes.json` (`shapesFile` in `paths.ts`).
    `loadShapes` reads the file at start as untrusted (`parseShapes`, `isLearnedShape` in `protocol.ts`), and
    `saveShapes` merges a run's shapes in with the same temp file and rename. `shownShapes` in `catalog.ts` shows a
    stored shape only when the hash of the tool's `inputSchema` matches. `run.ts` saves after a run that read no
    untrusted content.
  - `childtransport.ts`: the stdio transport of every direct stdio server, lazy or not: it counts open requests, tells the host of each message, and
    stops the child as the broker does (end stdin, wait 2 s, end the tree). A stdout line that is no MCP message is skipped and logged one time for each server. `toolscache.ts`: the display-only tool lists in
    `~/.toolscript-mcp/learned/tools.json` (`toolsFile` in `paths.ts`; `parseToolsCache` and `isLazy` in `src/core/lazy.ts`).
    `downstream.ts` holds the `asleep` state, the wake and the idle clock. `TOOLSCRIPT_LAZY=0` turns every lazy start off, and
    `TOOLSCRIPT_LAZY_IDLE_MS` (at least 1000) shortens the idle time for tests and the bench.
    `TOOLSCRIPT_STATELESS_SERVERS` restricts idle stops to declared direct children (`parseIdlePlan` in `config.ts`).
    The list does not enable lazy startup. A live tool or task capability can veto a stop. See `docs/sharing.md`.
  - `childguard.ts`: the child guard, so a stdio child never outlives a host or a broker that was killed with no cleanup:
    `createGuard` (outside Windows one `/bin/sh` watchdog that reads `+<pgid>` and `-<pgid>` lines and, at EOF, ends the groups
    still listed; on Windows, only with `TOOLSCRIPT_CHILD_GUARD=1`, `runtime/child-guard.cs` compiled one time with the
    csc.exe of .NET Framework 4 into `~/.toolscript-mcp/guard`, a Job Object that Windows closes with the host). `ChildTransport`
    and the broker list each child in it. A guard that cannot start logs one line and never fails a server. The pure parts
    (switch, lines, watchdog text, texts) are in `src/core/childguard.ts`. Tests: `tests/childguard.test.ts` and the guard
    case of `tests/lazy.e2e.mjs`.
  - `onboard.ts`: `toolscript-mcp onboard`, `onboard verify` and `onboard reset` (issue #216, P0). It writes only the checkpoint (a 0600 temp file and a rename through `writeConfig`; the first write is an exclusive create, so concurrent runs share one attempt) and, for a moment, its lock file `onboard.json.lock` with its `.claim` files (`takeLock`; a bad checkpoint is replaced atomically, and a state is advanced, only under it, so a run never lowers a state that another wrote) and prints ready commands of existing commands. Detection reuses the readers of `init` (`readClient`, `projectFolders`) and starts no server. A configured checkpoint stores hashes of the config text and launch entry. Verification rechecks both. `pendingAttempt` is read one time at the start of the server (`HostHooks.attempt`), and `runCode` writes it on the run-log line of a program that holds the marker line. Tests: `tests/onboard.test.ts`, `tests/onboard.e2e.mjs`; `bench/onboard-smoke.mjs` spends money and has a `--dry-run`.
  - `onboardtasks.ts`: `toolscript-mcp onboard tasks` (issue #384), a dry run that reads `package.json`, `.sln` and `.slnx`
    files below the current folder and prints them as proposed Workspace tasks with a plan hash. The dry run writes nothing and
    starts nothing. `--apply --take <names> --plan <hash>` writes the taken tasks into `workspace.roots` through `writeConfig`
    (mode kept), under the lock `<config>.lock` and after a compare of the file. The root rules are `bindStep` on the config
    as it would be. The plan hash holds the `basis` of `survey`: all of the config that decides what the dry run says. A
    second apply with the same plan passes only when the entry it differs by has tasks of that plan. The pure parts (the choice, the names, the reasons, the lines, the text of the hash, the entry, the pins
    of an old version) are in `src/core/onboardtasks.ts`; a candidate passes `taskProblem` of `config.ts`. Tests:
    `tests/onboard-tasks.test.ts`, `tests/onboard-apply.test.ts` and cases 8 to 10 of `tests/onboard.e2e.mjs`.
  - `doctor.ts`: `toolscript-mcp doctor`, one pass over the whole setup (with a `skills` line: `on` with the number and names of the skills of
    S1 for the servers of the config, or `off` with the reason; `skillsFindings` in `src/core/doctor.ts`). Its checks are a table of small async
    functions in print order. It reuses the connect path of `tools`, the run-log reader of `runs` and the launch of
    `run_code` for a run of `return 1`. Its `functions` line (`functionsFindings`, after `skills-export`) shows only when the function folder holds a
    `*.md` file, and reads only the function folder and the manifest of `skills export`.
  - `skillsexport.ts`: `toolscript-mcp skills export|remove`: reads the function folder and `~/.toolscript-mcp/skills-export.json` only (no config, no client file, no server), a dry run unless `--apply`. It writes only `<target>/toolscript-<name>/SKILL.md`, the empty folder of a removed skill (`rmdir`, never recursive) and the manifest, and only a file whose SHA-256 the manifest holds. Creates are exclusive (`wx`), updates a temp file and rename after the hash check, one lock file guards the manifest. The running server never calls it. Tests: `tests/skills-export.test.ts`, `tests/skills-export-fs.test.ts` (temp HOME and target only), `tests/skills-export.e2e.mjs`.
  - `hintpending.ts` and `hints.ts`: hint proposals. Once approved, a hint file also shows in `search_tools` at the next search (`readHintFiles` of `skills.ts`, read at each search that can show a hint, and after a run with a failed call to a server; `server.ts` hands `searchResult` the reader as a thunk, so the overview and a result with no match read nothing). `proposeHint` (the handler of `add_hint`, only on a modern instance with `HostHooks.proposals`) writes only `~/.toolscript-mcp/hints/pending/<name>--<id>.md` (0600 temp file and exclusive link, folder 0700), starts, wakes and waits for no server, and takes no lock. `readRegular` is the capped reader for untrusted files. `hints.ts` is `toolscript-mcp hints list|approve [--as <name>] [--replace <n>:<hash>]|discard [--apply]` (`planApprove` with `replace` puts the bullet in place of bullet n through `replaceInFile`; `conflictBullets` is the may-conflict list of the dry run): it reads `pending/`, and for an approval the hint files of the person and the bundled ones (`reachingFiles`: the file that already reaches the server is the target, else `<server>.md`), a dry run unless `--apply`, one lock file (`hintsLockFile`) for `--apply`. Tests: `tests/proposal.test.ts`, `tests/proposal-fs.test.ts` (child: `tests/hints-child.ts`), `tests/hints.e2e.mjs`.
  - `oneshot.ts` and `runcommand.ts` (pure parts in `src/core/runcommand.ts`): `toolscript-mcp run <file.js>|--fn <name>` runs a program or a saved function with no client. `oneshot.ts` is the gate that it shares with `functions try`: `readGiven`, `planOne` (literal tools, built names, servers, before any connect) and `runOne` (connects only those, no login, no person to ask, read-only tools unless `writes`, then `runCode`). `run` also refuses an `ask` or `deny` tool before any server connects, with the `allow` command, writes one run-log line, saves no shape (`keepShapes`), takes `--timeout` as the run's `sandbox.timeoutSeconds`, and writes only the result to stdout (the exact block `writeResult` of `main.ts`, which `tests/code.check.mjs` allows). Tests: `tests/run-command.test.ts`, `tests/run-command.e2e.mjs`.
  - `virtualcommand.ts`: `toolscript-mcp virtual list` and `virtual check [name]` (issue #203). It reads the whole config, the stored tool lists, the client files (`clientLaunches` of `onboardtasks.ts`, which looks at the path of a toolscript entry only and never at a network path) and the `package.json` of an installed copy that an entry runs, starts no server and writes nothing.
  - `functionstry.ts`: `toolscript-mcp functions check <file>` and `functions try <file> [--args] [--writes]` (issue #278). It reads the one file that it is given (a regular file, no link, 65,536 bytes, UTF-8) and writes no function file and no config. `check` starts no server. `try` connects only the servers that the code names as literals (`connectAll`, no login), and runs `return await lib.<name>(<args>)` once through `runCode` with the draft in `RunContext.functions` (it wins over the folder by name) and `onRan`, so the check before a run, the policy and the guard apply. `canAsk` is false, so an ask tool refuses with the usual text. A name built at run time (in the draft or in a saved function that it uses, counted on masked code) is refused before any server is connected, with its own text that names the function. Without `--writes`, a tool that its server does not mark `read-only` is not run. Tests: `tests/functions-try.test.ts`, `tests/functions-try.e2e.mjs` (with `tests/functions-try-server.mjs`).
  - `start.ts`: how the process started, the config read and the login command, shared by the server and the CLI.
  - `skills.ts`: the reader for `src/core/skills.ts` (issue #92, S1; `readFunctionFolder` gives `doctor` the files and the count of skipped ones): the bundled hints whose SHA-256 `hints/sha256.json` lists, the
    `*.md` files directly in the person's hint folder and function folder (never `pending/`, a project folder or a link; 64 files,
    65,536 bytes, UTF-8), one stderr line for a skipped file. `readHintFiles` is the same reader for `search_tools`, run at each search that can show a hint and after a run with a failed call to a server: the bundled read is kept for the process only when no file was skipped, and a skipped file logs one line for the process, not one for each search (`onceFor`, keyed by folder, line, size and mtime). `skillsServing` (S2) loads the list one time at the start (on `auto`
    with `TOOLSCRIPT_SKILLS` not 0; nothing is read otherwise) and gives the serving of `sdk/skills.ts` only when the list holds a
    skill. `sdk/skills.ts` (the one import of `@modelcontextprotocol/server/ext/skills`) sets `resources`, the Skills extension,
    `skills/list`, `skills/get`, `resources/list` and `resources/read` on each modern instance, from the list of that request, for
    `skill://toolscript/<name>/SKILL.md`; a URI is a map key and never a path. Tests: `tests/skills-serve.test.ts`, `tests/skills-serve.e2e.mjs`.
  - `regexscan.ts` and `runtime/regex-worker.mjs`: the regex scan of Workspace `search` (issue #332). One worker thread for each provider, started at the first regex search, fixed code with Node built-ins only: it gets the patterns, the flags and the text of a file that the walk opened and proved, reads no file and writes nothing. A scan over `LIMITS.regexFileMs` (or past the walk budget) ends it and fails the call with `bad-input`; the next regex search starts a new one. It ends after `LIMITS.regexIdleMs` idle and at close. The worker file ships in `runtime/` (`pack-check.mjs` requires it). Tests: `tests/workspace-search-regex.test.ts` and `tests/regexscan.test.ts`, with the failing test worker
    `tests/fixtures/regex-worker-fail.mjs`.
  - `workspace/`: the built-in Workspace (issue #144, `docs/adr/0144-workspace-provider.md`). `confined.ts`: the
    confined file system, with a proof of each open for each OS, the first-use test of the method, the identity of the
    root and a `Hook` that runs before each lookup of a name, so a test swaps a folder between two lookups. `provider.ts`:
    the in-process MCP server over an SDK `InMemoryTransport`, one handler for each entry of `WORKSPACE_TOOLS` (`search`
    answers its `files` and `count` modes from the whole text of each file, and with `regex` hands the text of each proven file to the worker of `regexscan.ts`; `read_image` (issue #287) returns a PNG, JPEG, GIF or WebP file, typed by `imageTypeOf`, as a text block and an image block, and has no `outputSchema`; its tests are `tests/workspace-image.test.ts`, `tests/images-negative.test.ts` and `tests/frames.test.ts`, with `tests/images-rig.ts` and `tests/frames-server.mjs`). `bind.ts`:
    the binding of a session to its root at the start (`bindWorkspace`), and the link that `downstream.ts` takes. The
    broker never shares it, and it is never lazy. `write.ts`: the lock of a change (one in the process, and a lock file
    under `~/.toolscript-mcp/locks` through `takeLock`). `confined.ts` also holds the proven write for each OS. The
    tests of it are `tests/workspace-write.test.ts` and `tests/workspace-lock.test.ts` (its child process is
    `tests/workspace-lock-child.ts`). `roots.ts`: `createRoots` sends `roots/list` one time after the client
    initialized, settles on the answer, an error or `ROOTS_WAIT_MS`, and `bindWorkspace` takes the settled list
    (`clientRoots`), so the provider exists only after the settle. `main.ts` hands `server.ts` and `downstream.ts` the
    bind as a promise. Tests: `tests/workspace-roots-fs.test.ts`, `tests/workspace-ignore-fs.test.ts`. `task.ts`: `resolveTasks` finds each task once at the start (`PATH`
    lookup, the `.exe` rule of Windows, the proof of the folder), and `createTaskRunner` runs one task at a time (`run`
    for `run_task`; `start`, `read` and `end` (the tree of one run, only for the host) for a `background` task, issue #384: the runner owns the process, no call limit ends
    it, and 4 finished runs stay for 10 minutes) with
    `node:child_process` (no shell, no `cross-spawn`), the caps, the time limit and the end of the process tree
    (the helper of the OS, with `endTree` of `broker.ts` as the fallback of the direct spawn).
    `src/host/taskjob.ts` (beside `launch.ts`) runs the helpers: `createJobHost`, the one warm Windows PowerShell process
    of a runner (frames on its standard input, reports on a named pipe, a pipe for each stream of a task, a stop frame, a
    10-minute idle stop), `startReap`, the perl helper of one task on Linux and macOS, and `probeHelper` for `doctor`. The
    pure parts (reports, decision, frames, environment block) are in `src/core/taskjob.ts`. `tests/workspace-rig.ts` is
    the helper of its tests, `tests/task-child.mjs` the child of the task tests, and `tests/task-host-child.ts` the host
    that the hard-kill test kills.
- `docs/` holds the user docs, one page for each topic, with the index in `README.md`. A new page needs no edit of
  `tests/docs.check.mjs`: it reads every `docs/*.md`. `docs/adr/` holds the design records and is checked for links only.
  `docs/adr/0154-sdk-v2-and-the-2026-protocol.md` is the plan of issue #154 (SDK v2, protocol 2026-07-28) with its baseline numbers and budgets.
  `docs/protocol.md` (the rollback first, the two variables, the fallback of a link, approval and roots on a 2026-07-28 connection) and `docs/skills.md` (what
  is served, Claude Code facts and permission) are the 1.1.0 pages. Their quoted lines are compared with the code by `tests/docs-quotes.test.ts`.
- `demo/` holds a read-only demo MCP server with fixed sample data, for a first run without an account. The package
  ships it. `demo/data.mjs` exports the answer of its first task.
- `runtime/runner.mjs` is the sandbox. Node built-ins only. `runtime/task-job.ps1` is the warm Windows PowerShell 5.1
  job helper and `runtime/task-reap.pl` the perl helper of Linux and macOS (issue #149). `runtime/child-guard.cs` is the source of the
  Windows child guard. They are shipped files that `scripts/pack-check.mjs` requires, and the build does not bundle them.
- `hints/` holds the bundled hints and `hints/sha256.json`.
- `changes/` holds one file for each pull request with a user-visible change (`changes/README.md` says how), and
  `scripts/changelog.mjs <version> [--apply]` folds them into `CHANGELOG.md` at the release (Node built-ins only; a
  dry run by default; `tests/changelog.test.ts`). The npm package does not hold `changes/`.
- `.claude-plugin/marketplace.json` makes the repo a Claude Code plugin marketplace with one plugin, `plugin/`. Its
  skill `setup` installs toolscript-mcp from npm, and `config.mjs` beside it changes the
  config without printing secrets. `roots.mjs` beside it is a pure copy of the root rules of `src/core/workspace.ts`
  (`rootProblem`), and `tests/plugin-config.test.ts` compares the two row by row. The skill `start` guides the first
  run, `doctor` checks the whole setup, and `workspace` turns on the built-in Workspace for a project folder with the
  `workspace` commands of `config.mjs`. The skill `functions` (issue #278, text only, no helper file) turns the fixed MCP steps of one named local skill into a saved function with `skill: off`: it runs `functions check` and `functions try`, asks before the trial, shows the function file and a diff, and after a second yes writes two files with the Write or Edit tool. `tests/plugin-functions.test.ts` checks its text and the fixtures `tests/fixtures/local-skills/`, `tests/plugin-functions.e2e.mjs` runs the expected function files on the built host. The npm package does not hold them.
- `bench/` holds the token and cost bench. `run.mjs` and `interactive.mjs` start Claude Code and spend money.
  - `run.mjs`: direct MCP tools against toolscript-mcp in headless Claude Code, and the arm `both`, which lists both
    and counts how often the model picks `run_code`. `--dry-run` starts no run. Results in `RESULTS.md`. The view arms
    `flat`, `flat-aa` and `view` (issue #203) run toolscript over the 14 fake servers of `virtual-data.mjs` (850 tools;
    `virtual-server.mjs` serves all but `bench`), and count wrong-tool and wrong-environment calls from one log for each
    server (`tally`, `tests/bench-virtual.test.ts`). `view-tools` (slice 6, gate B) is `view` with three saved functions as tools, and
    adds three tasks that repeat their jobs. Results in `RESULTS-virtual.md`.
  - `interactive.mjs`: direct tools, Claude Code Code Mode and toolscript-mcp in the interactive TUI. Results in
    `RESULTS-codemode.md`. `spend.mjs` holds its spend cap. `arms.mjs` holds the pure parts of the 1.1.0 regression bench (no pty,
    no spend; `tests/bench-arms.test.ts`): the arms `toolscript-1.0.5` (the build of `--base`), `toolscript-legacy` (the build of
    `--head` with `TOOLSCRIPT_PROTOCOL=legacy`) and `toolscript` (`--head`, no variable), the check of the builds, the fields that
    each row names (version, `main.js` and `runtime/runner.mjs` SHA-256, variables, first method, from `$BENCH_LOG.first` of
    `fake-server.mjs`), `--dry-run` (with its estimate against the cap) and the pass rule of the release run (per-task ratio of
    medians, a verdict only with warm runs in all three arms). A build is a folder with `dist/host/main.js`, `runtime/runner.mjs`
    and `package.json`; `--base` must not equal `--head` and warns when it is not the published 1.0.5 (`PINNED_105`). The order
    rotates the start place among the toolscript arms each rep (other arms keep their place). The Skills arms of issue #229,
    `toolscript-skills` (`TOOLSCRIPT_PROTOCOL=auto`) and `toolscript-noskills` (the same with `TOOLSCRIPT_SKILLS=0`), need a
    `--head` with Skills and a login that shows MCP skills (a Pro, Max or Ultra claude.ai login). Both write `BENCH_HINT` of
    `data.mjs` into the fresh HOME, set `MCP_PROTOCOL_NEGOTIATION=auto` on Claude Code and run in the `default` permission mode,
    where the driver picks "Allow once" on the skill prompt: Claude Code 2.1.332 allows an MCP skill only by a user or policy
    rule or by a person, never by `--allowedTools` or project settings. The hint tasks `archive`, `oldlogs` and `sev1` need a
    fact that only that hint gives, and run only when `--tasks` names them. `--claude` names `claude.exe` when `PATH` has only the
    `claude.cmd` of npm. The pty has no `CLAUDE*` and no `TOOLSCRIPT_*` variable, each arm has a cwd name of one
    width, and each toolscript run has its own fresh HOME (set on the MCP entry), so learned shapes never cross arms.
  - `memory.mjs`: what N sessions cost in private bytes, processes and start time, with no model and no spend.
    Fixture mode by default; `--config <file>` is real mode, for the owner only. Results in `RESULTS-memory.md`.
    `tests/memory.e2e.mjs` runs its smoke and the hard-kill case.
  - `idle.mjs`: paired Linux private memory, wake and warm call times on the bundled demo with a persistent control.
    Optional local tokenizers. No model or login. See `bench/RESULTS-idle.md`.
  - `broker-race.mjs`: N brokers started at once on a fresh HOME, R rounds, counts the rounds with two brokers at once
    (issue #133). Linux and macOS; no model and no spend. `--contenders 20 --rounds 300` is the case that reproduced it.
  - `bridge-modes.mjs`: interactive Claude Code through node-pty, with the real `claude mcp serve` bridge behind toolscript-mcp
    (issue #94): the permission-mode matrix (`matrix`, `cell`, `print`) and G10 of issue #63 (`g10`, two sessions on one
    broker, Windows only). It spends money on Haiku and stops at `--max-spend` (default 3 USD). Temp HOME and fixture for each cell.
  - `long-tasks.mjs` (issue #384): a background task of about 150 s, about 60 KB of output and exit code 3, driven by `start_task` and `read_task` on a legacy connection with no MCP Tasks. It fails when a call passes 60 s, the exit code or a failing line does not come back one time, or a process of the task stays. `--fast` (about 15 s) is a CI step. No model, no spend. Results in `RESULTS-long-tasks.md`.
  - `walks.mjs`: N parallel Workspace `search` calls on one tree, in Docker with `--cpus 1` only. Results in `RESULTS-walks.md`.
  - `functions-skill-check.mjs` (issue #278, paid, Haiku, cap 1 USD): the plugin skill `/toolscript:functions` in headless Claude Code on the fixtures A, B and C of `tests/fixtures/local-skills/`, with a temp project and HOME, the test server `ft`, an `npx` shim for the head build and the bench login as `CLAUDE_CONFIG_DIR` (never read or written by the script; toolscript is registered by `--mcp-config` only). It snapshots the trees (project, function folder, the rest of the toolscript folder of the temp home, the config files) before the first turn and after each turn: a new or changed file before the final yes (a fit gets two yes turns) is a FAIL. `--version-as x.y.z` makes the `npx` shim print that version for `--version` only (the head build is not bumped yet); the report says it is faked. The permissions do not confine `Bash(node:*)`, so the snapshots are the check. The login folder is a known blind spot: it is not snapshotted. `--dry-run` starts nothing. The pure parts are `functions-skill.mjs` (`tests/functions-skill-check.test.ts`).
  - `workspace-bridge.mjs`: the same four questions about one temp repository through hosts with the built-in Workspace or the
    Claude Code bridge (`claude mcp serve`), driven as `run_code` calls: time, result characters, processes and private memory
    (Windows) for 1 and 6 sessions. No model, no spend. Results in `RESULTS-workspace-bridge.md`.
  - `skills-probe.mjs <cell>` (issue #229, S4): interactive Claude Code in a pty (node-pty from `--pty-dir`) against the built toolscript of
    `--head`, with a temp HOME, a temp config of toolscript whose server `atlassian` matches the bundled Jira hint, and a raw stdio tee
    (`tee.mjs`, no SDK) that logs each method both ways. Cells `auto`, `legacy` (no model call), `auto-haiku`, `approval`, `roots` (one Haiku
    turn, `--max-spend` default 0.10 as a gate on an estimate). It needs a Claude config with a login (`--claude-config`) or
    `--api-key-file`. `probe-log.mjs` holds the pure parts (cells, the union of client extensions over all messages, redaction, the plan;
    `tests/skills-probe.test.ts`). `--dry-run` starts nothing. Results: `RESULTS-skills-probe.md`. Not in `npm test` or CI.
  - `CODEX.md`: the test plan for the same arms in Codex, and the result of the Codex smoke test. `check.mjs`
    judges an answer of another agent.
  - `data.mjs` holds the tasks and their checks, `fake-server.mjs` the fake MCP server, and `forget.mjs` removes the
    Claude Code project folder of a run.
- `.github/workflows/stress.yml` runs repeats, flakes, load, one-CPU, bench and baseline runs on the free runners (Linux, macOS,
  Windows), from the Actions tab, from a push to `stress/**`, and every Sunday on main (flakes and baseline). Its profiles are
  `tests/stress.json`. The memory turns of `baseline` preload `scripts/memory-probe.cjs`, which writes a line for each process (those of the idle
  sample go to baseline.json), and on Linux run with fixed glibc malloc settings (`MALLOC_ENV`), so that freed memory goes
  back to the system and the order of the allocations does not decide the size of a host. `scripts/stress.mjs` (Node built-ins only; `tests/stress.test.ts`) repeats one target with the junit
  reporter and writes the summary of each test that failed (runs, fails, rate, first failing run and seed), the budgets of
  `baseline` (with the SHA-256 rows of the upgrade gate: a row that may differ on purpose is named in `baseline.differs` of
  `tests/stress.json`, with a reason and a PR number (the broker and `tools/list` rows also name the reviewed `fromSha256` and `toSha256`, two distinct lowercase SHA-256 digests, and pass only for that exact base and head); a "0 on legacy" byte row may be listed too, with an integer `max` cap), and the jobs of a run (`plan`: the base of a baseline is a commit, recorded in the artifact `stress-plan` as `plan.json` and proved by each baseline job after its two checkouts; an empty `base` is the newest stable tag whose commit is not the head, an explicit one, also `main`, is kept for a diagnostic). `.github/actions/test-volumes` holds the vfat, casefold and APFS setup that
  `test.yml` and `stress.yml` share. `stress/**` branches are deleted by the session that pushed them, when the run is read.
- `scripts/release-gate.mjs` (issue #355, Node built-ins only; `tests/release-gate.test.ts`, fixture `tests/fixtures/release-gate/v1.1.4.json`) is the job `gate` of `release.yml`, which `publish` needs. `decide(snapshot)` is pure: for the commit being released it needs a full run (every job name that `planOf` makes for a schedule: six `flakes`, three `baseline`) of the trusted `stress.yml` (this repository, branch `main`, event `schedule` or `workflow_dispatch`, completed). An attempt that GitHub gave no machine (conclusion `cancelled`, `runner_id` 0, empty runner name, no step) never ran and does not count; every other attempt of each expected job must be green, there must be one, and every expected job must be in the newest attempt. So such a run is repaired with `gh run rerun <id> --failed`, which the refusal names. A second attempt lists a copy, with the same `started_at`, of each job that did not run again (`plan` too): only a `plan` job that really ran again refuses the baseline proof. The newest full run of a profile decides. While a newer full run is not completed and holds a job of attempt 2 or later, or a finished expected or `plan` job that is not green, nothing passes (`running`): an older green run never decides over a re-run or a red run that is still going. The baseline run also needs its `stress-plan` `plan.json` with the previous release's commit as base (never the candidate) and the step `Upgrade test, base and head on one HOME` green in each job. `collect(get, download, ...)` builds the snapshot from the GitHub API (GET only, through `gh api`, read access only) and keeps only the fields of the snapshot. Each refusal has a code (`missing`, `stale`, `untrusted`, `partial`, `skipped`, `cancelled`, `failed`, `running`, `no-base-proof`, `wrong-base`, `self-comparison`, `no-upgrade-result`, `version`, `no-base`, `unreadable`); an API error is `unreadable` and never a pass. `node scripts/release-gate.mjs decide --input <snapshot.json>` is the replay; with no `decide` it reads the API for HEAD (`--candidate <commit or ref>` and `--version` look at another commit, read-only; the repository is `GITHUB_REPOSITORY` or the github.com origin remote; `tests/fixtures/release-gate/fake-gh.mjs` stands in for `gh` in the command tests).
- The protocol switch (#154, PR 9) is two environment variables and never a config key (1.0.5 refuses an unknown key, and turns an
  entry with one into an invalid server): `TOOLSCRIPT_PROTOCOL=legacy|auto` (default `auto`, decision 048) and `TOOLSCRIPT_LEGACY_SERVERS=<key>,<key>`
  (servers that stay on `legacy`). `parseProtocol` in `src/core/config.ts` reads them into `Config.protocol`, and `protocolOf` gives the
  value of one link. It changes no wire yet: only an `auto` link writes `protocol` in its broker entry frame and share key, so a
  `legacy` and an `auto` link never share a child. `legacy` has the bytes of 1.0.5. `doctor` prints a `protocol` line only when a
  variable is set. Tests: `tests/protocol-flag.test.ts` and `tests/protocol-flag.e2e.mjs` (it needs `tests/first-message-server.mjs`).
- The modern downstream (#154, PR 10): with `TOOLSCRIPT_PROTOCOL=auto`, `connect` in `src/host/downstream.ts` makes a probing client (`newClient(info, true)`,
  `PROBE_MS` 3,000) for a direct or lazy stdio link and an HTTP link, and on any end of the probe that is not a modern session it closes the attempt and
  connects once with `legacy` (`legacyOnly` remembers a stdio server for the process). Shared links and the Workspace never probe. `protocolWords` in
  `src/core/catalog.ts` is the text of `doctor` and `tools`. Tests: `tests/modern-downstream.test.ts`, `tests/modern-downstream.e2e.mjs`,
  `tests/input-required-server.mjs`.
- `tests/modern-server.mjs`, `modern-http.mjs`, `modern-client.mjs` and `modern-core.mjs` are the raw JSON-RPC peers of the 2026-07-28 revision (issue #154, C0), plain `.mjs`
  with no SDK: a stdio fake (kinds `modern`, `dual` and the old-server kinds, by argument), an HTTP fake (`startHttp(kind)`, with a record of every
  request), a raw client with the openings as data (`OPENINGS`, `replay`, Claude Code's two among them), and the engine they share.
  `tests/modern-peers.test.ts` checks the peers. `tests/conformance.json` is the matrix, one row for each (side, kind, link, flag), `pending` with
  its PR or `covered` with a test; `tests/conformance.test.ts` keeps a row from being dropped or marked covered with no test.
- `scripts/verify.mjs` (issue #356): `npm run verify -- tasks [--real-time]`. It runs `tests/mcp-tasks.e2e.mjs` as a child on a fresh temp home (no `TOOLSCRIPT_*`, `CLAUDE*` or `ANTHROPIC*` variable of the caller), judges the test events (`tests/verify-reporter.mjs`) and the trace lines that the test wrote through `trace` of `tests/verify-trace.mjs` (the table `CASES` of required cases, the one writer with closed key sets and no free text, and the pure `judge`), and writes `verify-out/<mode>/tasks.jsonl`. A required case that is skipped, renamed, untraced or failed turns the run red (exit 1; exit 2 for a bad command line or no build). `--real-time` runs only the 88 s and 94 s cutoff case, with the real 90 s cutoff and no tolerance. The failing control is in `tests/verify.test.ts`, through `runVerify` and `tests/fixtures/verify-control.mjs`.
- `tests/*.test.ts` run with `node:test`. `tests/run.test.ts` runs `src/host/run.ts` with the real sandbox and fake
  servers. `tests/*.check.mjs` and `tests/runner.integration.mjs` are plain Node.

## How to test
- `npm test`, `npm run typecheck`, `npm run build`, `npm run check`.
- `node tests/runner.integration.mjs` runs the real sandbox on Linux, macOS and Windows.
- `node tests/server.e2e.mjs` runs the built server over stdio. Run `npm run build` first.
- `npm run verify -- tasks` runs the MCP Tasks cases of `tests/mcp-tasks.e2e.mjs` (about 45 s) and writes the trace `verify-out/fast/tasks.jsonl`; `npm run verify -- tasks --real-time` runs the real 90 s cutoff case (about 100 s, `verify-out/real-time/tasks.jsonl`). Run `npm run build` first. CI runs the first in `e2e-a` and the second in the job `tasks real time` of `test.yml`, only on a manual run of `test.yml` and on `release.yml` (so `publish` waits for it); plain `node tests/mcp-tasks.e2e.mjs` still works and writes no trace.
- `node tests/bridge.e2e.mjs` runs one program through the real `claude mcp serve` bridge (Grep, Read, Edit, a shell test run)
  and the missing-binary case. It needs `claude` on PATH, else it prints one line and exits 0. It is not in `npm test`.
- `node tests/virtual.e2e.mjs [--old <built 1.1.6 dir>] [--old <1.1.5 package dir>]` runs the built server with a view on both eras. With no `--old`
  it skips the older versions. Run `npm run build` first.
- `node tests/inline.e2e.mjs` runs the built server with the client names of Claude Code and Codex on both eras: what shows
  before a search. Run `npm run build` first.
- `node tests/workspace.e2e.mjs` runs the built server with the built-in Workspace and no Claude. Run `npm run build` first.
- `node tests/session-restart.e2e.mjs` ends the built server and starts it again on one temp HOME: no recall number, name
  or path of the old process returns data. Run `npm run build` first.
- `node tests/onboard.e2e.mjs` runs `onboard` and `onboard verify` on the built host in separate processes, with a temp HOME and synthetic client files. Run `npm run build` first.
- `node tests/protocol-flag.e2e.mjs` runs the built server with `TOOLSCRIPT_PROTOCOL` unset, `legacy` and `auto`: the same first message
  and hashes for a direct, a lazy, a shared and an HTTP link, the answers to what a downstream server may not ask, and the child count
  of a shared server. Run `npm run build` first.
- `node tests/skills-serve.e2e.mjs` runs the built server on `auto` with the raw client: Skills through the extension and through
  resources on a modern connection, and none with `legacy`, an `initialize` opening, no applying skill or `TOOLSCRIPT_SKILLS=0`. Run `npm run build` first.
- `node tests/modern-upstream.e2e.mjs` runs the built server with `TOOLSCRIPT_PROTOCOL=auto` and the raw client of C0: a 2026-07-28 session
  against a legacy one (discover, `tools/list`, a table of programs), `ask` and the Workspace on a modern connection, the stream, cancel and
  close, and the error of 1.0.5 for `server/discover` with the variable `legacy` (unset is `auto`). `tests/upstream-golden-auto.test.ts` is the golden of PR 7
  again through `serveStdio` (G2), `tests/upstream-modern-golden.test.ts` the golden of the modern openings, `tests/modern-upstream.test.ts`
  the factory rule (three instances, one state). Run `npm run build` first.
- `node tests/modern-approval.e2e.mjs` runs the built server with `auto` and the raw client of C0 through the approval on a 2026-07-28
  connection: accept, decline, cancel, no or bad answer, a replay, a moved or changed state, a restart, a policy that changed between
  rounds, the policy round, 5 rounds, the capability of each request, two calls in flight, the opening of Claude Code, and the call that
  needs the roots and then the approval. The 601 s clock is `tests/modern-approval.test.ts`, the pure part `tests/state.test.ts`, and
  `tests/modern-approval-fold.test.ts` the sealer shared with the roots round. Run `npm run build` first.
- `node tests/upgrade.e2e.mjs --base <built 1.0.5 dir> --head <built dir>` runs both builds on one HOME with raw JSON-RPC:
  an OAuth store refreshed both ways, a 1.0.5 host and a head host on one broker or two, and the rollback read (doctor,
  `tools/list`, `run_code`, `search_tools` of one build on the files of the other). With no `--base` it prints one line and
  exits 0. It is not in `npm test`: the `baseline` job of `stress.yml` runs it, beside the SHA-256 rows of the baseline.
- After a change to a bundled hint, run `node scripts/bundled-hints.mjs`.
- `node scripts/start-time.mjs` measures the start, from the spawn to the `tools/list` reply. Run `npm run build` first.
- `node scripts/skills-start.mjs --skills 0|1` is one start on `auto` with 20 hint files, from the spawn to the `server/discover` reply:
  the `skills start` row of the `baseline` (20 paired rounds, Skills on against `TOOLSCRIPT_SKILLS=0`, +10% or +50 ms, about 1 to 2 minutes).

## Rules
- Read `CODING_STANDARDS.md` before a change to code, tests or model-facing text.
- Only `src/host/sdk/` imports the MCP SDK. Callers import from its files (`client.ts`, `server.ts`, `transport.ts`,
  `auth.ts`, `errors.ts`; no barrel). The host is on SDK v2 in the legacy era: `@modelcontextprotocol/client` for every
  link and `login`, `@modelcontextprotocol/server` for the server, the Workspace provider and roots (PR 7). No file of `src/` imports the
  first SDK, and nothing outside the folder reads `ctx.mcpReq`. The tests and `bench/walks.mjs` import SDK v2 only through `tests/sdk.mjs` (the packages
  themselves, never `src/host/sdk/`). The few peers that stay on SDK v1 (a dev dependency, exact pin) are in `tests/sdk-v1.mjs`, and only the
  files in `V1_USERS` of `tests/code.check.mjs` import it. The build holds one SDK generation and one JSON schema validator
  (`scripts/build.mjs`). `tests/code.check.mjs` enforces all of it (issue #154).
- Never weaken a sandbox layer to make a test pass.
- stdout carries only MCP JSON-RPC. Log to stderr.
- A user-visible change adds a file in `changes/`, and never edits `CHANGELOG.md`. The version-bump PR runs
  `node scripts/changelog.mjs <version> --apply`, then rewrites the section by hand as a summary.
- Before the release button, a `flakes` run and a `baseline` run of `stress.yml` on main must be green for the commit being released
  (the weekly run counts when main has not changed since). `release.yml` enforces it in the job `gate`: no input, variable or label skips it, and
  a `stress/**` push does not count, so start the runs with Run workflow on main: `node scripts/release-gate.mjs` shows what is missing. A flake is fixed, never accepted: there is no
  allow list. A red weekly run is read at the start of the next session and taken before other work.
- After a change in `plugin/`, raise `version` in `plugin/.claude-plugin/plugin.json`. Users get a new copy of the
  plugin only when the version changes.
