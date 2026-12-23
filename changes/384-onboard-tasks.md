- `toolscript-mcp onboard tasks` finds the build and test commands of the current folder (npm scripts, `.sln` and
  `.slnx` files) and prints them as Workspace tasks. It is a dry run: it runs no command and writes nothing. (#384)
- `toolscript-mcp onboard tasks --apply --take <name,name> --plan <hash>` writes the taken tasks into the config as
  background tasks. It adds no allow rule and changes no client file, and prints the `allow` command. (#384)
