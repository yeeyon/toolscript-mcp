- **MCP Tasks for Workspace.** With `TOOLSCRIPT_TASKS=auto` and no `TOOLSCRIPT_BACKGROUND_SERVER`, a long background task
  of Workspace becomes an MCP Task that ends with its exit code. `tasks/cancel` ends its process tree.
  A task that reaches its own time limit is reported as a failure that names the limit.
