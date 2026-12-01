- New: `toolscript-mcp skills export [--to user|project|<absolute folder>] [--apply]` and `skills remove` write your saved functions as local skill folders
  (`toolscript-<name>/SKILL.md`) for a client that hides MCP skills, such as a Team login of Claude Code. A dry run is the default and writes nothing: it
  prints each action, the whole description that loads in every session, the total of characters and the `--apply` command.
- The file is a pointer with the description, the signature and one call block, and no code, so the function runs under the policy as before. Only a
  function with a description of its own is exported, at most 8 and 1,000 characters of names and descriptions. Hint skills are never exported.
- The commands write only `<target>/toolscript-<name>/SKILL.md` and the manifest `skills-export.json`, and never overwrite or remove a file whose SHA-256 the
  manifest does not hold. A folder of yours, a file changed by hand and a link are skipped, and there is no `--force`. `remove` deletes only our files and
  empty folders, and leaves the tree as it was before the first export.
- `doctor` has a `skills-export` line when the manifest exists: `ok`, or `drift` with the `stale`, `changed by hand`, `missing` and `orphan` folders.
