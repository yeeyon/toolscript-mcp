---
name: releaseDigest
description: Returns the first N items of the release list, each with its details. The list holds ids only, so each item needs one get call.
skill: off
---

```js
async ({ count }) => {
  const { ids } = await call("mcp__ft__list", {})
  const items = []
  for (const id of ids.slice(0, count)) items.push(await call("mcp__ft__get", { id }))
  return items
}
```
