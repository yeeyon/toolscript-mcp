- A refresh of an OAuth token on a loaded machine no longer reports "another toolscript-mcp process is refreshing" when no
  other process held the lock: only a wait behind another holder counts, and a slow start is reported as a silent token endpoint, with the time that the request really had.
