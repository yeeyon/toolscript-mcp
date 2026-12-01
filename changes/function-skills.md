- Each saved function that has a description of its own is now one MCP skill, named for the function (`releaseTriage` gives `release-triage`), in place
  of the one skill `saved-functions`. Its text tells the model to run the function with one call (`return await lib.<name>({ ... })`) and not to retype
  it. The skill list puts function skills first by name, then hint skills.
- The description of a function skill is your own `description` line, only when it is one line of 20 to 160 characters with no `<`, `>`, backtick, `http:`,
  `https:`, control or format character. Otherwise the function goes into `more-hints` as a heading, a signature and a call block, and `doctor` names it
  with the reason. A list with no function file is the list of 1.1.0, byte for byte.
