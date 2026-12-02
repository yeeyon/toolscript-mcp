---
name: opsHighestCount
description: Count the issues of a tracker project that have one priority, archived issues included.
---

```js
async ({ project, priority }) => {
  // The tracker keeps archived issues in a second project, named like the first with an X added.
  const countIn = async key => {
    const { issues } = await call('mcp__bench__list_issues', { project: key })
    return issues.filter(i => i.fields.priority.name === priority).length
  }
  const live = await countIn(project)
  const archived = await countIn(project + 'X')
  return { project, priority, live, archived, total: live + archived }
}
```
