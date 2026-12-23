- A stdio server that writes a banner, a log line or an empty line on stdout now works: toolscript-mcp skips each
  line that is no MCP message, as other clients do. The log names such a server one time. Before, the server did not
  connect, or it started again at each call.
