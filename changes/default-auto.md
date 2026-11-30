- The default of `TOOLSCRIPT_PROTOCOL` is now `auto`, so a person who sets nothing gets the 2026-07-28 protocol where the other side has it
  and the old protocol everywhere else (decision 048).
- To go back, set `TOOLSCRIPT_PROTOCOL=legacy` in the `env` of the client entry and restart the client. That is the protocol of 1.0.5, byte for
  byte. Removing the variable does not go back.
- To keep one server on the old protocol, put its key in `TOOLSCRIPT_LEGACY_SERVERS=<key>` and leave the rest on `auto`.
- What `auto` does: a client that opens with `server/discover` gets a 2026-07-28 session, with Skills and approval by `input_required`; a client that
  opens with `initialize` gets the session of 1.0.5. Each direct, lazy or HTTP server is asked `server/discover` first (3 s at most) and any server
  that does not answer it gets the old protocol on one more start (stdio) or one more request (HTTP), so a silent server starts 3 s later and a slow `npx` entry can be probed late.
  Sharing, lazy start and `TOOLSCRIPT_SKILLS` keep their defaults. `doctor` and `tools` name the protocol of each link.
