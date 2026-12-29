# Command line

Back to the [documentation index](../README.md#documentation).

## init

- `npx -y toolscript-mcp init` imports the user-scope servers of Claude Code, Claude Desktop, Cursor and Codex.
  To add servers from a project, use `--list` and `--add` below.
- If two clients have a server with the same name, init keeps the first one. The order is Claude Code, Claude
  Desktop, Cursor, Codex.
- Codex: init runs `codex mcp list --json`, then `codex mcp get <name> --json` for each server, at most 64 servers.
  It starts `codex` with no shell, in your home folder, with a 10 s limit and a 1 MB output cap for each call.
  If `codex` is not on `PATH`, or a call fails, init reads `config.toml` in `CODEX_HOME` (default `~/.codex`)
  with its own strict reader. The reader skips a server that it cannot read, and prints the reason.
- init reads the user scope of Codex only. It does not read the `.codex/config.toml` of a project, because Codex
  loads that file only for a project that it trusts. init says so when the file exists.
- init maps `command`, `args`, `env`, `cwd` and `url` of a Codex server. `env_vars = ["X"]` becomes `"X": "${X}"`
  in `env`. `bearer_token_env_var = "T"` becomes the header `Authorization: Bearer ${T}`. `http_headers` become
  `headers`. `env_http_headers = { H = "V" }` becomes the header `H: ${V}`.
- `disabled_tools` of a Codex server gives one `deny` rule for each tool. `enabled_tools` gives one `ask` rule for
  each tool, then one `deny` rule for the other tools of the server. init writes the rules in this order: the `deny` rules of tools,
  the `ask` rules, the `deny` rule of the other tools, and then the old rules, which keep their order. If the old
  policy denies a tool of an `enabled_tools` list, that tool gets a `deny` rule and no `ask` rule. An old `allow` rule
  never loosens a Codex list. No old rule changes. init prints the rules that it
  wrote. If two clients define the same server, init keeps the rules of Codex.
- init leaves out `http_headers_helper`, `startup_timeout_sec`, `tool_timeout_sec`, the per-tool `tools` tables and each
  key that it does not know. It prints each name with its reason. When it reads the CLI, it also reads `config.toml` for
  the names of the keys that `codex mcp get` does not show. It skips a server with `enabled = false`, and a server with a
  tool name that a rule cannot name. It also skips a server with a control character in its name, command, arguments,
  values or URL.
- For a Codex server with an OAuth login, init prints the `toolscript-mcp login` command. When init reads
  `config.toml`, it cannot see the login state.
- For Codex, init prints the TOML entry of toolscript, and `codex mcp remove <name>` for each imported server.
- init does not import an SSE server, a disabled server, or toolscript-mcp itself.
- init keeps the `cwd` of a stdio server. If that `cwd` is not an absolute path, only that server fails until you fix it.
- init sets `"untrusted": true` on each server that names Azure DevOps. The name, the command, an argument or the
  URL of such a server holds `azure-devops`, `azuredevops` or `mcp.dev.azure.com`, in any case. `azure_devops` and
  `azure devops` count too. See [Untrusted text](configuration.md#untrusted-text).
- On Linux and macOS, only your user account can read the config that init writes.
- `--dry-run` shows the config and the steps, and writes nothing. These values show as `***`:
  - the values of `env` and `headers`
  - the user, the password, each query value, each query part without `=`, each `;name=value` path value, and the
    fragment of a URL
  - a URL path segment or a word of 20 or more letters, digits, `_` and `-`, with letters and digits
  - the same long word with mixed case letters and also `. / + = : ~ %`, such as a JWT or a base64 key. A word
    that starts with `/`, `.`, `~` or a drive letter stays as it is.
  - the value of an argument whose name holds `key`, `token`, `secret`, `pass`, `pwd`, `auth`, `bearer`, `header`,
    `credential`, `cookie`, `session` or `dsn`
  - the value of an argument with the name part `pat`, `sig`, `sas` or `pw`, such as `GITHUB_PAT`
  - in a JSON argument, each value under a key with such a name, also nested, except a label such as `name` or `user`.
    Also the secrets in the other strings. The JSON shows on one line. A JSON argument nested too deep shows as `***`.
  - the value after `-t` or `-p`, unless the value is a number, a port such as `8080:80`, a path or a scoped package
  - the password of `user:password` after `-u`, `--user` or `--proxy-user`. A docker user and group such as `1000:1000` or
    `node:node` stays.
  - after `-H`, the value of a header with such a name, and the secrets in the value of a different header
  - the word after `Bearer` or `Basic`

  The forms are `--name value`, `--name=value`, `--name= value`, `NAME=value`, `Name: value` and the parts of
  `Server=db;Password=value`. An argument of several words, such as a `sh -c` script, gets the same rules word by
  word. Other arguments show as they are. If an argument holds a secret in a different form, do not share the output.
- `--force` replaces a config that exists. Before it does, init keeps the old config as `<config>.bak`. On Linux and
  macOS, the `.bak` file has mode 0600. It replaces an older `.bak` file. init lists the top-level keys and the
  servers of the old config that the new config leaves out or changes. Copy the parts that you need from the `.bak`
  file. Without `--force`, init does not change an existing config. With `--force`, `--dry-run` says what init
  replaces.
- `--config <path>` writes the config to a different path.
- The config from init has an empty `policy`, so each tool is `ask`.

To pick servers one at a time, use `--list` and `--add`. They also read the Claude Code servers of a project:

- `init --list` shows one line for each server of the client files: its name, client, scope, kind, status, key and folder. It writes nothing.
- The key is the name of the server in the config, which it has now or gets from `--add`. A key has only letters, digits, hyphens and single underscores. Give the key to `tools`, `login` and `runs`.
- The Claude Code scopes are `local`, `project` and `user`. Claude Code keeps the local servers in `~/.claude.json`, under the path of the project.
- Claude Code reads the project servers from the `.mcp.json` of the project folder and of each folder above it.
- If more than one scope has a server with the same name, Claude Code runs only one of them. The order is local,
  then the closest `.mcp.json`, then user. The status of each other server ends with `hidden by` and the scope that
  hides it.
- Claude Code skips a project server that you did not approve. If another scope has the name, the status of the
  project server ends with `Claude Code runs the`, then that scope.
- The folder is the project folder of a local server, or the folder of the `.mcp.json` file of a project server.
- `--project <dir>` names the project folder. The default is the current folder. Use the folder where you start Claude Code.
  In a git checkout, init reads the local servers of the main checkout, as Claude Code does. This also applies in a subfolder or a git worktree.
- The kind is `stdio` with the file name of the command, or `http` with the origin of the URL. The list shows no argument, env
  value, header value, URL path or query.
- A name with a blank or a character outside printable ASCII shows in double quotes. Such a character shows as a `\u`
  escape in each column and in the output of `--add`.
- The status is `in config`, `not in config`, `name taken by a different entry`, `toolscript itself`, or `skipped` with the reason.
- Claude Code runs a server of a `.mcp.json` file only after you approve it. The status of a project server that Claude
  Code has not approved ends with `not approved in Claude Code`. If you disabled it, the status ends with `disabled in Claude Code`.
- init reads these choices from `~/.claude/settings.json`, from `.claude/settings.json` and `.claude/settings.local.json`
  of the `--project` folder, and from `~/.claude.json`. The project files count only in a folder that you trust in
  Claude Code. init does not read managed settings, so a server that they approve shows as not approved.
- A server in `disabledMcpjsonServers` of any of these files is disabled.
- For `enableAllProjectMcpServers`, the first file that sets it counts, in this order: `.claude/settings.local.json`,
  `.claude/settings.json`, `~/.claude/settings.json`. A `true` in `~/.claude.json` counts only when
  `.claude/settings.local.json` does not set it. Claude Code decides the same way.
- `init --add <name>[,<name>...]` copies these servers into the config, with the same rules as the import. If there is no config, it makes one.
  If a name starts with `-`, write `--add=<name>`.
- Claude Code starts a stdio server of the local or project scope in the folder where the session starts. It does not
  read the `cwd` of the entry. So `--add` sets the `cwd` of such a server to the `--project` folder, and leaves out
  the `cwd` of the entry.
- `--add` keeps the other servers, the policy and the other keys of the config. It keeps the old file as `<config>.bak`.
- For a name in more than one Claude Code scope, `--add` takes the server that Claude Code runs. It names that scope and
  the scopes that it hides.
- `--add` changes nothing when a name is in the config already, in no client file, or in two clients with different
  entries. It also changes nothing for a project server that is not approved or disabled in Claude Code. This applies
  when no other scope has the name, or when `--from` picks the project server.
- `--unapproved` adds such a server. Use it only for a server that you trust: toolscript-mcp starts it without a question.
- `--from <client>[:<scope>]` picks the file of a name, for example `--from claude-code:user` or `--from cursor`.
- `--add` does not change the client files. It prints the steps that remove each server from its client. Do them after a run
  through toolscript-mcp works.

After the list, `init --list` prints a command for each server with the status `not in config`. It also prints the
steps that remove each direct copy of a server with the status `in config`:

```
Commands that add a server:
  - notes (claude-code:local)
    npx -y toolscript-mcp init --add=notes --project "/home/me/app" --config "/home/me/.config/toolscript-mcp/config.json"
  - alpha (claude-code:project, ask first: not approved in Claude Code)
    npx -y toolscript-mcp init --add=alpha --unapproved --project "/home/me/app" --config "/home/me/.config/toolscript-mcp/config.json"

Steps that remove a direct copy. Run the command lines of a step in order, in one shell.
  - gh (claude-code:local)
    pushd "/home/me/app"
    claude mcp remove --scope local "gh"
```

- Each command is alone on its line, under the line that names its server. That line starts with `- `.
- The command has the options that pick the server: `--from`, `--unapproved`, `--project` and `--config`.
- A server with `ask first` has `--unapproved` in its command. Run it only after you check the entry of the server in its file.
- In a step of Claude Code, a name that starts with `-` comes after `"--"`, as in `claude mcp remove --scope user "--" "-dash"`.
- `claude mcp remove` finds a local or project server only from its folder. So the step goes to that folder with `pushd` first.
  Run such a step in bash, zsh, fish, tcsh, cmd.exe or PowerShell. dash, the `sh` of Debian and Ubuntu, has no `pushd`.
- A name in a `.mcp.json` file comes from anyone who can change the project. So a command holds a name only when the
  name has only letters, digits and `. _ -`.
- A command holds a path only when the path has only ASCII letters, digits, spaces, a drive letter and `. _ - ( ) ~ / ' @ +`.
  Each path is in double quotes, with forward slashes on Windows.
- These characters pass unchanged in sh, bash, zsh, fish, tcsh, cmd.exe and PowerShell, also in an interactive shell.
- For any other name, init prints no command. It names the file, and you change the entry in an editor.
- If the path of toolscript-mcp or of the config has any other character, init prints no command and names the path.
  Run init again with a plainer `--config` path.
- If the project folder has any other character, init prints no command that needs `--project` or `pushd`.
  Run init again from a plainer folder, or give a plainer folder with `--project`.
- On Windows, Git Bash changes the `/c` of `cmd /c` in the step that adds toolscript to Claude Code. Run that step in PowerShell or cmd.exe.

## Doctor

`toolscript-mcp doctor [--config <path>]` checks the whole setup in one pass. Start it as you start `init`. It prints
to stderr.

Each line has a status, the name of the check and the detail. The status is `ok`, `info`, `warn` or `fail`. The
checks come in this order:

1. `node`: the version of this Node and of `sandbox.node`. Both must be 22.13 or later.
2. `config`: the config exists and has no errors. If it does not exist, doctor prints the `init` command.
3. `servers`: doctor connects to each server in parallel. Each line shows the tool count, the login command or the
   reason of the failure. It marks each server with `"untrusted": true`. With `TOOLSCRIPT_PROTOCOL=auto`, which is the default, a connected line ends
   with the protocol of the link, `2026-07-28` or `the old protocol`. After a fallback it names the cause in fixed words.
   For common `npx` and `uvx` commands, doctor also checks the configured reference server versions.
   It warns about old or unpinned [Filesystem, Fetch and Git versions](install.md#configure-downstream-servers).
   The Git trust warning also applies to the latest version.
   This check reads the command arguments. It does not verify installed versions or prevent startup.
4. `protocol`: the host value of `TOOLSCRIPT_PROTOCOL` and where it came from, and the servers that `TOOLSCRIPT_LEGACY_SERVERS` keeps on
   the old protocol. A setup that sets neither variable gets no line. See [Protocol](protocol.md).
5. `inline`: the number of tools and characters that Claude Code and Codex read before they search, or why none
   show. It is `off` with `TOOLSCRIPT_INLINE=0`. See [Tools up front](show-tools.md).
6. `skills`: one line. It is `on` with the number and the names of the [skills](skills.md) that a 2026-07-28 connection gets, or `off`
   with the reason. The line shows no path and no text of a file. Doctor opens no connection for it.
   When [`skills export`](#skills-export-and-skills-remove) has written a manifest, a `skills-export` line follows. It is `ok` with the number of skills and the target. It is `warn` with `drift` and the folder names by kind: `stale`, `changed by hand`, `missing`, `orphan` (no such function) or `no longer its own skill`. It also gives the command to run.
   A `functions` line (`info`) follows only when the function folder holds a `*.md` file. It gives the number of saved functions.
   Then each function, in name order, as `<name> (<description state>, <export state>)`. At most 20 are named, then `and N more`, then the
   number of skipped files. The description state is `own description`, or `no description of its own` with the reason. Such a function is
   no skill of its own, and the next `skills export` leaves it out. Until then it can still show `exported`, from an earlier export. The export state is `exported` when the manifest of `skills export` names the function.
   Else it is `not exported`, or `export unknown` when the manifest cannot be read. A function with `skill: off` shows
   `<name> (skill off)` in place of both states. Until the next `skills export`, the `skills-export` line shows `no longer its own skill` for it, while this line shows `skill off`. The line holds names and fixed texts only.
7. `share`: the share switch, and the class of each stdio server and the rule that decided. All lines are `info`.
8. `broker`: only when sharing is on and a server is `shared` or `folder`. Doctor finds the build of the broker and connects to it. It starts the broker when none runs. It checks the proof of the key in both directions. One line: `ok`, or `fail` with the reason and the ways out. For a peer that is not the broker, the line also names the way out for a taken name. On Windows, a second line shows the access rules of the broker folder. It is `warn` when a principal other than you, SYSTEM and Administrators has access. It starts no server.
9. `policy`: hidden rules, allow rules that match no tool, allow rules that skip a
   [Claude Code bridge](claude-code-bridge.md#claude-code-as-a-downstream-server), and the tools that require a person.
10. `sandbox`: the layers of this system, and a run of `return 1` in the real sandbox.
11. `run-log`: on or off, the path of the [run log](configuration.md#run-log), and the ending of the newest run. As in `runs`, it
   skips a run with a time more than 5 minutes after now, and counts these runs.
12. `files`: doctor can write to `~/.toolscript-mcp`. If that path or a folder above it is a file, the check fails. An
   `info` line names the OAuth tokens that no server of the config uses. They can belong to another config.

doctor skips the check for allow rules that match no tool when a server does not connect. The output never shows
tool descriptions, arguments, `env` or header values, or tokens. The exit code is 1 when a check fails, and 2 on a
usage error.

doctor changes no setting. It writes one temp file to check a folder, then removes it. If the server check refreshes
the OAuth tokens of a server, it writes the new tokens to the token store, as the running server does.

## Check a server and a run

Two commands check a setup, and `allow` adds the rules of a first task. Start them as you start `init`. They print to
stderr.

`toolscript-mcp tools <server> [--virtual <name>] [--config <path>]` connects to one server of the config and lists its tools. The first
line is `<server>: connected, <n> tools`. Each next line shows one tool:

- the full name, such as `mcp__demo__list_pull_requests`
- the hint of the server: `read-only`, `destructive` or `-`
- the decision of the policy now: `allow`, `ask` or `deny`. The text `, a person each run` marks a tool that needs
  your approval at each run. See [Tools that require a person](configuration.md#tools-that-require-a-person).

If the server needs an OAuth login, `tools` prints the login command. If the server cannot connect, `tools` prints
the reason, with each control and format character as a `\u` escape. For a server with `"untrusted": true`, the reason does not show the error text of the server. The output
never shows tool descriptions, arguments, `env` or header values, or tokens. The exit code is 1 on a failure and 2 on a
usage error.

After the tools, `tools` prints an `allow` command for each tool that the policy asks for. The command follows the
rules of `init --list` for names and paths. A tool whose name has another character gets no command. The block names
the rule that refuses a tool that a deny rule matches or an ask rule names. The last command allows all such
`read-only` tools:

```
Commands that allow tools:
  - mcp__demo__get_pull_request
    npx -y toolscript-mcp allow --config "/home/me/.config/toolscript-mcp/config.json" "mcp__demo__get_pull_request"
```

`toolscript-mcp allow [--apply] [--config <path>] <tool>...` puts an allow rule for the exact name of each tool first
in the policy:

- Each tool is `mcp__<server>__<tool>`, with a server key of the config. The tool part has only letters, digits and
  `. _ -`. For any other name, `allow` exits 2 and changes nothing.
- `allow` never loosens a deny rule or an ask rule. It refuses a tool that the policy does not allow now if a deny
  rule matches it or an ask rule names it. It prints `refused:` with the rule and the edit to make by hand, writes
  nothing and exits 2.
  If the run names other tools too, it writes nothing for them. It prints the command with `--apply` for the tools
  that it can add.
- A tool that the policy allows now gets no new rule. An allow rule with the exact name below an earlier rule moves
  to the top.
- Without `--apply`, `allow` writes nothing. It shows the new policy and the command with `--apply` that writes it.
- With `--apply`, it writes the config with mode 0600 and keeps the other keys of the config.
- A running toolscript-mcp reads the policy again at each run. It asks you to approve a new allow rule before it
  applies. If your client cannot ask, restart toolscript-mcp.

`tools` and `search_tools` never show what a stdio server writes to stderr. That text can hold a secret that is not
in the config. If the server wrote to stderr, the reason says so. To read that text, run the command of the server in a terminal. When
your client starts toolscript-mcp, the log of the client also holds that text.

`toolscript-mcp runs [--by server|tool|day] [--json] [--server <key>] [--last <n>] [--since <time>] [--config <path>]` reads the
[run log](configuration.md#run-log). It shows the newest `n` runs that call a tool of the server, newest first. The default of `n`
is 1. Without `--server`, it shows the newest runs of all servers.

- For each run, it shows the time, the ending and the duration.
- For each call, it shows the tool, the policy decision, and `ok` or the error code. A `tool-error` or `failed` call
  that reached its server also shows its error class after the code. A call that `runs` cannot read
  shows as `unreadable`. A call with `ok` is also `unreadable` when it has an error code, or the decision `denied`, `unapproved` or `invalid`.
- After the runs, one line counts the classes of the failed calls shown, such as
  `classes of failed calls: validation 2, not-found 1, no class 3`. `no class` counts the `tool-error` and `failed`
  calls that have none, such as the calls that an older version logged.
- Then it gives one next step for each problem.
- It counts the lines of the log that are not runs, and skips them.
- It skips a run with a time more than 5 minutes after now, and counts these runs.

With `--since`, `runs` counts only the runs at or after that time. The time is an ISO 8601 time with a zone, such as
`2026-11-18T09:30:00Z`, or a duration back from now: `30m`, `2h` or `1d`. The first line shows the time in UTC. To
check a new attempt, give a time before its task. Then an older run does not confirm the attempt.

A name or time with a character outside printable ASCII shows in double quotes, with that character as a `\u` escape.
If your server uses a config at another path, give the same `--config`. Then the `tools` command in a next step names
that config.

The exit code is 0 only when the newest run ended `done`, called a tool of the server, and each call of the server
worked. Without `--server`, the run must call a tool of any server. These cases also give the exit code 1:

- The log has no run. `runs` prints `no run yet`.
- No run is at or after the time of `--since`. `runs` prints `no run since <time>`.
- An unreadable line or a skipped run is newer than the newest run shown. That line can be a newer run.
- The log does not hold all calls of the newest run. The log holds at most 200 calls of a run.
- The config sets `"log": false`. `runs` says so in its first line.
- `runs` cannot read the config of `--config`.

### Compare call times

Use `--by` to summarize all matching runs in both log files. Add `--last` to limit the summary to the newest matching runs.

```sh
npx -y toolscript-mcp runs --by server --since 1d
npx -y toolscript-mcp runs --by tool --server demo --last 50
npx -y toolscript-mcp runs --by day
```

Each row gives counts of logged calls, successes and failures. It groups failures by class or by error code when the class is absent.
The median (p50) and nearest-rank p95 use call times in milliseconds. Unreadable calls count as failures and add no time sample.
Days use the run time in UTC. The exit code follows the same rule as `runs`.

The next line compares median run times with and without saved functions. It gives the sample size for each group.
The five slowest runs show up to eight tools each in log order. With `--server`, only matching calls appear.
Run times always cover the whole program.

### JSON run summary

Use `--json` to get one JSON object on stderr. The default group is `server`.
For example, save the report for a script or dashboard with the installed command.

```sh
toolscript-mcp runs --by tool --since 1d --json 2> report.json
```

- `version` is 1. Each item in `groups` gives the name, counts, `failures` by class or code, `p50Ms` and `p95Ms`.
- `withFunctions` and `withoutFunctions` give run counts and medians. A missing time is `null`.
- `slowest` lists up to five runs. Each has up to eight tool names and a `truncated` flag.
- `skipped` counts unreadable lines and future runs. `partialRuns` counts runs with omitted calls.
- `confirmed` follows the exit code. A false value can indicate a failed call, no data, or a log that is off.

If the command cannot read the log or rejects the options, it prints a diagnostic instead of JSON.

## onboard

`toolscript-mcp onboard` guides a first setup in Claude Code, one step at a time. It needs package 1.1.0 or later. It prints to stderr, as `init` does.

- `toolscript-mcp onboard [--server <key>] [--config <path>]` prints what it found and one next step.
- `toolscript-mcp onboard verify` checks a marked run with the selected config and server.
- `toolscript-mcp onboard reset` removes the checkpoint and nothing else.

`onboard` writes one file: the checkpoint `~/.toolscript-mcp/onboard.json`. It writes no config and no client file, and it installs nothing.
Each other change is a command that it prints for you to run. A command is alone on its line, with 4 spaces before it, and starts with
`node`, `npx`, `claude` or `pushd`. The commands are those of [init](#init), `claude mcp add` and `onboard verify`.
`onboard` starts no server. It prints server keys, a scope, counts and the path of the config. It never prints an env value, a header value,
an argument, a token or text of a client file.

The checkpoint holds an attempt id and one of three states:

- `discovered`: `onboard` found the clients and the config, and a step is left.
- `configured`: Claude Code starts toolscript-mcp, and the config has the server to check. A restart of Claude Code is next. A file cannot show that a restart happened, so no state claims it.
- `ready`: a run of a new session proved the setup.

`onboard` never lowers a state. A second `onboard` prints the same step and leaves the checkpoint as it is. In the state `ready`, it prints one line.
A checkpoint that is not valid, or is larger than 4 KiB, counts as no checkpoint. `onboard` replaces it.

In the state `configured`, `onboard` prints a marker line, `// toolscript-onboard <id>`. Restart Claude Code. In the new session, give a task
that calls a tool of the chosen server. The first line of the `run_code` program must be exactly the marker line. A server that started before the
attempt does not know the id, so it cannot stamp a run. A later server with the same config file and content can stamp a run.
It writes `attempt` in the [run log](configuration.md#run-log) only for a program with that marker.

The checkpoint records hashes of the config text and the ToolScript launch entry. The log holds neither hash.
Verification checks both again, even after success. A marked run proves the ToolScript route. It cannot prove which client sent the program.
If you edit the config or registration, run `onboard reset` and then `onboard` again.
Use the same steps for a configured or ready checkpoint from an earlier version.

`onboard verify` exits 0 and writes `ready` only for a run with the id of this attempt that ended `done`. The run must call a tool of the chosen server.
Each call of that server must have worked. The log must list every call. No unreadable line or line from the future can follow the run.
`--since` plays no part. For the demo server, it also prints the expected counts of the demo task. Each miss has one line with its next step:

```text
not ready: no run of this attempt is in the run log.
Restart Claude Code, then give it a task whose run_code program starts with this line:
  // toolscript-onboard <id>
```

If the config sets `"log": false`, no run is recorded. `onboard verify` then prints:

```text
unverified: "log" is false in the config, so no run is recorded and no run can prove the restart. Set it to true, run onboard reset, then run onboard again.
```

`--server <key>` chooses the server to check. The default is `demo`, or the first server of the config. An attempt checks one server. If you pass another key,
`onboard` refuses and names `onboard reset`. A reset gives a new attempt.

`onboard` stops with one line and exit 1 for these cases. It changes nothing in them.

- An entry `toolscript` is in the project scope of Claude Code.
- The name `toolscript` is in more than one scope.
- A client file does not parse.
- A shell can change the config path.

The exit code is 2 for a usage error.

### onboard tasks

`toolscript-mcp onboard tasks` finds the build and test commands of the current folder and prints them as
[named tasks](workspace.md#named-tasks) of the built-in Workspace. Without `--apply` it is a dry run. It reads files and the config, runs no
command, starts no server, uses no network and writes nothing. It takes `--config <path>` and `--help`.

It proposes these commands:

- For each `package.json`: `npm run` of the scripts `build`, `test`, `typecheck`, `lint` and `check`. No other script is proposed.
  A `pre` or `post` script of one of them runs too, so it is printed with it.
- For each `.sln` and `.slnx` file: `dotnet build <file>` and `dotnet test <file>`. The dry run says when `dotnet` is not on `PATH`.

On Windows, `npm` is a `.cmd` file, which a task cannot start. The command is then `node` with the `npm-cli.js` in the folder of
`node.exe`. Both are real paths, so no link of a version manager is in the command. If that file is not there, no script is proposed. A folder with a `pnpm-lock.yaml` or `yarn.lock` in it or above it,
up to the root of its git repository, gets no script. One line says why.

The script that `npm init` writes for `test` is not proposed.

A name holds the folder or solution and the verb, without accents, and the verb stays at its end. A long or shared name also holds 6 characters of
a hash. That hash comes from the folder, the file and the verb, so a new version of Node keeps the names.

First it says which config and which root entry takes the tasks, why apply refuses, and the command that adds them.
Then it prints one time that each task gets `"background": true` and `"timeoutSeconds": 600`. Each task is one line with the name,
the folder, the exact command array and the script. On Windows, the path of `node` and `npm-cli.js` prints one time as `npm is [...]`.
In a task line, `npm + [...]` stands for those two words and the words after them. The last line is a hash of the plan.
It changes when an input file or a task changes, with another `--config`, and when the config changes what the dry run says:
the root entry of the folder or above it, another root, `exclude`, `skip` or `gitignore`.

When the root entry has no room for each task, the command takes `build` and `test` tasks first.

It reads the current folder and at most 3 levels below it, at most 50 files, for at most 2 seconds. It says when a bound ended the scan.
It does not enter `node_modules`, the other folders that Workspace `search` skips by default, or a folder whose name starts with a dot.
It does not follow a link, and it skips a file over 1 MiB. It reports a link with an input name, and at most 10 links to folders.
Names and script text are printed as quoted strings, cut at 200 characters. No line of the output holds a control character.

#### Add the tasks

The plugin skill `/toolscript:workspace tasks` runs these steps and asks before each one. To read a long task from a client
with a 60-second limit, use the [program](workspace.md#read-a-task-behind-a-60-second-limit).

`toolscript-mcp onboard tasks --apply --take <name,name> --plan <hash> [--config <path>]` writes the named tasks of the dry run into the
config. Run it in the same folder. It adds nothing else: no allow rule, and no change to a client file. Every other key of the config
stays, the file keeps its mode, and none of its other content is printed. A config that does not exist is made.

The tasks go into the `workspace.roots` entry of the current folder. With no such entry, apply adds one. It has `"write": true` only when
the entry that holds the folder has it, and is read-only otherwise. A session in the folder then has the tasks of its own entry, not of
the entry above it. The dry run says what changes for a session that starts somewhere else. When the tasks are in, apply prints the
[`allow`](#check-a-server-and-a-run) command for `start_task` and says to restart the client. When a policy rule allows or
denies `start_task` already, both runs say so, and apply prints no `allow` command.
Run the same command again and it says `No change`, with exit code 0.
A task of the entry with the same folder and command under another name is there already, and apply adds no copy of it.
If that task has no `"background": true`, both runs say so: add the key and `"timeoutSeconds"` by hand, or remove the task.
A task that differs only by the path of the program, as after a new version of Node, is not replaced. Remove it and run
`onboard tasks` again. A task whose `timeoutSeconds` you raised is still there already.
To take more tasks, the same hash works only when the first apply made the root entry. Else do a new dry run.

It writes nothing and ends with exit code 2 when:

- `--take` or `--plan` is missing, or a name is not in the plan.
- The hash does not match the files and the config as they are now, and a taken task is not there yet.
- The config does not parse, or its `workspace` section has an error.
- The folder cannot be a root: your home folder or a folder that holds it, a drive root, or a folder that Workspace never opens.
  The [root rules](workspace.md#turn-it-on) apply.
- The config has `workspace.exclude` globs that a new entry reads in another way, so that it can hide less.
- The entry has another task with a taken name, or the new tasks make it more than 32.
- The command of a taken task is not on `PATH`.
- A client entry for this config runs a pinned version before 1.1.6, such as `toolscript-mcp@1.1.5`. That version refuses the
  whole config because of `"background"`. Apply names the entry.
- The config changed while apply ran, or another apply holds its lock.

Exit code 1: the file cannot be written.

## skills export and skills remove

`toolscript-mcp skills export` writes your [saved functions](configuration.md#saved-functions) as local skill folders of a client. Use it where the client hides MCP skills, such as a Team login of Claude Code. It needs package 1.1.1 or later and prints to stderr.

- `toolscript-mcp skills export [--to user|project|<absolute folder>] [--apply]` plans the skills and, with `--apply`, writes them.
- `toolscript-mcp skills remove [--to user|project|<absolute folder>] [--apply]` removes what `export` wrote.

`--to user` is the default. It is the `skills` folder of `CLAUDE_CONFIG_DIR`, or of `~/.claude` when that variable is not set. `--to project` is `.claude/skills` of the current folder. A repository shares that folder, so the dry run says so. `--to <absolute folder>` must exist. The default and `project` folders are made by `--apply`.

Without `--apply`, a command writes nothing. It prints the action for each skill and the whole description that loads in every session. It also prints the total of characters and the command that applies the plan:

```text
skills export, a dry run: nothing is written
target: /home/ada/.claude/skills (user)
  create    toolscript-release-triage
            description: Triage the issues of one release, with the owners of the ones that block the cut.
total: 91 characters of names and descriptions that every session of the client loads (the cap is 1,000)
To do this, run:
    npx -y toolscript-mcp skills export --to user --apply
```

The actions are `create`, `update`, `unchanged`, `skip` with the reason, and `remove`. A function gets a skill only when its description passes the [rules of a skill description](skills.md#a-skill-for-each-saved-function). At most 8 skills and 1,000 characters of names and descriptions are written, in name order. The other functions are named as not exported, a function with the line `skill: off` among them with the reason `skill off`. A function that was exported and then got the line has `remove` at the next export, and `doctor` shows `no longer its own skill` until then. A description that names a server tool, such as `mcp__<server>__<tool>`, is not exported, because a repository can share the folder. No hint file is exported.

What is written is one file, `<target>/toolscript-<name>/SKILL.md`, for each function. The prefix keeps the folders apart from your own skills. The file is a pointer: the description, one call block, and a line that says to run it with the `run_code` tool of toolscript-mcp. The call block names the parameters and nothing else, such as `return await lib.<name>({ a: …, b: … })`. It holds no code, no default value and no path, because a repository can share the folder. The code stays in the function folder, where the policy checks each call. A changed function needs no new approval of a second copy.

The manifest `~/.toolscript-mcp/skills-export.json` lists each file that was written, with the SHA-256 of the file and of its function file. The command reads it as untrusted text. A manifest that is cut, larger than 64 KiB, or not in its form stops the command with nothing changed.

The commands never overwrite and never remove what they did not write:

- A folder that exists and is not in the manifest is yours. The action is `skip`.
- A file whose SHA-256 is not the one in the manifest was changed by hand. It is kept by `export` and by `remove`, and the line names it. There is no `--force`.
- A folder or a `SKILL.md` that is a link or a junction is refused.
- A create is exclusive. An update and a removal move the old file aside first and check its hash there. A file that was swapped in after the plan is put back and kept.
- A function that is gone, or that lost its own skill, gets a `remove` in the next `export`.
- `remove` deletes each file with the hash of the manifest. It then removes the folder only when it is empty, never with a recursive delete. The manifest also names the folders that `export` made, such as `.claude/skills` of a project with no `.claude`. When no skill of ours is left, `remove` takes those folders when they are empty, deepest first, with `rmdir` only. After it, the files outside our folders are as they were before the first `export`.

A second `--apply` with nothing to change writes no file. Two commands at once are safe. The second one cannot take the lock file, so it stops at once, changes nothing and says so. A run reads the manifest only under that lock.

Another process can block a save of the manifest, such as a scanner that holds the file open on Windows. The save is tried again for 2 seconds. If it still fails, the command undoes the change that the manifest does not record. A created file is removed, and a file that was moved aside is put back. It exits with 1 and names the manifest. Nothing is changed for that skill.

An update or a removal moves the old file aside under the name `SKILL.md.<pid>.<id>.aside` for a moment. A command that was stopped at that moment can leave such a file. `export`, `remove` and `doctor` name it and never delete it. Check it, then delete it or put it back by hand.

The exit code is 2 for a usage error and 1 when a step failed.

On a login that shows MCP skills, an exported skill shows twice, as `toolscript:<name>` and `toolscript-<name>`. Export only where MCP skills are hidden, or set `TOOLSCRIPT_SKILLS=0`. [Doctor](#doctor) prints a `skills-export` line when the manifest exists.

## hints list, approve and discard

`toolscript-mcp hints` is how you read, approve or discard a hint that the model proposed with `add_hint` (see [Hint proposals](skills.md#hint-proposals)). It prints to stderr, also the list and the dry runs. A command with no file name prints the usage line. It reads `~/.toolscript-mcp/hints/pending/`. For an approval it also reads the hint files, the person's and the bundled ones, to find the target. It reads no config, no client file, no server and no network.

- `toolscript-mcp hints list` shows at most 32 proposals in name order, then `and N more`. Each has the file name, the server, the tools, the hint, the why and the flags. Then it prints one example pair of dry-run commands, for the first proposal. Use the same two commands with the file name of any other proposal.
- `toolscript-mcp hints approve <file> [--as <name>] [--replace <n>:<hash>] [--apply]` adds the hint to a hint file of the person. By default that is the file that already reaches the server of the proposal by its `servers` or `identify` line: the person's files first, then the bundled ones, each in name order. So a proposal for `atlassian` goes to `jira.md`, which is the skill `jira-hints`. When no file reaches the server, it is `<server>.md`, with the front matter `servers: ["<server>"]`. The tools go into the text of the bullet, as `- (getJiraIssue, searchJiraIssuesUsingJql) text`. They are never in a file name or in the front matter. So the hint reaches the whole server. `--as <name>` picks the file: a plain name of 1 to 40 characters from `a-z`, `0-9` and `-`, with no extension, never a path and not `pending`. A new file is an exclusive create. An existing file gets one more bullet through a temp file and a rename. Every other line stays, its front matter too, unless you pass `--replace`. When the proposal names tools, the dry run lists the bullets of the target file that name the same tools, as `1. may conflict: ...`. The first line of the body is 1. A bullet that is indented under another bullet has no number of its own: it belongs to the hint above it. A server that changed an argument leaves an old bullet that the new one contradicts. Each listed line ends with its `--replace <n>:<hash>`, where the hash is 8 hex characters of the SHA-256 of that bullet. `--replace <n>:<hash>` is yours to choose on the run with `--apply`: the new bullet takes the place of bullet `n`. Only that bullet's line and the indented lines under it change. Every other line stays byte for byte: headings, blank lines and the line ends of the file. The proposal never picks the line, because it is untrusted text. The command exits 2 and changes nothing in these cases. `n` is not a bullet of the file. The hash is missing, or no longer matches because the file changed since the dry run. The bullet has a line under it that is not indented, such as a heading. A heading that has a number cannot be replaced. A hand-typed `--replace 2` with no hash is refused. When the file holds the new bullet already, an approve that runs again changes nothing and only removes the proposal. The write is the same temp file and rename, under the same lock. The file has no `why`, flag, `kind` or `seen` line. Then the command removes the proposal. The dry run says `goes to jira.md (skill jira-hints, new file)` or `appended`, names the other files that reach the server, and says `use --as <name> for another file`.
- `toolscript-mcp hints discard <file> [--apply]` removes that one proposal file.

`<file>` is the file name that `list` shows, and nothing else. A separator, `..`, a drive or a path is exit 2. Without `--apply`, a command changes no byte and prints the command with `--apply`. An approved hint loads as a skill at the next start of toolscript-mcp.

A proposal file is untrusted. `approve` takes it only when all of these hold:

- Its name is `<name>--<id>.md`, and it is a regular file of at most 8,192 bytes in valid UTF-8.
- It names one server and no `identify` list.
- Its one bullet and its `why` pass the checks of `add_hint`.

Otherwise `list` names the file and a fixed reason, never its text, and `approve` refuses it. `discard` works on any regular file with a matching name.

`approve --apply` refuses and writes nothing in three cases:

- The target is a link or a folder.
- The new file is over 65,536 bytes, or its body is over 8,000 characters.
- A new file is the 65th `*.md` of `hints/`.

A second `approve --apply` of a proposal that is gone is exit 2. A run that stopped between the write and the remove adds no second bullet at the next run. One lock file keeps two of these commands from changing the folder at once. The slower one says `another hints command is running` and exits 1.

A hint file that another program holds open (on Windows) is not an error of the proposal: the command says that the file is in use by another program, to close it and run the command again, and that the proposal stays. It exits 1.

The exit code is 0 for a done run or a dry run. It is 2 for a usage error or a refusal, and 1 for a file error. [`doctor`](#doctor) has a `hints` line, such as `2 proposals wait: toolscript-mcp hints list`, only while a proposal waits.

## functions check and functions try

`toolscript-mcp functions check` and `functions try` test a [saved function](configuration.md#saved-functions) from one file before you save it. They need package 1.1.1 or later and print to stderr. They write no function file and no config.

- `toolscript-mcp functions check <file> [--config <path>]` reads the file and prints what it finds. It starts no server.
- `toolscript-mcp functions try <file> [--args <json file>] [--writes] [--config <path>]` runs `return await lib.<name>(<args>)` once in the real sandbox, with the function taken from the file.

The file is read as untrusted text. It must be a regular file, never a link, of at most 65,536 bytes of UTF-8. A `\r\n` is read as `\n`. The file is a function file with the format of [Saved functions](configuration.md#saved-functions). A file that is not exits 1 with the reason. So does code that does not compile: both commands parse it, never run it, and give the message and the line in the file, with no source line.

`check` prints these lines:

```text
function: digest
call: lib.digest({ release: … })
description: no description of its own: its description is shorter than 20 characters
sha256: 9f2c…
tools: mcp__tracker__list allow, mcp__tracker__get ask
names built at run time: no
```

The `call` line names the parameters and shows no default value. The `description` line says `skill off` for a function with that field, or whether the description is one of its own. The `sha256` line is the hash of the bytes of the file, so a draft and the same bytes saved have one hash. Each tool that the code names as a literal gets the decision of the policy. A name built at run time is named, because only an `allow` rule lets it run.

A name that a file of the function folder holds is an error, unless it is the file that a session runs: the first file in name order. A file past the 64 files that the reader takes is refused, because a session never loads it. So one command checks a draft before you save it and the saved file after.

`try` runs the checks of `check`, then one program. The program passes the check before a run, the policy and the guard as a program of a session does. The command cannot ask you, so these refuse the run and make no call:

- A tool under an `ask` rule, and a tool that needs a person at each run.
- A name built at run time.
- A tool under a `deny` rule. The text names `lib.<name>`.

The draft grants nothing. It is not an allow rule and it is not an approval.

`--args` names a file with one JSON object of at most 4,096 bytes. Without it, the function gets `{}`.

Without `--writes`, a function that names a tool that its server does not mark read-only is not run. The line names the tools and the flag. The mark is read again at each call. A tool that its server adds or unmarks during the trial is refused at the call. So a trial changes nothing downstream unless you ask.

`try` connects only the servers whose tools the code names as literals. A server that needs an OAuth login prints the login command and exits 1. It starts no login.

The output is `ok` or `failed` with the seconds, the calls for each tool, the result and the SHA-256 of the file. The result is shown as printable text and cut at 2,000 characters. A failure in the function gives the error text of a run. The output never holds the code, an argument value, an `env` value, a header or a token. The exit code is 0 for `ok` and 2 for a usage error. It is 1 for a check that failed, a run that failed or a run that was not made.

## virtual list and virtual check

These commands read the [virtual servers](configuration.md#virtual-servers) of the config. They need package 1.1.7 or later. They start no server and write nothing.

- `toolscript-mcp virtual list [--config <path>]` prints one line for each view: name, number of servers, number of tools and description.
- `toolscript-mcp virtual check [<name>] [--config <path>]` prints the problems of the views.

`virtual list` names each client entry that selects a view, by its name, client and scope. It reads the client files that `init` reads.
The number of tools comes from the stored tool lists. Only a [lazy server](sharing.md) has a stored list. The number is the sum of the known lists, and the line says how many servers are not counted, such as `61 tools, 2 servers not counted`. With no list, it says `tools not counted`.

A client entry of this config is one that starts toolscript-mcp with it, by `--config`, `TOOLSCRIPT_CONFIG` of the entry or the usual place. The commands look at the path of no other entry. A network path is compared as text, so that a `.mcp.json` of a repository cannot make them contact a host.

`virtual check` reports these problems and exits 1:

- A fault in the config that stops a start.
- A name that the config does not have.
- A view of which every server has errors in the config.
- A client entry that selects a view that the config does not have, or gives `--virtual` two times.
- A client entry that runs a version older than 1.1.7: a pin, a range, or an installed copy. Such a version does not start with the key `virtual`.

The check does not recognise a renamed clone, a tarball URL or a `github:` spec as an old version.

It warns when a view holds a bridge, the Workspace tasks, or a tool with a name such as `bash`, `run_command`, `fetch` or `http_request`.
A warning does not change the exit code. The check of tool names uses the stored lists only.

A line `not checked:` names each thing that the check did not judge. Examples are a client file that is not valid JSON and a server with no stored tool list. A value with a variable and a version that the entry does not show are two more.
With no problem, the last line says `no problem found` and counts those things and the warnings.

In a shell, `run --virtual <name>` runs a program in a view, and `tools <server> --virtual <name>` lists a server of a view.
The flag wins over `TOOLSCRIPT_VIRTUAL`, and two flags are refused. `functions try` takes the variable only.
A program that names a server outside the view exits 1, and no server connects. So does `run --fn` or `functions try` for a function that the view leaves out: the message names the server.

## run

`toolscript-mcp run` runs a program that you have, with no model. It costs no tokens. It needs package 1.1.6 or later.

- `toolscript-mcp run <file.js> [--args <json file>] [--writes] [--timeout <seconds>] [--virtual <name>] [--config <path>]` runs the program of a file, as `run_code` runs it. `lib.<name>` works.
- `toolscript-mcp run --fn <name> [--args <json file>] [--writes] [--timeout <seconds>] [--virtual <name>] [--config <path>]` runs a [saved function](configuration.md#saved-functions) one time.

In a program file, `args` holds the object of `--args`, or `{}` without the flag. A saved function gets the object as its argument. The file of `--args` holds one JSON object of at most 4,096 bytes. A program file is a regular file, never a link, of at most 65,536 bytes of UTF-8.

### The output

- stdout holds only the result: one JSON value and a line end. A program that returns nothing prints `null`.
- stderr gets the console lines of the program, the calls of each tool, the folder of `saveFile` and the error text.
- The result is never cut. Past 16,777,216 characters of JSON, the run prints nothing on stdout and exits 1.

| Exit code | Meaning |
|---|---|
| 0 | The program returned a result. |
| 1 | The program failed, the run was refused, or a server did not connect. |
| 2 | The command line is wrong. |
| 129, 130, 143 | `SIGHUP`, `SIGINT` (Ctrl+C) or `SIGTERM` stopped the run. |

### What runs

The program runs in the sandbox of a session, with the check before a run, the policy and the guard. The command cannot ask you. So these refuse the run:

- A tool under an `ask` rule or a `deny` rule. No server connects.
- A name of a tool that the program builds at run time. No server connects.
- A tool that needs a person at each run. No call is made.

For a tool that `allow` can permit, the refusal prints the `allow` command. That command shows the change, and prints the command that writes it.

Without `--writes`, a program that names a tool that its server does not mark read-only does not run. `--writes` does not change the policy.

The command connects only the servers whose tools the code names as literals. It starts no login. A server with OAuth needs `toolscript-mcp login <server>` on the same machine first. A run writes one line to the run log, so `runs` and `gain` count it. `"log": false` turns this off. The files of `saveFile` go to `~/.toolscript-mcp/files/`, as in a session, and a server [removes them after 7 days](configuration.md#old-files-of-savefile).

A program has the time limit of a session, `sandbox.timeoutSeconds`. `--timeout` sets another limit for the whole program, from 1 to 3600 seconds. At the limit, the run exits 1. The limit covers the program. The connect to the servers comes before it and takes at most 30 seconds. The limit of a single call, `sandbox.callTimeoutSeconds`, does not change. The built-in Workspace takes its root from the folder where you run the command.

A [background task](workspace.md#background-tasks) ends with the run, also in `functions try`. Read it with `read_task` in the same program until it exits, and set `--timeout`.

### In a shell

```sh
npx -y toolscript-mcp run open-issues.js --args release.json | jq -r '.issues[].title'
```

### Wait for a build

A program can wait with no model. It reads the state, sleeps and reads again. To make the command exit 1, throw an error.

```js
// wait-for-build.js
for (;;) {
  const build = await call("mcp__ci__get_build", { id: args.id })
  if (build.status === "completed") {
    if (build.result !== "succeeded") throw new Error("the build ended " + build.result)
    return build
  }
  await sleep(30000)
}
```

The file `build.json` holds `{"id": 1234}`. The shell stops when the build fails or the wait is longer than 30 minutes.

```sh
npx -y toolscript-mcp run wait-for-build.js --args build.json --timeout 1800 > result.json || exit 1
```

The names of the server, the tool and the fields are examples. Use those of your server.

### In a git hook

Put this in `.git/hooks/pre-commit` and make the file executable. A commit stops when the check fails. `check.js` returns an object with the field `ok`.

```sh
#!/bin/sh
out=$(npx -y toolscript-mcp run tools/check.js) || exit 1
printf '%s' "$out" | jq -e '.ok' >/dev/null
```

### In a scheduled job

This `crontab` line runs each day at 07:00. It keeps the old report when the run fails.

```text
0 7 * * * cd "$HOME/reports" && npx -y toolscript-mcp run report.js > report.tmp 2>> report.log && mv report.tmp report.json
```

`cron` has a short `PATH`. If it does not find `npx`, give the full path of `npx`.

### In GitHub Actions

Commit the program and a config file. Put each secret in the repository settings, and name it in the config as `${NAME}`. A hosted runner is new for each job, so it has no OAuth login. Use a server that takes its token from a variable.

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: actions/setup-node@v4
    with:
      node-version: 24
  - run: npx -y toolscript-mcp run ci/report.js --config ci/toolscript.json > report.json
    env:
      TRACKER_TOKEN: ${{ secrets.TRACKER_TOKEN }}
```

## gain

Run `toolscript-mcp gain [--daily | --weekly | --monthly | --graph] [--server <key>] [--json]` to estimate how much tool result text your programs keep out of context.
The command reads the saved history and the current and previous run logs across projects under your account.
It prints the estimated tokens saved first.
Then it prints how many runs it measured in the window and how many log entries it skipped.
The last line gives the size of the tool results and of the text returned to the model.
With no measured run it prints only the coverage line and a hint.
The hint says to run a program that calls a text tool, with the run log on.
This is a full report:

```
Estimated tokens saved: 11.5M (96.9% less result text)
Measured 768 text-only runs in the last 90 days (since 2026-09-17, local time). Skipped 8,909 log entries.
Tool results: 47.4 MB. Returned to the model: 1.5 MB.
```

### Views

Add one view flag to see the score over time. The window, the days and the totals are those of the plain report, below.
Only one view at a time: two of `--daily`, `--weekly`, `--monthly` and `--graph`, or `--graph` with `--json`, exit 2 with the usage line.

`--daily`, `--weekly` and `--monthly` print one table, oldest first, with only the buckets that hold a run, and a total line.
A week starts on Monday and is named by that date. A month is `YYYY-MM`. The days are local days.
The first and the last week or month can be partial: they hold only the days of the window.
A bucket's tokens and percent come from its own bytes. The total line comes from the total bytes. So the buckets can differ from the total by a few tokens.

```
Tokens saved by week in the last 90 days (since 2026-09-24).
week of (local time)  runs  tool results  returned  tokens saved  saved
2026-12-14               3       12.0 KB     800 B          2.8K  93.3%
2026-12-21               1        1.0 KB    1.0 KB             0   0.0%
total                    4       13.0 KB    1.8 KB          2.8K  86.2%
```

`--graph` prints one line for each of the last 30 days of the window, days without a run included. Each line has a bar of `#` and the tokens saved.
The longest bar has 40 characters and stands for the best day (the header line gives its size). A day with a value above 0 has at least one `#`. A day with 0 or a loss has none, and its number still shows.
A window of fewer than 30 days shows that many lines.

```
Tokens saved per day, last 30 days (local time). Longest bar (40 #): 10.0M.
...
2026-12-10 ######################################## 10.0M
2026-12-11 #                                        100
...
```

The sample cuts days (`...`). A real graph has all 30 lines. A run of a zone ahead can hold the day after today: the graph then ends on that day. It drops its oldest day when the window has 30 days or more.

`--server <key>` takes only the runs that called that server, in every view and in `--json`. A run that called two servers counts for both, so the counts of two servers can add up to more than the total.
The bytes of a run are not split between its servers. A `--server` view misses the runs in the "other" set: a run with more than 8 servers, or the 17th and later server set of a day. A key that is not a server key (letters, digits, `-`, `_`, at most 64 characters) exits 2. A key with no run in the window prints the no-run text that names it and exits 0.

`--json` always has `view` (`total`, `daily`, `weekly` or `monthly`), `dayZone: "local"`, `days`, `since` and `until`, and `server` when `--server` is given. A table view also has `buckets`: a list of `key` and the same exact numbers as the total.

### The window and the history

The score covers the last 90 days, the local today and the 89 days before it.
The run log rotates at 5 MiB, and the file that a rotation overwrites used to leave the score in one chunk.
Now the run that rotates the log first adds the runs of that file to the history `~/.toolscript-mcp/learned/gain.json`.
The history holds counts only: a local date, the sorted server keys that the runs called, and the number of runs, skipped runs and bytes.
It holds no tool name, argument, result, program text, path or error text. It is written only at a rotation and by `--reset`, under a lock, with mode 0600.
Set `TOOLSCRIPT_GAIN_DAYS` (a whole number from 1 to 730) to change the window.
Another value gives 90 and one line that says so.
The host that rotates the log cuts the history with the variable in the `env` of its MCP entry. The shell that runs `gain` sets the window that it shows.
It is an environment variable and never a config key.

A day is a local calendar day: the local date of the run's time, in the zone of the process that cuts it.
The runs that are still in a log file are cut when you run `gain`, in your zone.
A row of the history keeps the day of the process that folded it and is never cut again.
So two sessions in different zones, or a person who moves, can show the runs near midnight one day off for the other zone. The totals stay exact.
Days count as calendar days: a day of 23 or 25 hours at a change of the clock is one day.
`toolscript-mcp runs --by day` stays in UTC, because `runs` is a log view for debugging and `gain` is a score for a person.

### Reset

`toolscript-mcp gain --reset` sets the count back to zero.
It asks `[y/N]` on a terminal, and only `y` or `yes` resets.
With no terminal it changes nothing, names `--yes` and exits 2. `--reset --yes` resets without the question.
`--reset` takes no other flag. It writes the time of the reset into the history and empties its rows.
It never changes the run log: the lines stay for `runs` and `onboard verify`, and `gain` skips every line at or before the reset time.
A clock that was set back after a reset makes `gain` skip the lines dated before the reset time.

### What the history cannot do

- A host older than this version on the same HOME rotates the log without a fold: the runs of that file leave the score.
- The run log keeps its raw lines as before. `gain --reset` and `TOOLSCRIPT_GAIN_DAYS` do not delete them.
- A history that is unreadable, from a newer version, or a run log file over 16 MiB is not folded. The host logs one line and rotates the log as before, and the runs of that file leave the score.
- A history that is not JSON counts as empty and `gain` says so. The next fold replaces it.
- The fold reads and parses the old log file once at each rotation, in the run that rotates it: about 0.3 s for 5 MiB. A file over 16 MiB is not folded (one stderr line).
- A lock file `~/.toolscript-mcp/gain.lock` that is not a regular file means no fold: the log rotates, with one stderr line.
- If another process takes the lock over during a fold, the log is not rotated that time, with one stderr line. No run is counted twice.
- A line of the two log files that is not a run has no day, so it is not in the window. `gain` says how many there are on one line, and `--json` has `unreadable`. They are not in `skipped`, which counts only runs without byte counts.
- When another process holds the lock for 2 seconds, the run appends its line and the log passes its size by a few lines. The next run tries again.
- A run written by a process that stalled across more than one rotation of the run log can be missing from the gain count. It is never counted twice.
- An old log file whose runs have no usable id (a hand-made file) is not folded: its runs leave the score, with one stderr line.

### The numbers

Sizes use decimal units (1 KB is 1,000 bytes) with one decimal. Sizes and token counts below 1,000 are exact. A token count uses K, M and B (billion).
With `--json` the command prints one JSON object on stderr with the exact numbers.
It has `version` (1), `measured`, `skipped`, `downstreamBytes`, `returnedBytes`, `bytesPerToken` (4) and `tokensSaved`.
It also has `reductionPercent`, with one decimal, or `null` when the tool results had no bytes.
The window is in `days`, `since` and `until` (local dates), `view` (`total`) and `dayZone` (`local`). `unreadable` counts the log lines that are not runs.

The baseline counts the UTF-8 bytes in the text blocks of every downstream reply.
A structured copy of the same result adds no bytes.
The returned count includes the full text of the final reply, with the footer and any notes.
The command divides each byte total by four (about four UTF-8 bytes per token) and rounds up before it subtracts.
A negative value means the returned text took more space.

The estimate covers successful programs with at least one nested call and only text replies.
It skips runs with a failed call, a recall or a media block, and old log entries without byte counts.
The estimate excludes prompts, schemas, program source, model output and provider charges.
With `"log": false`, new runs add no measurements.
