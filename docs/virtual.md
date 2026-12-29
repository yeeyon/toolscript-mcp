# Virtual servers

A virtual server is a named set of the servers in your config, and of their tools. A client entry picks one. The model
sees no other server and no other tool.

Use one for each environment or account, so that one agent works in one environment. There is nothing to run or host.

- A view cannot call a server outside it. A shell tool or a bridge inside a view can still reach other systems.
- A view starts only its own servers. In a test on Windows, a view of 3 of 14 small servers used 137 MB instead of 384 MB.
  It used 8 processes instead of 30. See the [results](../bench/RESULTS-virtual.md).

## Set one up

Every client that reads this config needs 1.1.7 before you add the first view. 1.1.6 and older do not start with the key `virtual`.

1. Update each client entry that reads this config to 1.1.7 or later.
2. Add `virtual` to the config. Each view names its servers.

```json
{
  "mcpServers": {
    "grafana-sit": { "command": "npx", "args": ["-y", "grafana-mcp"] },
    "grafana-uat": { "command": "npx", "args": ["-y", "grafana-mcp"] },
    "tracker": { "type": "http", "url": "https://tracker.example.com/mcp" }
  },
  "virtual": {
    "sit": { "servers": { "grafana-sit": {}, "tracker": {} } },
    "uat": {
      "description": "Work, UAT",
      "servers": { "grafana-uat": {}, "tracker": { "tools": ["get_*", "search_*", "add_comment"] } },
      "policy": [{ "match": "mcp__tracker__add_comment", "action": "ask" }]
    }
  }
}
```

3. Check the views. The command starts no server.

```sh
npx -y toolscript-mcp virtual check
```

4. Add the flag to the client entry.

```json
{ "command": "npx", "args": ["-y", "toolscript-mcp", "--virtual", "uat"] }
```

5. Restart the client.

The names and URLs are examples. If it is hard to change the arguments, set `TOOLSCRIPT_VIRTUAL=uat`. The flag wins over the variable.
With no flag, a variable that is set but empty stops the start: unset it, or name a view.

## Rules

### Names and keys

