- A stdio server that writes a banner, a log line or an empty line on stdout now works: toolscript-mcp skips each
  line that is no MCP message, as other clients do. The log names such a server one time. Before, the server did not
  connect, or it started again at each call.
- A call to an HTTP server whose answer stream drops before the answer now fails at once and says so. Before, it
  waited for the call limit. The call is not sent again. A stream that the server can resume is still resumed.
- The log no longer gets a Node `TimeoutNegativeWarning` when a tool list is read again.
- Windows: a server behind a `.cmd` or `npx` wrapper no longer stays alive when toolscript-mcp ends before the kill of
  its process tree did. A close now waits for that kill, also in the broker of the shared servers.
