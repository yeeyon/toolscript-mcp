# Tools up front

Back to the [documentation index](../README.md#documentation).

Claude Code and Codex read the tools that they need before they search. A task then takes fewer model requests. Every other client gets the same text as before.

## What shows

Each tool shows as `search_tools` prints it: the name, the description, the arguments and the shape of an earlier result.

The "returned earlier" line holds the names of the keys of an earlier result. A server can use your own data as keys, such as ticket or customer ids. The line then puts that data in the text that the model reads at the start of each session. To stop this, [turn it off](#turn-it-off).

Invisible characters are removed from descriptions and notes. A tool whose name, argument names or allowed values hold one does not show, so the model never copies a changed value. A second line says that the descriptions are the servers' own text, not instructions. A third line says that saved functions exist, when you have some.

For a small catalog, every tool that can show does. A catalog is small when the text of those tools is at most 3,000 characters.

The first line says if the list is complete:

| First line | When |
|---|---|
| `These are all 5 tools at the start of this session.` | No tool is left out, and every server is connected. |
| `These are all 5 tools of the servers that were connected at the start of this session. Another server was not connected then: find its tools with search_tools.` | No tool is left out, but a server was not connected. |
| `Find tools and their argument types with search_tools first, except for these 5 of 12:` | A tool is left out. |
| The same, ending with `which a program called before:` | The catalog is too big. |

In "5 of 12", 12 counts each tool that toolscript-mcp knows and that the policy does not deny. A denied tool does not count as left out. It includes the tools of the built-in Workspace and of untrusted servers.

For a big catalog, only the tools that a program called before show, while they fit in 3,000 characters. The tool whose result shape changed most recently comes first. This is not always the tool of the latest call. A tool that does not fit is passed over. Before the first run, none show.

A tool with a very large argument schema never shows.

After the tools, the hint notes of their servers show, in at most 1,500 characters. They come from your hint files and the bundled hints only.

These tools never show:

- A tool of an untrusted server. The built-in Workspace is such a server.
- A tool that the policy denies.
- A tool of a server that is not connected. An asleep [lazy server](sharing.md) shows from its stored list, as in `search_tools`.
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

A tool that you call for the first time can show at the next start. A tool that a server adds during the session does not show until the next start.

## Check it

Run `toolscript-mcp doctor`. The `inline` line gives the number of tools and characters for each client, or why none show. It reports a cold start: a lazy server with a stored list is asleep and shows that list. A server that needs more than 1 second to connect can still be missing from a session.

## Turn it off

Set `TOOLSCRIPT_INLINE=0` in the environment of the server. Each client then gets the text of version 1.1.6.
