- With `TOOLSCRIPT_PROTOCOL=auto`, a call to a tool of an HTTP server on the 2026-07-28 protocol now sends the `Mcp-Param-*` headers
  of the parameters that the tool's input schema marks with `x-mcp-header`. Before, such a call (every GitHub MCP tool that takes `owner`)
  failed with `-32020: header mismatch: missing Mcp-Param-owner header`. `legacy` and a stdio server are unchanged.
