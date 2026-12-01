---
name: logsErrorsOnDay
description: Count the error logs of one service on one earlier day.
---

```js
async ({ day, service }) => {
  // query_logs returns the last 24 hours unless from is archive: followed by the day.
  const text = await call('mcp__bench__query_logs', { from: 'archive:' + day })
  const rows = text
    .split('\n')
    .map(line => line.split('\t'))
    .filter(c => c.length === 4 && c[0] === service && c[2] === 'error')
  return { day, service, errors: rows.reduce((n, c) => n + Number(c[3]), 0) }
}
```
