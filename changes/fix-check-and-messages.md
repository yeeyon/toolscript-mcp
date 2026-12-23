- A regular expression after `=>` or after a word such as `return` no longer hides the calls after it from the check
  before a run.
- Hide a server's secrets in the text of a failed tool result too.
- A refusal of `run_code` shows the reason of a failed server as one line of at most 500 characters, as `search_tools`
  does.
- A short entry of `search_tools` shows the description of a tool that starts on its second line.
