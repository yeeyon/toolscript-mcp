- A saved function file can have the line `skill: off` after `description`. Such a function runs as any other and `search_tools` lists it, and toolscript-mcp serves no
  skill for it, adds it to no `more-hints` entry and does not export it (`skills export` names it as `skill off`), so a local skill of your own that calls
  `lib.<name>` stays the one entry point. Any other value, an empty one or a second `skill` line makes the file a skipped file, with the line
  `skill must be off, or leave the line out`. A folder with no `skill` line is read as before. A 1.1.0 host ignores the line.
