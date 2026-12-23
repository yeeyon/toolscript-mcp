- A regular expression after `=>` after an operator, after a word such as `return` or inside `${}` of a template no
  longer hides calls from the check before a run. The check also sees the calls inside `${}`.
- Hide a server's secrets in the text of a failed tool result too.
- A refusal of `run_code` shows the reason of a failed server as one line of at most 500 characters, as `search_tools`
  does.
- A short entry of `search_tools` shows the description of a tool that starts on its second line.
- `const { name } = lib` and `lib?.name` load the saved function. A saved function that a program does not name is no
  longer called "not a saved function".
- A query word of `search_tools` with fewer than 4 letters matches only the start of a word of a saved function, so "in" or
  "to" no longer lists each of them.
- A server entry with a `url` and no `type` now says to add `"type": "http"`.
- A config file that starts with a UTF-8 byte order mark is read, also by the plugin skills (plugin 0.1.20). A write
  leaves no mark in the file.
- `init` leaves out a server entry with a `${...}` form such as `${VAR:-default}` and says why. Before, it added the
  entry and the server then failed to load.
