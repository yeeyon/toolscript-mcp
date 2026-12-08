---
servers: [Jira, Atlassian]
identify: [getJiraIssue, atlassianUserInfo]
---
- Most Jira and Confluence tools need a cloudId. Use a site host name (for example "example.atlassian.net") only when the person gave it. Else call getAccessibleAtlassianResources with {} first, and use the `cloudId` of the right site in `data.resources` (the field is `cloudId`, not `id`). Do not guess a host name: a wrong one fails with "isn't explicitly granted".
- atlassianUserInfo and getAccessibleAtlassianResources take no arguments: pass {}.
