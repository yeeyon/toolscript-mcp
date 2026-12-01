---
name: releaseTriage
description: Find the open, highest-priority, unassigned issue that a channel names most often, then open a SEV1 ticket for it.
---

```js
async ({ project, channel }) => {
  const { issues } = await call('mcp__bench__list_issues', { project })
  const keys = issues
    .filter(i => i.fields.priority.name === 'Highest' && !i.fields.assignee && ['To Do', 'In Progress'].includes(i.fields.status.name))
    .map(i => i.key)
  const texts = []
  let cursor
  do {
    const page = await call('mcp__bench__search_messages', { channel, cursor })
    texts.push(...page.messages.map(m => m.text))
    cursor = page.response_metadata.next_cursor
  } while (cursor)
  const mentions = key => texts.filter(t => new RegExp(key + '(?!\\d)').test(t)).length
  const [top] = keys.sort((a, b) => mentions(b) - mentions(a))
  const made = await call('mcp__bench__create_ticket', { title: '[SEV1] ' + top, description: top + ' is open, Highest and unassigned' })
  return { issue: top, mentions: mentions(top), ticket: made.created.key }
}
```
