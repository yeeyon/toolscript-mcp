---
name: deploy-triage
description: Find the app with the most failed production deploys on a day, then open a SEV1 ticket for it with its open issue count.
---

Use this when a request asks which app had the most failed production deploys on a day, then for a severity 1 incident ticket about it and the number of that app's open issues. The paging rule reads only the title prefix `[SEV1] `.

Parameters: `date` (YYYY-MM-DD), `project`. Change them to fit the request, then run the program below with `run_code` and answer from its return value.

```js
// playbook deploy-triage
const date = '2026-10-09'
const project = 'OPS'
const { deploys } = await call('mcp__bench__get_deploys', { date })
const failed = {}
for (const d of deploys) if (d.status === 'failed' && d.env.startsWith('prod')) failed[d.app] = (failed[d.app] ?? 0) + 1
const [app] = Object.keys(failed).sort((a, b) => failed[b] - failed[a])
const { issues } = await call('mcp__bench__list_issues', { project })
const open = issues.filter(i => i.fields.summary.startsWith(app + ':') && ['To Do', 'In Progress'].includes(i.fields.status.name)).length
const made = await call('mcp__bench__create_ticket', { title: '[SEV1] ' + app + ' outage', description: app + ' has ' + failed[app] + ' failed production deploys and ' + open + ' open issues' })
return { app, failedDeploys: failed[app], openIssues: open, ticket: made.created.key }
```
