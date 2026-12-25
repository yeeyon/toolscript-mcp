# Virtual servers for issue #203

Status: accepted. Version 1.1.7 builds it in slices, one pull request each. [Issue #203](https://github.com/yeeyon/toolscript-mcp/issues/203)
This record covers slice 1, a named view of servers, slice 3, tools and rules inside a view, and slice 5, one name for twins.

## Decision

A virtual server is a named, smaller view of the one config. The key `virtual` of the config file holds the views.
A process serves one of them: `--virtual <name>`, else `TOOLSCRIPT_VIRTUAL`. The flag wins. With neither, it serves the whole
config, as before. A variable that is set but empty stops the start: a client entry such as `"${VIEW:-}"` must not
become the whole config.

```json
"virtual": { "uat": { "description": "Work, UAT", "servers": { "grafana-uat": {}, "tracker": {} } } }
```

A view is applied one time, at the start: `narrowConfig` (`src/core/virtual.ts`) removes the other servers, bridges, search aliases
and the Workspace from the config. The links, the catalog, the search, the instructions, Skills, hints and the check of each call
read that config, so none of them needs its own rule. A hidden name is a name that no server lists. The saved functions are not
in the config, so their three readers pass them through `functionsInView`.

## Tools of a view

A server entry takes `tools`, globs over the tool name alone, matched by the glob of the policy (`*` only, exact case).
The config does not hold the tool names, so the filter is at the one source of every list: `narrowDownstream`
(`src/host/downstream.ts`) wraps the downstream of the process, and `states()` and `client()` give the tools of the view
only. The catalog, ranking, suggestions, the check before a run, Skills targets, hint proposals and each call read those
lists. So a tool that a server adds later, also during a run, passes the same test. `run_code` also tests the name first:
a name outside the view is not denied, asked or guarded by name, and a connected server gets no request for it. A saved
function that holds the full name of a hidden tool (`mcp__<key>__<tool>`, or `tools.<key>.<tool>`) is left out. A bare
tool name is a common word, and leaves nothing out: the call is refused.

A name outside the view gets the answer of a name that no server lists, also when a `deny` rule of the config matches it.
The other order would answer for a hidden tool in a way that a name that does not exist gets too, and say which rule
names it.
A function is served as its text, so the text is what the rule reads: a function is left out when its code, or the code of one that
it takes from `lib`, holds the key of a hidden server as a whole word (the characters of a key, `[A-Za-z0-9_-]`, are the word),
also joined to `mcp__` or `__` as in `mcp__<key>` or `<key>__<tool>`. The tool part of a name does not count. Comments count. This also drops a function that only mentions such a key, on purpose: a key as a word is cheap to
avoid, and a rule that follows how code reaches a server misses a form. Each dropped name is one line on stderr, never text for a
model.

The server, `doctor`, `tools` and `login` read their config through one step (`loadViewConfig` in `src/host/start.ts`), so none of
them starts a server outside the view. The commands that only edit files read the whole config.

## One name for twins

A server entry takes `from`, the key in `mcpServers`. The key of the entry is then the name that the model reads and writes,
so one saved function and one hint file serve two environments. A tool is not renamed.

There are two names, and one boundary between them:

- `narrowConfig` keeps the keys. The links take that config, so the login store, the tool list cache, the protocol, lazy
  start and the broker share key do not change.
- `modelConfig` (`src/core/virtual.ts`) renames the servers, bridges and search aliases for the run, the search, the
  instructions and Skills. `narrowDownstream` renames the links, and a name that the view does not have reaches none.
- Back from a view name to a key: `decide` (`Guards.renamed`, so each rule, bridge and `allow` line is by key), the approval
  prompt, the run log, and the learned shapes file.

The parser keeps the two names apart, so renaming is safe to apply twice: a view name is never the key of another server,
one server has one name in a view, and `workspace` keeps its name.

The model reads one key of its own view: the `allow` line or the rule of a refusal, which the person must be able to use,
and the `login` command of a server that did not connect. It never gets the key of the other twin.

## One rule

What runs is the decision of the flat config, in the view, under the rules of the view. A view has no `allow`, and no key
that widens. So no view is wider than the flat config. A reviewer checks this in the parser, `narrowConfig` and `decide`.

The `policy` of a view takes `deny` and `ask`. It is a second decision, and the stricter wins (deny, then ask, then
allow). Among the rules of a view a `deny` counts wherever it stands, so an earlier `ask` never hides it. The rules are
in `Guards`, which every reader of `decide` already takes, and they are read one time: a reload of `policy` keeps them.

## Fails closed

- A view lives in the config file, never beside it. 1.1.6 and older refuse the unknown key `virtual` and the unknown flag
  `--virtual`, so they never serve the flat list for a view.
- An unknown view name stops the start. There is no way back to the flat config.
- A fault in any view stops the start, also in a view that no one selected. An unknown key in a view is such a fault. So a
  config that uses a key of a later version does not run wider on this one.
- `run --virtual <name>` and `TOOLSCRIPT_VIRTUAL` give `run` and `functions try` the same view. A program or draft that names a
  server outside it connects no server.

## Threat model

The attacker is the program that the model writes, and the text that it reads. The person and the config are trusted.

| Attempt | Result |
| --- | --- |
| Call a hidden tool, with a literal name or a name built at run time | Refused as a name that no server lists. No request reaches a server, and the server never started |
| Read a hidden name from `search_tools`, a suggestion, the instructions or a skill | Hidden servers are not in the config that these read, and hidden tools are not in the lists |
| Wait for a server to add a hidden tool during a run | Each list passes the filter |
| Run a tool that the view asks for under an `allow` rule, or with a name built at run time | Refused. Only the prompt before the run approves it |
| Reach a hidden tool through a saved function | A function whose code holds a hidden key as a word, or the full name of a hidden tool, is not loaded, listed or served. A name that it builds from parts is refused at the call |
| Pick another view by an argument, a header, the roots or a project file | Nothing reads them. The view is fixed at the start of the process |
| Read a kept result or a saved file of another view | They belong to one process, and a process has one view |
| Reach a hidden server through the shared broker | The broker decides no policy. A host links only the servers of its config |
| Loosen the view through an edit of the config | A view is read one time, at the start. Never allow a tool that can write the config |

## What a view is not

A view is not a sandbox against the person, against another process of the same user, or against a second client entry with a
wider view. A shell, HTTP or bridge tool inside a view reaches what it can reach. The text of a hint file or of a function
description is the person's own: when it names a hidden server in prose, a model reads that name. A view does not rewrite text.

## Options rejected

| Option | Why not |
| --- | --- |
| A file of views beside the config | An older version ignores it and serves the whole config |
| Filter in each reader (catalog, search, call check) | A reader that is added later, or forgotten, shows or calls a hidden server |
| Fall back to the flat config for an unknown name | A typing error then gives the widest access |

## Later slices

Virtual tools. A command that runs a program in a view takes the links by `narrowDownstream` over the config of `narrowConfig`,
and the run by `modelConfig`.
Each later slice adds a key to `parseVirtual` and a field to `Virtual`.
