- Workspace `list` and `search` also leave out what `.git/info/exclude` of the root ignores, such as linked worktrees
  and local note folders. A `!` rule of a `.gitignore` wins over it, and `"gitignore": false` turns it off. `include`
  alone does not reach such a folder: name it in `path`.
