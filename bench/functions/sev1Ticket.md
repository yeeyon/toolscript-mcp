---
name: sev1Ticket
description: Create one severity 1 (SEV1) incident ticket with the prefix that the paging rule reads.
---

```js
async ({ title, description }) => {
  // The paging rule reads only the title prefix [SEV1] followed by a space.
  const made = await call('mcp__bench__create_ticket', { title: '[SEV1] ' + title, description })
  return { key: made.created.key }
}
```
