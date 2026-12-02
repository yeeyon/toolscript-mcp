---
name: risk-triage
description: Find the risky release items and record each one.
---

# Risk triage

Use this when the person asks to triage the risk of the release.

1. Ask the person which list position to read. The default is 1.
2-3. Run the saved function with the `run_code` tool of toolscript-mcp. Use this call, with each `…` replaced by the value from the steps above:

   ```js
   return await lib.riskRead({ position: … })
   ```

   If this session has no `run_code` tool of toolscript-mcp, tell the person that toolscript-mcp is not connected, and stop. Do not rebuild the program from memory.
4. Decide which items are risky. An item is risky when its title names a migration or a rollback. Ask the person to confirm the list.
5. For each risky item, call `mcp__ft__put` with `{ "value": "risk <id>" }`.
6. Report the recorded ids.
