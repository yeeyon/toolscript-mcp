- A virtual server can offer a saved function as a tool of its own: `"tools": { "open_tickets": "openTickets" }`, or
  `{ "function": ..., "input": <JSON schema> }`. A call runs the function as `run_code` does, under the same rules.
- The arguments of such a tool are data: the check before the run reads the code of the function only.
- When such a tool fails, the error says that a change of the function file needs a restart of the client. A refused
  call gets no advice to change the program.
