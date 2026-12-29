- A server removes the `saveFile` folders under `~/.toolscript-mcp/files/` that no session used for 7 days, 20 minutes
  after it starts, at most 100 folders at a start. So the first runs after the update remove the old folders of earlier
  versions. Copy a file that you want to keep to another folder.
- A session of 1.1.6 or earlier that still runs does not mark its folder as used: if it wrote no file for 7 days, its
  files are removed. The folders of `toolscript-mcp run` go after 7 days too.
- `TOOLSCRIPT_FILES_KEEP=1` turns the removal off.
