- New: `toolscript-mcp functions check <file>` and `functions try <file> [--args <json file>] [--writes]` test a function file before it is saved. `check` reads the file as
  untrusted text and prints the name, the shape of a call, whether the description is one of its own, the SHA-256 of the file, each tool that the code names
  with the decision of the policy, and whether a name is built at run time. It starts no server. A name that a function file already holds is an error,
  unless the file is that file.
- `try` runs `return await lib.<name>(<args>)` once in the real sandbox, with the function taken from the file, through the check before a run, the policy and the
  guard. It cannot ask a person, so an `ask` tool, a tool that needs a person and a name built at run time refuse the run and make no call. Without
  `--writes`, a function that names a tool that its server does not mark read-only is not run. It connects only the servers that the code names, and
  starts no login. The output is `ok` or `failed`, the seconds, the calls for each tool, the result and the hash, and never the code or an argument value.
