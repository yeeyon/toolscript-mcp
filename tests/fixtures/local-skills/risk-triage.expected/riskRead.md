---
name: riskRead
description: Reads one item of the release list by its position. The list holds ids only, so the item needs one get call after the list call.
skill: off
---

```js
async ({ position }) => {
  const { ids } = await call("mcp__ft__list", {})
  return await call("mcp__ft__get", { id: ids[position - 1] })
}
```
