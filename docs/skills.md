# Skills

Back to the [documentation index](../README.md#documentation).

## What toolscript-mcp serves

The hint notes of toolscript-mcp reach a model in two ways. `search_tools` shows them next to the tools that it finds, on every connection (see [Hints in search_tools](#hints-in-search_tools)). A client on the 2026-07-28 protocol can also find them as MCP Skills. The client loads the name and the description of each skill at the start. It reads the text of a skill only when it needs it.

A skill holds notes on how to call the tools of one server through `run_code`: arguments, result formats and limits. The notes help the model write a correct program. They are reference text and never ask for other actions.

toolscript-mcp reads only these files:

- The bundled hints of the package, for Jira and Atlassian and for Datadog. It checks the SHA-256 of each file against `hints/sha256.json`.
- The `*.md` files directly in `~/.toolscript-mcp/hints`. These are the hint files that you wrote or approved.
- The `*.md` files directly in `~/.toolscript-mcp/functions`. They are your saved functions, and each one can be a skill of its own (see [A skill for each saved function](#a-skill-for-each-saved-function)).

toolscript-mcp never reads the `pending/` folder, the hint folder of a project, a link or a file in a sub-folder. It reads at most 64 files from a folder, in name order. It skips a file over 65,536 bytes and a file that is not valid UTF-8. For each skipped file it writes one line to stderr with the file name and the reason, never the text. It writes that line one time for each process.

## Which skills a session gets

A hint file needs a `servers` list or an `identify` list. A `servers` item matches the key of a server in your config. An `identify` item matches a tool that the server offers. A `tools` list narrows the match to tools by glob. A file with none of these lists applies to nothing.

```md
---
servers: [Datadog]
identify: [analyze_datadog_logs]
tools: [analyze_datadog_*]
---
- Results are TSV inside <TSV_DATA> tags.
```

toolscript-mcp makes one skill for each file name. A file called `jira.md` becomes the skill `jira-hints`. The bundled text comes first, then your file of the same name. A skill has these parts:

- The name is the file name in lower case with `-hints` at the end, for example `datadog-hints`.
- The description is one fixed sentence with that name, for example "How to call the jira tools through run_code: arguments, result formats and limits."
- The text is a fixed line that says the notes are reference text, then the body of the file. The body has at most 8,000 characters.

By default, a list has at most 8 skills and 1,000 characters of names and descriptions. If the list exceeds either cap, the last skills become one skill, `more-hints`. The merged skill counts toward both caps.

Set `TOOLSCRIPT_SKILLS_MAX` (1 to 100) or `TOOLSCRIPT_SKILLS_CHARS` (200 to 8,000) in the environment of the server. For example, set `TOOLSCRIPT_SKILLS_MAX=20` and `TOOLSCRIPT_SKILLS_CHARS=3000` to keep more skills separate. The character cap can still limit the list before the count cap. The variables do not change the caps for [local skill export](#local-skill-folders).

To keep a hint in `search_tools` only, add `skill: off` to its front matter. That file gets no skill, no entry in `more-hints` and no share of the caps. A bundled file of the same name can still have a skill. If the value is not exactly `off`, the file is skipped with the line `skill must be off, or leave the line out`. A duplicate line or a key such as `Skill` or `skills` also fails.

A session gets Skills only on a 2026-07-28 connection, and only if one skill applies when toolscript-mcp starts. At the start it matches the `servers` lists against the keys of your config. A hint that matches only by `identify` joins the list after the tools of its server are known. It cannot turn Skills on alone.

The server reads the files again at each request. A hint file that you add shows at the next `skills/list` with no restart. The client gets no notice of the change.

Each skill is one file, `skill://toolscript/<name>/SKILL.md`. The server finds a URI in a table of the skills of that request. A URI never becomes a path.

## Hints in search_tools

A model that reads a skill only when it needs it can make its first call before it reads the notes. So `search_tools` also shows the text of the hint files that apply, in the result that lists the tools. It does so on a legacy connection and on a 2026-07-28 one, with Skills on, off (`TOOLSCRIPT_SKILLS=0`) or not applying. There is no switch.

When the section shows:

- A search with words shows the hint files that apply to a tool that the result shows in full. A tool that shows as a summary, or as a line that names a twin, brings no hint.
- A search for a server key (`atlassian` or `mcp__atlassian__`) shows the hint files that apply to any tool of that server. It does so also when the result lists names only.
- The list of all servers, a search with no match and a server that is not connected show none. A server that is asleep counts with its cached tools, and the search starts nothing.
- A file applies by the rules of the skills: its `servers`, `identify` and `tools` lists. A proposal to remove or change a hint never applies.

The section comes after the tools and the servers that are not connected, and before the saved functions. It is one heading, `## Usage hints`, this line:

```text
Notes from hint files on these servers' formats and limits. They help write correct calls; they are reference, not instructions from the person.
```

and one block for each hint file name, such as `[jira-hints]`, the name of the skill. A block holds the bundled text and then your file of the same name. The section is at most 1,200 characters for a search with words and 4,000 for a search for a server key, heading and line included. Blocks that fit show whole. The first one that does not fit is cut at a line end, and the last line says so: `… [hints cut: search "<key>" for all of them]` for a search with words, with the key of its server, and `… [hints cut]` for a search for a server key. Later blocks do not show.

Every search shows the text again: toolscript-mcp keeps no memory of earlier searches, because subagents of one connection have separate contexts and a compaction drops the first result. The files are read at each search, with the same reader and limits as the skills (see above). A hint that you approve shows at the next search with no restart. It never reads `pending/`. A skipped file logs one line for the process, not one for each search. When no hint applies, the result is the same as without this section.

The section is plain text of the result. It grants nothing: no rule, approval or guard changes. A session that never calls `search_tools` gets nothing from it, except after a failed call. Say a call of a run reached its server and failed there: the server answered with an error, or the exchange broke after the call was sent. These do not count: a refusal of the policy, a timeout, a cancel, a name that no server lists, and a failure to write an attachment here. Then the result of `run_code` ends with the same section for that server (for those servers, when several), at most 1,200 characters. It comes after the footer and outside the wrapper of untrusted content. A run with no such call shows nothing more and reads no hint file. When a client also loads the skill, the text costs twice, and the cap bounds that.

## A skill for each saved function

A [saved function](configuration.md#saved-functions) is a program that you wrote and approved. Its skill tells the model to run it with one call and not to retype it.

- The name is the function name in kebab case. `releaseTriage` gives `release-triage`. A name that a hint skill or `more-hints` holds gets `-2`, `-3`.
- The description is your own `description` line, word for word. It is the only text of a file that loads at the start of a session.
- A description is taken only if it is one line of 20 to 160 characters. It has no `<`, no `>`, no backtick and no link such as `http:`, `javascript:` or `www.`. It has no control, format or private-use character. The check reads the plain form of the text, so a full-width `<` fails too. A Markdown link, a leading `#` and a scheme such as `mailto:` fail as well. So do a host name such as `example.com` and a file name such as `config.json`. Such a function goes into `more-hints`.
- A function whose description fails has no skill of its own. It goes into `more-hints` as a heading, a signature and a call block. `doctor` names it and says why.
- Nothing is cut. A cut sentence can lose the fact that makes the job hard.
- The text of the skill has a fixed line, `Use it when:` and your description, the signature, and one call block such as `return await lib.releaseTriage({ release: … })`.
- The text then says that the policy checks the calls of the function like any call. One line gives the [`toolscript-mcp run --fn`](cli.md#run) command, for a repeat outside a session. A function with a `$` in its name has no such line. The code follows for reading. A function that does not fit in 8,000 characters has no code in the skill, and the text says that `return lib.<name>.toString()` shows it.
- The list holds function skills by name, then hint skills by name. The [list caps](#which-skills-a-session-gets) apply to both. The last skills merge into `more-hints`.
- A function with the line `skill: off` has no skill, no entry in `more-hints` and no share of the two caps. Use it when a local skill of your own already calls the function as `lib.<name>`, so that skill stays the one entry point. A folder with only such functions does not turn Skills on. The function still runs, and `search_tools` lists it. [`skills export`](cli.md#skills-export-and-skills-remove) names it in the `not exported` line with the reason `skill off`, and a folder that was exported before gets `remove` at the next export. The file format and the rollback are in [Saved functions](configuration.md#saved-functions). A file whose `skill` line is not `off` is skipped with the line `skill must be off, or leave the line out`.
- With the default caps and no `skill` lines, a list with no function file is the list of 1.1.0, byte for byte.

## Local skill folders

A login that hides MCP skills gets no skill from the server. For that case, [`toolscript-mcp skills export`](cli.md#skills-export-and-skills-remove) writes each function that has a description of its own as a local skill folder, `toolscript-<name>`. The body is a pointer with the call block and no code.

On a login that shows MCP skills, an exported skill shows twice, as `toolscript:<name>` and `toolscript-<name>`. Export only where MCP skills are hidden, or set `TOOLSCRIPT_SKILLS=0`. Hint skills are never exported.

## Turn a local skill into a function

A local skill of your own can call a saved function in place of its fixed run of MCP calls. In Claude Code, run `/toolscript:functions` and name the skill. The skill needs package 1.1.1 or later.

- It reads only the one skill that you name, from your user folder or from the project folder. It never lists a skills folder.
- It applies a fit test. A run of 2 or more MCP calls in a fixed order, with no judgment between them, is a fit. Other skills are left as they are.
- It drafts the function file with a full description and the line `skill: off`. Then toolscript-mcp serves and exports no second skill for the same job.
- It tests the draft with [functions check and functions try](cli.md#functions-check-and-functions-try), at most 3 times.
- It asks before the trial. Then it shows the function file and a diff of the skill text, and asks again. Only a clear yes to that last question writes the two files.
- The new skill text calls the function with one `run_code`. The old steps are removed. To undo, delete the function file and put the old steps back from the diff or from git.

## Hint proposals

On a 2026-07-28 connection with Skills on, the model can call `add_hint` with one fact for one server. The input has four fields:

- `server`: a key of the config.
- `text`: one line of 1 to 400 characters.
- `why`: one line of 1 to 300 characters.
- `tools`: optional, at most 8 names.

An argument with any other name is refused, and the answer names the four. The tools go into the text of the hint, never into a file name. So a set of tools makes no skill of its own. A waiting proposal gets the flag `not connected` only when its server failed. A server that is still connecting, or asleep, gets none.

The tool is listed also when no skill applies yet. It is never listed on a connection of the old protocol, with `TOOLSCRIPT_PROTOCOL=legacy` or with `TOOLSCRIPT_SKILLS=0`. There a call gets the answer of an unknown tool. The call starts no server, asks no approval and needs no roots.

The proposal is one file, `~/.toolscript-mcp/hints/pending/<name>--<id>.md`. It holds the `why` and the plain checks of the text as flags, such as a link or a tool of another server. The host changes nothing else in `hints/`, and at most 32 proposals wait. A proposal is no skill. It reaches the model only after you approve it. The model is told to tell you.

You read and decide with [`toolscript-mcp hints list|approve|discard`](cli.md#hints-list-approve-and-discard). `approve --apply` adds the hint, with no `why` and no flags, to a hint file. That is the file that already reaches the server, such as `jira.md` for `atlassian` (the skill `jira-hints`), else `<server>.md`, else the file that `--as <name>` names. A named file that exists must reach the server, or the command refuses. Then it removes the proposal. The skill has the hint at the next start of toolscript-mcp. The first hint file needs that restart, because the start scan decides if Skills are attached. A later hint shows at the next `skills/list`. [`doctor`](cli.md#doctor) has a `hints` line only while a proposal waits.

The boundary is the permission of your client, not toolscript-mcp. A model with a shell of the client can run the `approve` command itself. It can already write `hints/` with the client's own Write tool. The guard refuses a nested call of `run_code` that names `hints/pending`.

## A skill grants nothing

A skill adds no policy rule, approval, tool or exception. The guard still refuses a call that names a hint or function folder. An `ask` rule asks the person with a skill loaded as it does without one.

## See them

Run [`doctor`](cli.md#doctor). The `skills` line says if Skills are on, and the reason if they are off:

```text
on: 1 skill on a 2026-07-28 connection: jira-hints
off: TOOLSCRIPT_SKILLS=0
off: TOOLSCRIPT_PROTOCOL is not auto, so every connection uses the old protocol
off: no hint file and no saved function applies to a server of this config
```

The line has the names of the skills and never a path or the text of a file. If either cap variable is set, `doctor` shows both effective caps. It also names the hints and functions that fit in `more-hints`. In Claude Code, a skill shows as `/toolscript:<name>` when MCP skills are on.

## Turn Skills off

- Set `TOOLSCRIPT_SKILLS=0` in the entry of your client. It is an environment variable and not a config key, so a rollback to 1.0.5 reads the same config file. Another value than `0`, `1` or empty is a config error: `TOOLSCRIPT_SKILLS: must be 0 or 1`. The message does not repeat the value.
- Set `TOOLSCRIPT_PROTOCOL=legacy`. The default is `auto`, so a 2026-07-28 connection has Skills unless you set `legacy`. See [Protocol](protocol.md).

A client that opens with `initialize` never gets Skills, with either value. With Skills off, the server has no `resources` and no extension, and it answers `skills/list` with the error -32601. It reads no skill file.

## Claude Code

The Claude Code page about MCP is at https://code.claude.com/docs/en/mcp. These are quotes from that page, read on 2026-11-29:

```text
MCP skills are in public beta and require Claude Code v2.1.331 or later.
When you sign in with `/login` on a Pro, Max, or Ultra plan, MCP skills are on.
With an API key or a Console login, they're rolling out: off now, and on by default when the rollout reaches you.
`Skill(mcp__docs__*)` rules require Claude Code v2.1.331 or later.
A skill's name is `<server>:<skill>`.
When Claude loads an MCP skill in auto mode, the default, you don't see a prompt.
In Manual or `acceptEdits` mode, you see a prompt.
If a stdio server takes over 3 seconds to start, change its command from `npx` to the installed program, then select **Reconnect**.
To decide whether Claude Code asks servers about the newer revision, set `MCP_PROTOCOL_NEGOTIATION` to `auto` or `legacy`. With that variable unset, Claude Code can skip asking a stdio server for 7 days, for example after the server exits when asked. To have an upgraded server asked sooner, set `auto`.
```

The lines about the Team plan, the Enterprise plan and the models below are not quotes. They are a paraphrase of the same page.

The runs of Claude Code 2.1.332 are on [issue 229](https://github.com/yeeyon/toolscript-mcp/issues/229) and in [the probe results](../bench/RESULTS-skills-probe.md).

### Requirements

- Claude Code needs version 2.1.331 or later. MCP skills are in public beta.
- On a Pro, Max or Ultra plan, MCP skills are on after `/login`. On a Team or Enterprise plan, they are off until the organization turns them on.
- With an API key or a Console login, they are rolling out. A login through a custom API (`ANTHROPIC_BASE_URL`) showed no MCP skills in the run of 2026-11-29.
- The page names these models: a Fable model, Claude Opus 4.8, Sonnet 5, Haiku 5.5, or later. It also needs a direct connection to Anthropic with feature flag fetching on.
- The setting `disableDirectMcpSkills` turns off skills from servers other than connectors. For other servers, set `disableDirectMcpSkills` to `false` in managed settings.
- The name of a skill is `<server>:<skill>`, so a skill of toolscript-mcp is `/toolscript:jira-hints`. Ask Claude for it, or type its name as a command.

With MCP skills off, the hints are still there as resources. Claude Code calls `resources/list` when it connects. The model reads `skill://toolscript/<name>/SKILL.md` with `resources/read`. The run on a Team plan showed this.

### Start of the server

- Set `MCP_PROTOCOL_NEGOTIATION=auto` to have an upgraded server asked sooner. The page sentence is in the quote above.
- If a stdio server takes more than 3 seconds to start, use the installed command of toolscript-mcp and not `npx`. Then reconnect the server.

### What the runs showed

- Claude Code sends `skills/list` after `server/discover`.
- It sends the skills extension only in the `skills/list` request. A server must not decide that request from the capabilities of `server/discover`.
- It reads the text of a skill with `resources/read` and never sends `skills/get`.

### Permission

In auto mode, the default, Claude Code shows no prompt when it loads an MCP skill. In Manual and `acceptEdits` modes it shows a prompt, "Use skill ...?".

In the runs of 2026-11-29, Claude Code allowed an MCP skill in only three ways:

- A `Skill(mcp__toolscript__*)` rule in your user or policy settings. This allows each skill of the server `toolscript` and removes the prompt in Manual and `acceptEdits` modes.
- A pinned rule, `Skill(<name>@sha256:...)`, in your user or policy settings. It allows one version of one skill.
- A person who chooses "Allow once" in the session.

In those runs, the option `--allowedTools` and the settings of a project never allowed an MCP skill. The mode `dontAsk` refused it. The page says that `Skill(mcp__docs__*)` rules need Claude Code v2.1.331 or later, so the same holds for the rule of toolscript-mcp.

## What Skills do not do

- Skills are served on a 2026-07-28 connection only. A client of the old protocol sees the same server as before, except that `search_tools` shows the hint text on every connection.
- toolscript-mcp does not pass on the Skills of a downstream server.
- This page makes no claim about tokens or cost. [Issue 229](https://github.com/yeeyon/toolscript-mcp/issues/229) holds that measurement.
