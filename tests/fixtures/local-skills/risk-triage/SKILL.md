---
name: risk-triage
description: Find the risky release items and record each one.
---

# Risk triage

Use this when the person asks to triage the risk of the release.

1. Ask the person which list position to read. The default is 1.
2. Call `mcp__ft__list` with `{}` to get the ids.
3. Call `mcp__ft__get` with `{ "id": <the id at that position> }` to read the item.
4. Decide which items are risky. An item is risky when its title names a migration or a rollback. Ask the person to confirm the list.
5. For each risky item, call `mcp__ft__put` with `{ "value": "risk <id>" }`.
6. Report the recorded ids.
