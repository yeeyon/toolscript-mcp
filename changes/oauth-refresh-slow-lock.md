- A refresh of an OAuth token on a loaded machine no longer reports "another toolscript-mcp process is refreshing" when no
  other process held the lock: only a wait behind another holder counts, and a silent token endpoint gets its reason.
