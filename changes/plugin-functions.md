- New plugin skill `/toolscript:functions`: name one local Claude Code skill, and it turns the fixed run of MCP calls in that skill into a saved function. It tests the
  function with `functions check` and `functions try`, shows the function file and a diff of the skill text, and asks once. After a yes it writes the function file, with the
  line `skill: off`, and the changed skill, which calls the function with one `run_code`. toolscript-mcp serves no second skill for the function. It needs package 1.1.1.
