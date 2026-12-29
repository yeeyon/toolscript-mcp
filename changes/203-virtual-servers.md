- A virtual server is a named set of the servers of your config. Add it under `virtual`, then start a client entry with
  `--virtual <name>` or `TOOLSCRIPT_VIRTUAL=<name>`. Only those servers start, and the model sees no other.
  See [Virtual servers](docs/configuration.md#virtual-servers).
- A virtual server can hold some tools of a server (`tools`, a list of globs) and add `deny` and `ask` rules (`policy`).
  It never lets a tool run with less approval than the config does.
- A view can give a server another name (`"grafana": { "from": "grafana-uat" }`), so one saved function and one hint file
  serve SIT and UAT. The model reads and writes that name. Your rules, the run log and `allow` keep the server's key.
- Before you add `virtual` to a config, update each client entry that reads it: 1.1.6 and older do not start with that key.
- A virtual server also works in a shell: `run --virtual <name>`, `tools <server> --virtual <name>`, and
  `TOOLSCRIPT_VIRTUAL` with `run` and `functions try`. `virtual list` and `virtual check` show the views and their problems.
  See [virtual list and virtual check](docs/cli.md#virtual-list-and-virtual-check).
- When a rule of a view refused a call of `run --virtual`, `runs` says so and does not suggest an allow rule, which
  cannot lift that rule.
- When a view leaves a saved function out, `run --fn` and the start error say whether it names a server or a tool, and
  the name that the view gives a renamed server.
- In a view, `add_hint` refuses a hint that writes a full `mcp__<server>__<tool>` name that the view does not have.
- On Windows, a `.mcp.json` or `.claude` settings file of a project that leads to another computer is not opened.
