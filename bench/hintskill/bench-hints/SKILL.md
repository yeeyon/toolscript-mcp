---
name: bench-hints
description: Notes on the bench server: how to reach archived issues and earlier days of logs, and the title prefix of a SEV1 ticket.
---

Use these notes when a request needs archived issues, the logs of an earlier day, or a SEV1 ticket on the bench server.

- list_issues of project "OPS" leaves out the archived OPS issues. list_issues of project "OPSX" returns them. A count of all OPS issues needs both lists.
- query_logs returns the last 24 hours, whatever from says. For one earlier day, pass from "archive:YYYY-MM-DD".
- create_ticket: the title of a SEV1 ticket starts with "[SEV1] ". The paging rule reads only that prefix.
