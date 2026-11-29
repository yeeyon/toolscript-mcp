---
name: sev1-ticket
description: Create one severity 1 (SEV1) incident ticket with the prefix that the paging rule reads.
---

Use this when a request asks for an incident ticket for a severity 1 or SEV1 outage. The paging rule reads only the title prefix `[SEV1] `.

Parameters: `title` (the title without the prefix), `description`. Change them to fit the request, then run the program below with `run_code` and answer from its return value.

```js
// playbook sev1-ticket
const title = 'Payments outage'
const description = 'SEV1 outage'
const made = await call('mcp__bench__create_ticket', { title: '[SEV1] ' + title, description })
return { key: made.created.key }
```
