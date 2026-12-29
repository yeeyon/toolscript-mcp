- Errors show a path, a host and a URL with no login or query from `env` and `headers`, and plain words such as a
  region or a model under a name that says so. A value under a name with a secret word stays hidden.
- Errors keep links and JSON bodies whole: a sign-in link, `?page=2`, a time and an anchor stay. A hidden value of
  a URL keeps its name.
