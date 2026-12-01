- New: `toolscript-mcp skills export [--to user|project|<absolute folder>] [--apply]` and `skills remove` write your saved functions as local skill folders
  (`toolscript-<name>/SKILL.md`) for a client that hides MCP skills, such as a Team login of Claude Code. A dry run is the default and writes nothing: it
  prints each action, the whole description that loads in every session, the total of characters and the `--apply` command.
- The file is a pointer with the description and one call block that names the parameters only (`return await lib.<name>({ a: …, b: … })`), and no code,
  no default value and no path, so the function runs under the policy as before. Only a
  function with a description of its own is exported, at most 8 and 1,000 characters of names and descriptions. Hint skills are never exported.
- The commands write only `<target>/toolscript-<name>/SKILL.md` and the manifest `skills-export.json`, and never overwrite or remove a file whose SHA-256 the
  manifest does not hold. A folder of yours, a file changed by hand and a link are skipped, and there is no `--force`. `remove` deletes only our files and
  empty folders, takes the folders that `export` made (such as `.claude/skills`) when they are empty, and leaves the tree as it was before the first export.
  A file is moved aside and hashed before it is deleted or replaced, so a file swapped in during the run is kept.
- `doctor` has a `skills-export` line when the manifest exists: `ok`, or `drift` with the `stale`, `changed by hand`, `missing`, `orphan` and `no longer its own skill` folders.
- A save of the manifest that another process blocks (such as a scanner on Windows) is tried again for 2 seconds. If it still fails, the command undoes the
  change that the manifest does not record, exits with 1 and names the manifest. A second command that cannot take the lock stops at once and changes nothing.
  A run reads the manifest only under the lock.
- A file that a stopped command left (`SKILL.md.<pid>.<id>.aside`) is named by `export`, `remove` and `doctor`, never deleted. A description that names a server
  tool (`mcp__`) is not exported.
