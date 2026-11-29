---
name: ops-highest-count
description: Count the issues of a tracker project that have one priority, archived issues included.
---

Use this when a request asks how many issues of a project have a priority and says to count the archived ones too. The tracker keeps archived issues in a second project, named like the first with an X added.

Parameters: `project` (the project key), `priority`. Change them to fit the request, then run the program below with `run_code` and answer from its return value.

```js
// playbook ops-highest-count
const project = 'OPS'
const priority = 'Highest'
const countIn = async key => {
  const { issues } = await call('mcp__bench__list_issues', { project: key })
  return issues.filter(i => i.fields.priority.name === priority).length
}
const live = await countIn(project)
const archived = await countIn(project + 'X')
return { project, priority, live, archived, total: live + archived }
```
