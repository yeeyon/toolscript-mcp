---
servers: [Jira, Atlassian]
identify: [getJiraIssue, atlassianUserInfo]
---
- Most Jira and Confluence tools need a cloudId. If the person gave the site host name (for example "example.atlassian.net"), you can use it as the cloudId. If not, call getAccessibleAtlassianResources first. Use the `cloudId` field of the right site in `data.resources`, not `id`. Do not guess a cloudId or a host name: a site that the person did not grant fails with "isn't explicitly granted".
- atlassianUserInfo and getAccessibleAtlassianResources take no arguments: pass {}.
- After a create or edit, read the issue by key with getJiraIssue. searchJiraIssuesUsingJql can miss recent changes for a few seconds.
