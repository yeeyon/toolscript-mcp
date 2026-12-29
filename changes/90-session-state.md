- A file of `saveFile` is now stated state between programs: a later `run_code` call of the same session reads it with
  `await readFile(name)`, and a run that saved a file says so in one line under its result
  ([State between programs](docs/configuration.md#state-between-programs)). A restart returns nothing of the old process.
- A session now keeps at most 4,096 file names and 268,435,456 characters of `saveFile`. Past a limit, `saveFile` fails
  and names the limit.
- On Windows, a `saveFile` no longer fails with `EPERM` when a program of the session reads the same name.
- Writes of one name now run in order, and a write that did not start when its run ended, was cancelled or timed out
  is dropped.
