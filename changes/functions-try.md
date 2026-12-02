- New: `toolscript-mcp functions check <file>` and `functions try <file> [--args <json file>] [--writes]` test a function file before it is saved. `check` reads the file as
  untrusted text and prints the name, the shape of a call, whether the description is one of its own, the SHA-256 of the file, each tool that the code names
  with the decision of the policy, and whether a name is built at run time. It starts no server. A name that a function file already holds is an error,
  unless it is the file that a session runs: the first file in name order, so `check` and `doctor` agree. A file past the 64 files that the reader takes is refused.
- Fix: a function file that starts with a UTF-8 byte order mark (Windows Notepad writes one) is read like one without it by the server, `search_tools`, the skills, `doctor`, `skills export` and `functions check`. Before, it was skipped with "no front matter".
- `try` runs `return await lib.<name>(<args>)` once in the real sandbox, with the function taken from the file, through the check before a run, the policy and the
  guard. It cannot ask a person, so an `ask` tool, a tool that needs a person and a name built at run time refuse the run and make no call. Without
  `--writes`, a function that names a tool that its server does not mark read-only is not run. It connects only the servers that the code names, and
  starts no login. The output is `ok` or `failed`, the seconds, the calls for each tool, the result and the hash, and never the code or an argument value.
  `try` connects as a session does: on `auto` a link probes with `server/discover`, and a server in `TOOLSCRIPT_LEGACY_SERVERS` stays on the old protocol. Without `--writes`, the read-only mark is read again at each call, so a tool that its server adds or unmarks during the trial is refused.
