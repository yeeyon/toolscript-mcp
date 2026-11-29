- With `TOOLSCRIPT_PROTOCOL=auto`, a shared stdio server is probed once by the broker with `server/discover`: a server that speaks
  2026-07-28 is shared as a legacy one is (one child for many sessions, each session its own answers and its own tool-list
  stream), and any other server gets the `initialize` it got before, on the same child. A server that exits on the probe is
  started a second time for the session; `TOOLSCRIPT_LEGACY_SERVERS` skips the probe for a server that does that. With
  `legacy`, the default, nothing changes: the child, its first message and the answer to the attach are the bytes of 1.0.5.
