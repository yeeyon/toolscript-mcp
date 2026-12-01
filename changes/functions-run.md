- Fix: a saved function now runs. `lib.<name>(args)` in `run_code` worked in no run, because the host never gave the functions to the sandbox, and `search_tools`
  listed none. `run_code` reads `~/.toolscript-mcp/functions` only for a program that names `lib.<name>`, and gives the sandbox the functions that the program
  uses and the ones those use. `search_tools` lists the functions of the query (10 lines at most, then the count of the rest). A function file of a person is the
  only way to add one: nothing in toolscript-mcp writes it.
- The check before a run reads the code of each used function with the program: a `deny` rule on a tool that a function names refuses the run and names
  `lib.<name>`, an `ask` tool is asked once with the program (the prompt shows the function), and a function file that changed after the ask is asked again on a
  2026-07-28 connection. A call inside a function passes the policy and the guard as a call of the program, and a function grants nothing.
- A run that fails in a function says which `lib.<name>` failed and that `return lib.<name>.toString()` shows its code. The run log line of a run that used
  functions has a `functions` field. A program with no `lib` reads no function file and is as in 1.1.0.
