- With `TOOLSCRIPT_PROTOCOL=auto`, a direct or lazy stdio server and an HTTP server are asked `server/discover` first (3 s at most) and get the
  2026-07-28 protocol when they answer it; any other server ends on the old protocol as with `legacy`, on a new child or request once.
  `doctor` and `tools` name the protocol of each link that was asked. A call that a server answers with a request for input fails with
  `the server asked for more input before it could answer, and toolscript-mcp gives no input to a server. The call failed. Use another tool, or put the value in the arguments`
  and the run-log code `input-refused`. Without `auto` nothing changes.
