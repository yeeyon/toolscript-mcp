# Protocol

Back to the [documentation index](../README.md#documentation).

## Go back to 1.0.5

Use these steps in order. Stop at the first step that fixes your problem.

1. Set `TOOLSCRIPT_PROTOCOL=legacy` in the `env` of the toolscript-mcp entry of your client. Restart your client. With `legacy`, toolscript-mcp serves the protocol of 1.0.5. Removing the variable does not go back: with no variable the value is `auto`.
2. To keep one server on the old protocol only, add its key to `TOOLSCRIPT_LEGACY_SERVERS`. Leave the rest on `auto`.
3. Pin the version. In the entry of your client, change `toolscript-mcp` to `toolscript-mcp@1.0.5`, for example `npx -y toolscript-mcp@1.0.5`. Restart your client. Both versions read the same config and the same token stores.
4. If a server asks for a login after the change, run `npx -y toolscript-mcp login <server>`. See [OAuth login](auth.md#oauth-login).

The test `tests/upgrade.e2e.mjs` runs 1.0.5 and the newer build on one home folder. It checks the OAuth stores in both directions, and the read of the files of one build by the other. A new login is the last step.

## The default and the two variables

The default is `auto`. With no variable, toolscript-mcp serves the 2026-07-28 protocol where the other side has it. Every other client and server gets the old protocol, with the bytes and texts of 1.0.5. `TOOLSCRIPT_PROTOCOL=legacy` serves the protocol of 1.0.5 everywhere.

- `TOOLSCRIPT_PROTOCOL` is `legacy` or `auto`. An empty value is the same as no value. Another value is a config error: `TOOLSCRIPT_PROTOCOL: must be legacy or auto`. The message does not repeat the value.
- `TOOLSCRIPT_LEGACY_SERVERS` is a comma list of server keys. Each named server stays on the old protocol when the host value is `auto`. An item that names no server is not an error. toolscript-mcp writes one line to stderr for it.

Neither variable is a config key. Version 1.0.5 refuses a config with an unknown key, so a key breaks a rollback. Version 1.0.5 ignores a variable.

With `auto`, the default, a client that sends `server/discover` first gets a session of the 2026-07-28 protocol. Claude Code does this. The session has the same two tools, the same instructions and the same results. A client that sends `initialize` first gets the session of 1.0.5.

### Kotlin SDK 0.17.0

The [Kotlin SDK 0.17.0](https://github.com/modelcontextprotocol/kotlin-sdk/releases/tag/0.17.0) client uses the legacy handshake by default.
Keep this default if you need roots or approval prompts.
With `VersionNegotiationMode.Auto`, check `Client.protocolVersion` after you connect.
On 2026-07-28, this SDK version lacks roots, elicitation and Tasks.
You can still search and run allowed tools. The Workspace stays unavailable and `ask` calls fail.

### Claude Code and MCP_PROTOCOL_NEGOTIATION

Claude Code has its own variable for the question about the newer protocol. The page https://code.claude.com/docs/en/mcp, read on 2026-11-29, says:

```text
To decide whether Claude Code asks servers about the newer revision, set `MCP_PROTOCOL_NEGOTIATION` to `auto` or `legacy`. With that variable unset, Claude Code can skip asking a stdio server for 7 days, for example after the server exits when asked. To have an upgraded server asked sooner, set `auto`.
```

Set `MCP_PROTOCOL_NEGOTIATION=auto` to have an upgraded server asked sooner. This variable is for Claude Code and is not the same as `TOOLSCRIPT_PROTOCOL`. See [Claude Code](skills.md#claude-code).

## What a link ends on

With `auto`, the default, toolscript-mcp sends `server/discover` first to each direct or lazy stdio server and each HTTP server. It waits 3 seconds at most for the answer. A server that answers gets the 2026-07-28 protocol.

- Any other server gets the old protocol, with the bytes and the texts of 1.0.5. This covers an old server, an error answer, an exit, a closed output and an HTTP refusal. It costs one new child or one new request.
- A stdio server that needed a second start is not asked again while the process runs. A server that only answers -32601 is asked again at each reconnect or wake.
- A server that never answers starts 3 seconds later than before. If this is a problem, add its key to `TOOLSCRIPT_LEGACY_SERVERS`.
- The 3 seconds run from the start of the process. A slow `npx` entry, for example one that downloads its package, can be probed late: the wait ends before the server is up, the attempt closes, and the link connects again with the old protocol, with one more start. Add the key of such a server to `TOOLSCRIPT_LEGACY_SERVERS`, or pin the package so that it starts fast.
- Shared servers, the built-in Workspace and the servers in `TOOLSCRIPT_LEGACY_SERVERS` are never asked.

Run [`doctor`](cli.md#doctor) or `npx -y toolscript-mcp tools <server>` to see the result. The `protocol` line shows the host value when a variable is set. Each server line ends with `2026-07-28` or `the old protocol`. After a fallback, the line also names the cause.

## Approval on a 2026-07-28 connection

An `ask` rule asks the person, as it does on the old protocol. toolscript-mcp answers the call with a request for input and a state. Only this program, these tools and this policy can use the state. The state works one time, for 10 minutes. Nothing runs without an accept. Decline, cancel and no answer run nothing.

A client that did not declare elicitation in the request gets the refusal for a client that cannot ask. See [Why did the model stop for approval](../FAQ.md#why-did-the-model-use-the-server-tool-directly-find-no-tools-or-stop-for-approval).

## Roots and the Workspace on a 2026-07-28 connection

A 2026-07-28 connection has no `roots/list`. The first call of the Workspace is answered with a request for the roots. A client that declared `roots` answers it at once, and the roots can only make the root smaller. See [The root of a session](workspace.md#the-root-of-a-session).

A client that declared no roots gets the configured root that holds the start folder, as on the old protocol. No setting is needed. toolscript-mcp writes this line to stderr: `Workspace: the client declared no roots, so the configured root is used`.

A client that declared `roots` and did not answer with them has no Workspace on that connection, because the client can want a smaller folder. toolscript-mcp writes this line to stderr: `Workspace: this connection has no Workspace, because the client gave no roots`. To get the bound root, set `TOOLSCRIPT_PROTOCOL=legacy`.

## Progress during a run

Set `params._meta.progressToken` on a `tools/call` request for `run_code` to receive `notifications/progress`.
Use a different string or number for each active request. A client that omits the token gets no updates.

ToolScript sends up to four updates per second when nested tools report progress.
The `progress` field counts updates for the whole run. The message identifies the nested call and gives its progress and total when available.
ToolScript leaves out the original message and gives each nested request its own token.

Updates do not extend the call or run time limits. They stop when the request ends, even when it returns a task handle.
Use `tasks/get` to follow that task.

## MCP Tasks

MCP Tasks are experimental and off by default. Use a client that supports Tasks on the 2026-07-28 protocol.
Select a trusted local stdio server for each feature that you need. A bridge or an untrusted server cannot serve this role.

1. For automatic command tracking, set `TOOLSCRIPT_TASKS=auto` in the host environment.
2. Choose the command owner. The built-in Workspace needs no setting. Its session root needs a
   [background task](workspace.md#background-tasks). For another owner, set `TOOLSCRIPT_BACKGROUND_SERVER` to the key of
   the trusted command server. A set variable wins over Workspace.
3. Restart the client.

In `auto` mode, ToolScript checks the client capability and the status reader on that server.
The reader must declare a string argument named `backgroundOutputPath` and require no other argument.
If the reader is absent, incompatible or lacks permission, the program gets its usual receipt.
ToolScript never selects a server by its tool names alone.

For forms or the original command tracking mode, set `TOOLSCRIPT_TASKS=1` and the applicable server keys below.
To turn off both features, set `TOOLSCRIPT_TASKS=0` or remove the variable.

A client without Tasks gets the usual synchronous call.
Claude Code gives a server about 2 seconds for its first answer. After a slower start, that session uses the old protocol and has no Tasks.
If Tasks are missing, use the installed command and not `npx`, then reconnect the server. The host keeps up to 32 task records for ten minutes each.
A host restart ends the tasks. Use `tasks/get` to read a task and `tasks/cancel` to cancel it.

### Pause for a form

Set `TOOLSCRIPT_TASK_ELICIT_SERVER` to the key of a server that can request form input. The client must also support forms.
Do not enter secrets in a form.

If the selected server needs form input, the host returns a task ID.
The client reads the question with `tasks/get` and sends the answer with `tasks/update`. The same program continues after the answer.
A policy change during the pause prevents the pending call from continuing. The sandbox timeout includes the time to answer.
The host accepts one form per round and up to four rounds per nested call.

### Follow a background command

The owner of a command is one of the two below. The policy must permit both of its tools.

| Owner | Start and receipt | Reader |
| --- | --- | --- |
| The server of `TOOLSCRIPT_BACKGROUND_SERVER` | `start_command` returns a `backgroundOutputPath` | `read_command_output` takes that path |
| Workspace, with no variable | `start_task` returns a `run` | `read_task` takes that `run` |

A reader returns a status such as `{"status":"working"}`, or a result such as `{"status":"exited","exitCode":23,"output":"check failed"}`.

After the program ends, the host checks the first receipt with the process owner.
An early exit returns the result in the original call. If the owner still reports work after 90 seconds, the host can return a task ID.
Check the exit code in the result. A completed task can report a command failure.
A Workspace task that reaches its own time limit has no exit code. The report says that it failed at that limit, with the time since the call that started it. That time includes the start of the task helper, which can take a few seconds.

A program that read untrusted content gets the receipt only. For Workspace, its own results do not count:
each one is untrusted text, and the report puts the output of the task in the wrapper. Content of any other server, a
kept result and a saved file still count.

For Workspace, `run_code` asks the client to end its turn only in one case. The client declares Tasks and roots,
and the session root has a background task. A client without roots has the Workspace on a 2026-07-28 connection, but `run_code` does not ask it to end its turn. A task whose command
cannot run does not remove that line.

The host follows up to eight commands at once. The wait ends after nine minutes from the receipt.
To shorten the wait, set `TOOLSCRIPT_BACKGROUND_WAIT_MS` to 1,000 through 540,000 milliseconds.
To shorten the time before a task starts, set `TOOLSCRIPT_BACKGROUND_PROMOTE_MS` to 1 through 90,000 milliseconds.

For a command server, cancellation stops the status checks. The server controls the command and can keep it alive.
For Workspace, `tasks/cancel` also ends the process tree of the task. The end of the wait does not end it.
If the status is unknown, check with the owner before you start the command again.
See the [example client](../demo/command-watch.mjs) and [background tests](../bench/RESULTS-background-events.md).

## What auto does not do yet

- Outside the selected form server, a downstream request for input fails the call.
- A downstream server cannot ask for a model answer (sampling).
- A command without a supported receipt stays in the original call unless it needs form input.
- toolscript-mcp does not pass on the Skills of a downstream server. It serves its own hint notes. See [Skills](skills.md).
