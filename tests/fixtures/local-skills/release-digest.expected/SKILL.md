---
name: release-digest
description: Write the digest of the latest release items for the team.
---

# Release digest

Use this when the person asks for the release digest.

1. Ask the person how many items the digest holds. The default is 4.
2-3. Run the saved function with the `run_code` tool of toolscript-mcp. Use this call, with each `…` replaced by the value from the steps above:

   ```js
   return await lib.releaseDigest({ count: … })
   ```

   If this session has no `run_code` tool of toolscript-mcp, tell the person that toolscript-mcp is not connected, and stop. Do not rebuild the program from memory.
4. Decide which items matter to the team. Skip the routine ones and say why in one line.
5. Write the report: a title line, one line for each item, and a closing line with the count.
