---
name: release-digest
description: Write the digest of the latest release items for the team.
---

# Release digest

Use this when the person asks for the release digest.

1. Ask the person how many items the digest holds. The default is 4.
2. Call `mcp__ft__list` with `{}` to get the ids.
3. For each of the first N ids, call `mcp__ft__get` with `{ "id": <id> }`.
4. Decide which items matter to the team. Skip the routine ones and say why in one line.
5. Write the report: a title line, one line for each item, and a closing line with the count.
