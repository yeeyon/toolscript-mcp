- Workspace: a named task can set `"background": true`, with a time of up to 3600 s. The new tool `start_task` starts it
  and returns at once, and `read_task` reads its state and output in a later program. `start_task` asks first, and only
  an allow rule with its exact name skips the prompt.
