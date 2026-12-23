# Tools up front

Back to the [documentation index](../README.md#documentation).

Claude Code and Codex read the tools that they need before they search. A task then takes fewer model requests. Every other client gets the same text as before.

## What shows

Each tool shows as `search_tools` prints it: the name, the description, the arguments and the shape of an earlier result.

For a small catalog, every tool shows. A catalog is small when all these items are true:

- Each server is connected.
- No server has `"untrusted": true`. The built-in Workspace is such a server.
- The text of all tools is at most 3,000 characters.

For any other catalog, only the tools that a program called before show, newest first, while they fit in 3,000 characters. Before the first run, none show.

After the tools, the hint notes of their servers show, in at most 1,500 characters. They come from your hint files and the bundled hints only.

These tools never show:

- A tool of an untrusted server.
- A tool that the policy denies.
- A tool of a server that is not connected.
- A tool that is not in the [virtual server](configuration.md) of the process.

A tool that shows gets no new permission. The policy checks each call.

## Where it shows

| Client | Place |
|---|---|
| Claude Code | At the end of the server instructions |
| Codex | In the description of `run_code` |

Claude Code cuts server instructions at 4,096 characters. toolscript-mcp fits the text below that limit and never cuts a tool in half.

For Codex, the description of `run_code` also says that `recall` gives the result of a tool call.

## When it is computed

toolscript-mcp computes the text one time, at the first request of the client. It waits at most 1 second for the servers. The text then stays the same for the life of the process, so the prompt cache of the client holds.

A tool that you call for the first time shows at the next start.

## Check it

Run `toolscript-mcp doctor`. The `inline` line gives the number of tools and characters for each client, or why none show.

## Turn it off

Set `TOOLSCRIPT_INLINE=0` in the environment of the server. Each client then gets the text of version 1.1.6.
