- **MCP Tasks.** Try `TOOLSCRIPT_TASKS=auto` with a trusted `TOOLSCRIPT_BACKGROUND_SERVER`.
  ToolScript checks client support and the status reader before it follows a command. Tasks stay off by default.
- **Late task results.** With a background server set, `run_code` tells a client with Tasks to end its turn when a call moves to
  the background. Before, a model waited with `sleep`, and the result of a finished command came late.
