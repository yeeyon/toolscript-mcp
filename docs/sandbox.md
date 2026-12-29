# Sandbox and limits

Back to the [documentation index](../README.md#documentation).

## Sandbox

| Layer | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Node `vm` context: no `require`, `process`, `fetch` or file system | Yes | Yes | Yes |
| Node permission model: no file writes, no reads outside the runner, no processes or workers | Yes | Yes | Yes |
| No environment variables from the host | Yes, `env -i` | Yes, `env -i` | Yes, except `SYSTEMROOT` |
| No network access | `unshare -rn`, when the kernel allows it | `sandbox-exec` | No |
| CPU limit | `ulimit -t` | `ulimit -t` | No |
| Wall-clock limit: the host stops the process | Yes | Yes | Yes |

Node does not start on Windows without `SYSTEMROOT`. A busy loop in a program blocks the timer of the runner. Then the
CPU limit or the host stops the process.

The Node `vm` module is not a security boundary by itself. The sandbox limits accidents. It does not contain hostile
code. Read [SECURITY.md](../SECURITY.md).

## Limits

- From 1.0.0, semantic versioning covers the program API (`call()`, `saveFile`, `readFile`, `recall`, `sleep`), the
  CLI commands, the config keys, hint files and saved functions. The run log and `learned/shapes.json` can change in
  a minor release.
- On Windows, the sandbox has no network block and no CPU limit. The host stops the process at the time limit.
- `ask` rules need a client with MCP elicitation. Without it, only tools with `allow` rules and no user-interaction mark can run.
- Elicitation is tested with the client of the MCP TypeScript SDK. It is not yet tested in the user interface of each
  client.
- If an HTTP server restarts or loses the session, one call to it can fail. The next use of the server connects
  again. toolscript-mcp sees a lost session in a 404, or in a 400 with a session error text of the MCP TypeScript
  SDK. If a server answers a lost session with a different 400, restart toolscript-mcp.
- A downstream server cannot ask for roots, for input from the person, or for a model answer. If a server sends
  `roots/list`, `elicitation/create` or `sampling/createMessage` during a call, it gets the error -32601 (method not
  found). This holds for a direct, a lazy, a shared and an HTTP server. The call of the program goes on or fails with the text
  of the server.
- With `TOOLSCRIPT_PROTOCOL=auto`, the default, toolscript-mcp first sends `server/discover` to each direct or lazy stdio server and each HTTP server.
  It waits 3 s for the answer at most. A server that answers gets the 2026-07-28 protocol.
- Any other server gets the old protocol, with the bytes and the texts of 1.0.5. That covers an old server, an error answer, an
  exit, a closed output and an HTTP refusal. It costs one new child or one new request.
- A stdio server that needed the old protocol is not asked again until toolscript-mcp restarts. A server that never answers
  starts 3 s later.
- Shared servers, the built-in Workspace and the servers in `TOOLSCRIPT_LEGACY_SERVERS` are never asked. That variable is a comma list
  of server keys.
- `toolscript-mcp doctor` and `tools <server>` name the protocol of each link that was asked: `2026-07-28` or `the old protocol`.
  After a fallback they name the cause.
- A server of the new protocol can answer a call with a request for input. That call fails, because toolscript-mcp gives no input to a server.
- Programs cannot read MCP resources. `resources()` and `readResource()` answer that they are not available.
- A program gets each image, audio or binary resource of a result as a file, not as data. A `run_code` result shows
  at most 4 images. See [Non-text results](configuration.md#non-text-results).
- Each `run_code` call starts a new program. No variables stay between two calls. The files of `saveFile` and the
  results kept for `await recall(n)` stay within the session limits. To keep a value for a later program, see
  [State between programs](configuration.md#state-between-programs).
- A run ends at `sandbox.timeoutSeconds`. For a longer wait, such as a CI run of 20 minutes, use a background task of
  your client. Then send a program that reads the result.
- The Claude Code bridge starts another process. It adds memory use, and `cwd` does not restrict file or shell access.
- The Codex bench is a [test plan](../bench/CODEX.md). No Codex performance results are published in this repo.
- Workspace reads files, runs the named tasks that you put in the config, and with a write grant changes files. A task is not contained. Its change tools write in place on Windows and macOS. See [Workspace](workspace.md#workspace) and [Named tasks](workspace.md#named-tasks).
