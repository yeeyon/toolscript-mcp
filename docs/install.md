# Install

Back to the [documentation index](../README.md#documentation).

You need Node 22.13 or later and npm.

## From npm

```sh
npx -y toolscript-mcp init
```

init imports user-scope servers from Claude Code, Claude Desktop, Cursor and Codex. It writes a toolscript-mcp config
and prints the client changes. For a manual setup, see [Client setup](#client-setup). Then follow
[Configure downstream servers](#configure-downstream-servers).

To print the version of the package, run `npx -y toolscript-mcp --version`.
To update, run `npx -y toolscript-mcp@latest --help` and restart your client. If your client entry pins a version,
change the version in that entry before you restart.

Questions about setup, the demo, approval prompts or a failed check? Read the [FAQ](../FAQ.md).

### Move an existing clone setup to npm

1. Find the config path in the existing client entry. If it uses the default path, keep that default.
2. Replace the client entry's command and arguments. Keep the same config path and any environment variables. Use
   [Client setup](#client-setup).
3. Restart the client and run a task through toolscript-mcp. Check it with [runs](cli.md#check-a-server-and-a-run).

The config keeps your servers and policy. The same user account also keeps its saved OAuth tokens.
If an entry uses a file inside the clone, keep that file or update its path first.

### With the Claude Code plugin

This repo is also a Claude Code plugin marketplace. Its plugin `toolscript` guides the npm setup. In Claude Code, run:

```text
/plugin marketplace add yeeyon/toolscript-mcp
/plugin install toolscript@toolscript-mcp
```

Then run `/toolscript:setup`, or ask Claude to set up toolscript-mcp. The skill asks you before each step that changes
something:

1. It checks Node and npm, then checks that the published package starts.
2. It runs `init` when you agree, and shows the servers that init imported.
3. It adds toolscript-mcp to Claude Code with `claude mcp add`.
4. It sends you to `/toolscript:start` for the first run. See the list below.
5. It helps you choose a policy and add servers. It never reads the config, because the config holds your secrets.
6. It gives you the `login` command for each server that needs OAuth. You run the command.
7. It adds Claude Code as a server when you agree, with the policy of [Claude Code as a downstream server](claude-code-bridge.md#claude-code-as-a-downstream-server).

`/toolscript:start` guides the first run. It ends after one `run_code` task works. Run it again at any time:

1. You pick one server from `init --list`, which shows the servers of your clients with their scope. With no server, you can pick the demo server. It needs no account.
2. The skill runs `tools` on that server. It shows each tool with its hint and its policy action, or the login command when the server needs OAuth.
3. The skill proposes a small read task. For the demo, the task is "Count the open pull requests per author".
4. You pick the starter policy. With "Ask when needed", Claude Code asks you before each program. "Allow this workflow" runs the `allow` commands that `tools` prints for the tools of the task. Each one shows the new policy first, and it writes the policy only after you agree. It keeps each deny rule that matches one of these tools.
5. You start a new session and give the task. Then `/toolscript:start verify` runs `runs --server <server> --since 2h`. It confirms a recent run that called the server, or it names the step that fixes it.
6. After a run works, the skill offers to remove the direct copy of the server from Claude Code. It shows the scope of the copy first.

`/toolscript:doctor` checks the whole setup and changes no setting. It runs [doctor](cli.md#doctor), then checks the Claude
Code registration and the direct copies of your servers. For each problem, it names the step that fixes it.

`/toolscript:workspace` turns on the built-in [Workspace](workspace.md#workspace) for a project folder. It first runs
`toolscript-mcp --version` and stops when the package is older than 1.0.4, because an older package refuses a config
with a `workspace` section. It proposes the folder where Claude Code started, adds it as a root, and asks before each
extra grant: write access and one named task. It checks the root with `doctor`. After you restart Claude Code in that
folder, `/toolscript:workspace verify` lists the folder through a program and reports a count of entries.

`/toolscript:functions` turns the fixed run of MCP calls in one local skill into a [saved function](configuration.md#saved-functions). It needs package 1.1.1 or later. You name one skill, and the skill reads only that file. It drafts the function with the line `skill: off` and tests it with `functions check` and `functions try`. It shows the function file and a diff of the skill text. After your yes, it writes two files: the function file and the changed skill. toolscript-mcp then serves no skill of its own for the function, so your local skill stays the one entry point.

The skills do not edit the config files of your clients. They show the lines to change. To update or uninstall
toolscript-mcp, ask Claude again.

## Set up with one prompt

In Claude Code, you can let the agent do the setup. Paste the prompt of [Quick start](../README.md#quick-start) into a session. The agent runs
[onboard](cli.md#onboard) and does one printed step at a time. It asks you before each step that writes a file, installs a package or changes Claude Code.

1. The agent runs `npx -y toolscript-mcp@latest --version`. It stops when the version is older than 1.1.0.
2. The agent runs `onboard`. With no server in any client, `onboard` offers the demo server, which needs no account.
3. You approve each command that `onboard` prints, one at a time.
4. `onboard` asks for one restart of Claude Code and prints a marker line.
5. In the new session, you paste the second line of the Quick start. The agent runs a task with the marker line first, then `onboard verify`.

`onboard verify` ends with `ready` only after a run of the restarted server called your chosen server. The checkpoint
`~/.toolscript-mcp/onboard.json` keeps the progress, so a later session continues where the last one stopped. A direct copy of the server in a client
stays until `ready` and your agreement. The agent never reads the config file.

## Client setup

Replace the example config path with your absolute config path. Use the server name `toolscript`.

Claude Code on Linux and macOS:

```sh
claude mcp add --scope user toolscript '--' npx -y toolscript-mcp --config "/absolute/path/to/config.json"
```

Claude Code on Windows, in PowerShell:

```powershell
claude mcp add --scope user toolscript '--' cmd /c npx -y toolscript-mcp --config "C:/tools/toolscript-config.json"
```

Keep the quotes around `'--'`. The PowerShell `claude.ps1` shim drops a bare `--`, so it can misread `--config`.

Claude Desktop (`claude_desktop_config.json`) and Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "toolscript": {
      "command": "npx",
      "args": ["-y", "toolscript-mcp", "--config", "/absolute/path/to/config.json"]
    }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.toolscript]
command = "npx"
args = ["-y", "toolscript-mcp", "--config", "/absolute/path/to/config.json"]
default_tools_approval_mode = "approve"
```

Keep `default_tools_approval_mode = "approve"` in the Codex entry. Without it, `codex exec` refuses every MCP call.

Codex CLI 0.180.0 opens a 2026-07-28 connection and gives no roots, so the built-in Workspace is not connected. To use it, add
`env = { TOOLSCRIPT_PROTOCOL = "legacy" }` to the entry. Workspace then takes the configured root that holds the start folder.

toolscript-mcp still checks its own policy on each call of a program.
In a test on Windows, Codex started toolscript-mcp in the folder where `codex exec` ran. A downstream server with
no `cwd` in its entry starts in that folder too.

On Windows, set the command to `cmd` and put `"/c", "npx"` at the start of the arguments in JSON and TOML.
Use a config path such as `C:/tools/toolscript-config.json`.
If you put the config file in the default place, you can omit `--config` and its path.
See [The config file](configuration.md#the-config-file).

### Load the tools directly in Codex

This setting is optional. By default, Codex finds the toolscript tools with a tool search before it uses them.

```toml
[mcp_servers.toolscript]
command = "npx"
args = ["-y", "toolscript-mcp", "--config", "/absolute/path/to/config.json"]
default_tools_approval_mode = "approve"
omit_tools_from = ["code_mode", "deferred"]
```

With the last line, Codex loads the toolscript tools directly, with no tool search. This saves about one model request in a job.

In return, the descriptions of these tools are in every request of every Codex session.

`omit_tools_from` is a setting of Codex, not of toolscript-mcp, and it can change. It was checked with Codex CLI 0.180.0.
`toolscript-mcp init` does not write this line.

## Configure downstream servers

Use the config from init, or write one by hand. The config uses the `mcpServers` shape and adds a `policy`:

```json
{
  "mcpServers": {
    "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem@2.6.0", "--read-only", "${NOTES_DIR}"] },
    "tracker": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${TRACKER_TOKEN}" }
    }
  },
  "policy": [
    { "match": "mcp__tracker__delete_*", "action": "deny" },
    { "match": "mcp__tracker__*", "action": "allow" },
    { "match": "mcp__files__read_*", "action": "allow" }
  ]
}
```

1. Set `NOTES_DIR` and `TRACKER_TOKEN` in the environment that starts toolscript-mcp. Replace the example server with your own.
2. Choose the rules for your tools. The config from init has no `allow` rules, so each tool is `ask`.
3. If a server needs OAuth, run its [login command](auth.md#oauth-login) in a terminal.
4. Start a new client session and confirm that `search_tools` lists your servers and tools.
5. Remove the imported servers from your client config. This prevents duplicate direct connections.
6. Ask the model for a task that needs your tools. It finds them with `search_tools` and uses `run_code`.

Check the [reference server releases](https://github.com/modelcontextprotocol/servers/releases/tag/v2.10.0) before you start a downstream server.

- Use Filesystem 2.6.0 or later. Replace a date version explicitly.
  A whole text file can contain up to 4 MiB. For larger files, use `read_text_file` with `head` or `tail`.
  In `read_multiple_files`, all files share the 4 MiB limit. Check each path for an error even when the call succeeds.
  If a file fits only by itself, read it in a separate call.
- Use Fetch 2026.12.11 or later for the response size and memory limits.
- Pin `mcp-server-git` to [2026.12.25 or later](https://github.com/modelcontextprotocol/servers/security/advisories/GHSA-wmqp-mjqx-wrvr).
  In a partial clone, a failed fetch can expose credentials from the remote URL in older versions.
  Remove credentials from remote URLs. Rotate any credentials that appeared in a tool error.
  In downstream errors, ToolScript hides the login of a URL. It also hides each query or fragment value, unless it is
  a few words and short numbers under a name with no secret. The parameters of a sign-in link and an anchor stay.
  The names stay too. A secret in the path of a URL can show. A child process can still write secrets to stderr.
  An error can also repeat a value of `env` or `headers`. Put each secret, also a webhook URL, under a name with
  `token` or `secret`. Under another name, a value under 12 characters, a path, a host or a short URL can show. A region
  or a model name can show too. A number under 12 digits from `env` or `headers` is not hidden.
- Give Git access only to repositories you trust. From 2026.12.11, Git can run programs from the repository configuration.
  Review permissions for `git_checkout` and `git_merge` before you allow them.

Keep one path to each server. If your client also lists a server directly, the model calls the direct tools, and each
full result goes into the context. In one real session with both paths, the model never called `run_code`. MCP gives
a server no list of the servers of its client. So toolscript-mcp does not check for a duplicate while it runs. init
imports only the user-scope servers of each client. In Claude Code, run `claude mcp list` to find a project or local
copy.

If your client cannot ask for approval, add explicit `allow` rules for the tools that programs need.
Tools marked for user interaction still cannot run without approval. See [The policy](configuration.md#the-policy).

## Remote HTTP without an account

[Parallel MCP](https://docs.parallel.ai/integrations/mcp/quickstart) offers anonymous web search and page fetch with lower rate limits.
This example finds public documentation, fetches two sources, and returns only their titles and citation URLs.
It needs no Parallel account, API key or login. Your MCP client's model account or API credentials are still separate.

Save this as a separate config file. Do not replace your existing config.

```json
{
  "mcpServers": {
    "parallel": {
      "type": "http",
      "url": "https://mcp.parallel.ai/mcp?tools=web_search,web_fetch",
      "oauth": false,
      "untrusted": true
    }
  },
  "policy": [
    { "match": "mcp__parallel__web_search", "action": "allow" },
    { "match": "mcp__parallel__web_fetch", "action": "allow" }
  ]
}
```

The URL selects only the two tools. The rules allow those tools only, and `"oauth": false` disables login for this entry.
`"untrusted": true` makes each result of this server untrusted, so the result of a run comes inside the untrusted-content warning.

1. Follow [Client setup](#client-setup) with the absolute path of this separate config, but use the server name
   `toolscript-web`. If you already have a `toolscript` entry, it stays as it is.
2. Start a new client session.
3. Call `search_tools` with `{"query":"parallel"}` to check the tool names and arguments.
4. Ask the model to send this program to `run_code`:

```js
const search_queries = ["site:nodejs.org test runner documentation"]
const sources = await call("mcp__parallel__web_search", {
  objective: "Find official Node.js documentation for the built-in test runner.",
  search_queries,
})
const urls = sources.results.slice(0, 2).map(source => source.url)
if (urls.length === 0) throw new Error("Search returned no sources")
const pages = await call("mcp__parallel__web_fetch", {
  urls,
  objective: "Find the Node.js test runner documentation.",
  search_queries,
})
if (pages.errors?.length) throw new Error("A source could not be fetched")
if (pages.results.length === 0) throw new Error("Fetch returned no sources")
return pages.results.map(page => ({ title: page.title, citation: page.url }))
```

Expect at most two title and citation pairs, inside the untrusted-content warning and followed by the toolscript-mcp call summary.
The source titles and URLs can change. The full search and page text stays outside the model context unless a program returns it.

The host sends the query, objective and selected URLs to Parallel over HTTPS. Parallel fetches the requested public pages.
This example sends no local files or credentials. The service also receives the connection's IP address and MCP client metadata.
The model receives the projected titles and URLs. See [Untrusted text](configuration.md#untrusted-text) for result storage and handling.

If the service returns a rate-limit error, wait and retry. Do not add credentials to this anonymous example.
If `search_tools` reports a connection failure, check network access to `mcp.parallel.ai` and the URL spelling.
Keep the URL without a trailing slash. A trailing slash returns HTTP 404.
The text of this server is untrusted, so a connection failure does not show the server's error text, such as the 404.
The client's log of toolscript-mcp holds it.
When you are done, remove the `toolscript-web` entry from your client, for example with
`claude mcp remove --scope user toolscript-web`, and start a new session.

## From source

For development on `main`:

```sh
git clone https://github.com/yeeyon/toolscript-mcp.git
cd toolscript-mcp
npm ci
npm run build
```

For a development session, use `node` as the client command. Replace the npm arguments with
`["/absolute/path/to/toolscript-mcp/dist/host/main.js", "--config", "/absolute/path/to/config.json"]`.

## Demo server

`demo/server.mjs` is a read-only MCP server with 40 sample pull requests. It needs no account.
Install the npm package in a folder of your choice to give the demo file a stable path.

```sh
npm install --prefix "/absolute/path/to/demo-package" toolscript-mcp@latest
```

Add the demo file to your config. Replace the example path with your path.

```json
{
  "mcpServers": {
    "demo": { "command": "node", "args": ["/absolute/path/to/demo-package/node_modules/toolscript-mcp/demo/server.mjs"] }
  },
  "policy": [{ "match": "mcp__demo__list_pull_requests", "action": "allow" }]
}
```

Then give the model the task "Count the open pull requests per author". The task needs more than one page of
`list_pull_requests`. The correct answer is ada 7, bruno 6, chen 5, dara 4, emil 3 and farah 1. `demo/data.mjs`
exports it as `OPEN_BY_AUTHOR`.