- A name has 1 to 32 lower-case letters, digits and hyphens.
- A view has `servers`, with optional `description`, `policy` and [`tools`](#saved-functions-as-tools).
- A server entry is `{}` or takes `from` and a `tools` list. See [One name for twins](#one-name-for-twins).
- A fault in any view stops the start, also with no view selected.
- A name that the config does not have stops the start too. The error lists the views that you have.

### Which servers and tools a view holds

- Only the servers of the view start. A call to another server gets the answer for a name that no server lists.
- List `workspace` to keep the built-in [Workspace](workspace.md) in a view.
- The `tools` list of a server holds globs over the tool name alone, without `mcp__<server>__`. Only `*` is special, and case counts.
- A tool that no glob matches gets the answer for a name that the server does not list.
- A tool that the server adds later is in the view when a glob matches it.

### Policy and approval

- The `policy` of the config applies as before. A view never lets a tool run with less approval.
- The `policy` of a view takes `deny` and `ask` only. The stricter of it and the `policy` of the config wins.
- No `allow` rule lifts an `ask` of a view. The person is asked before the run, for a name that the program writes as a string.

### Saved functions in a view

- A saved function is left out when its code holds the key of a server outside the view as a word. Comments count.
- The same holds for a function that it takes from `lib`. One line on stderr names it.
- A `mcp__<key>__` or `tools.<key>.<tool>` name of such a server in its description leaves it out too. Plain words there do not.
- A saved function that writes the full name of a hidden tool (`mcp__<key>__<tool>` or `tools.<key>.<tool>`) is left out too.
- A bare tool name does not: the call itself is refused.
- After a `snake_case` name of the view, `.items`, `-based` or `/other` reads as prose.

### Hints and other text

- ToolScript's own errors and Workspace tool descriptions name only tools that the view has.
- A bullet of a bundled hint that names a tool the view hides is left out. Your own hint files stay whole.
- Text of others is not rewritten. A hint file that applies to a server of the view shows whole.
- The description of a tool is the server's own. Such text can name other servers and tools.

### Commands and the run log

- `virtual list` shows the views, and `virtual check` shows their problems. See [virtual list and virtual check](cli.md#virtual-list-and-virtual-check).
- `run --virtual <name>` and `tools <server> --virtual <name>` use a view in a shell. So does `TOOLSCRIPT_VIRTUAL` with `run` and `functions try`.
- With `TOOLSCRIPT_VIRTUAL` set, `doctor`, `tools` and `login` cover the view only.
- `doctor` warns about a rule or a glob of the view that matches no tool of a server.
- Each [run log](configuration.md#run-log) line of a view has `virtual`.
- A call that a rule of the view stopped has `view` in that line, and `runs` says so.

## One name for twins

`from` gives a server of a view another name. The key is the name that the model sees, and `from` is the key in `mcpServers`.

```json
"virtual": {
  "sit": { "servers": { "grafana": { "from": "grafana-sit" } } },
  "uat": {
    "servers": { "grafana": { "from": "grafana-uat" } },
    "policy": [{ "match": "mcp__grafana-uat__delete*", "action": "deny" }]
  }
}
```

One saved function that calls `mcp__grafana__list_things`, and one hint file with `servers: [grafana]`, now serve both
environments. A hint file with `identify` matches by the tool names, as before.

| Uses the name of the view | Uses the key in `mcpServers` |
| --- | --- |
| Calls, `search_tools`, results, the instructions, Skills | `policy`, of the config and of a view |
| Saved functions and the `servers` line of a hint file | The approval prompt and the run log |
| A hint that the model proposes with `add_hint` | `allow` lines, `login`, `tools`, `doctor` |

- A server has one name in a view. `workspace` keeps its name, and no server takes the name `toolscript`.
- Inside the view, the key of a renamed server is a name that no server lists. A saved function that writes it is left out.
- A rule of a view must name a server by its key. The key is what rules read.
- A rule that matches only by the view name is a fault, such as `*__grafana__delete*` where `grafana` is `grafana-uat`.
- For a word of a tool name that is also a view name, start the rule with `mcp__*__`, as `mcp__*__*search*`.
- A new name must differ from each server key and each other name of the view. Case, hyphens and underscores do not count,
  as when a hint file compares a server name.
- A refusal names the tool by the name of the view, and the rule or the `allow` line by the key. So the model reads that one key.
- The reason that a server did not connect can also name the key, in its `login` command.
- A rule of the config that names a server by a view name matches nothing.
- A hint file that names only the key of a renamed server does not show in that view. Give it the name of the view too.
- `TOOLSCRIPT_TASK_ELICIT_SERVER` and `TOOLSCRIPT_BACKGROUND_SERVER` take the key.

## Saved functions as tools

A view can offer a saved function as a tool of its own. A job that comes back is then one call with a schema: no search and no program.
In a test, a repeated job as a tool of its own cost 23% less than the same job with the whole config.
The test had three jobs on one small model. See the [results](../bench/RESULTS-virtual.md).

The key `tools` maps a tool name to a [saved function](configuration.md#saved-functions):

```json
{
  "virtual": {
    "uat": {
      "servers": { "grafana-uat": {}, "tracker": {} },
      "tools": {
        "open_tickets": "openTickets",
        "errors_last_hour": {
          "function": "errorsLastHour",
          "input": { "type": "object", "properties": { "service": { "type": "string" } }, "required": ["service"] }
        }
      }
    }
  }
}
```

- `tools/list` of the view holds each one with the description of its function and `input` as its schema.
- With no `input`, the schema is an open object, and the description names the parameters as the code writes them.
- A call runs `return await lib.<name>(<arguments>)` as `run_code` does: the same policy, guard, approval prompt, result and
  run-log line. The function has the rights of the view and no more.
- The check before the run reads the code of the function only: the arguments are data.
- `input` is a JSON schema of 2020-12 of an object. Its `type` is `object` or absent.
- `anyOf`, `oneOf` and `allOf` go below `properties`, and `$async` is refused.
- A name or a value with an invisible character is refused. A `description` or `title` is cleaned.
- Arguments that do not fit `input` are refused, and the function does not run. A key `__proto__` is refused too.
- A view has at most 8 tools. A name has 1 to 64 letters, digits, underscores and hyphens.
- A name is not `run_code`, `search_tools` or `add_hint`.
- Together, the tools take at most 4,000 characters of the tool list.
- The functions are read one time, at the start. Restart the client after you change one.
- A function that is missing, skipped or left out of the view stops the start. So does an `input` that is not a JSON schema.
- `virtual check` and `doctor` name a tool that cannot be served, and start no server for that. `run --virtual` does not read `tools`.
- With no view selected, the map does nothing. A fault in its shape still stops the start.
