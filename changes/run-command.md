- `toolscript-mcp run <file.js>` and `run --fn <name>` run a program or a saved function from a shell, a git hook or CI, with no model
  and no tokens. The run has the sandbox and the policy of a session. stdout holds only the result, as one JSON value.
  Nobody can be asked: a tool that needs an approval refuses the run, and a tool that is not read-only needs `--writes`.
- `run --timeout <seconds>` lets a program wait for up to one hour, for example for a build.
