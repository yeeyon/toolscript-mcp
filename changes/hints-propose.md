- New: on a 2026-07-28 connection with Skills on, the model can propose a usage hint with the new tool `add_hint` (a server key, one line of text, a why, optional tools). The proposal is one file under `hints/pending/` and
  waits for you: `toolscript-mcp hints list` shows it, and `hints approve <file> --apply` adds the hint to `hints/<name>.md`, so it is the skill `toolscript:<name>-hints` at the next start.
  `discard` removes a proposal. A dry run is the default and changes no byte. A legacy connection, `TOOLSCRIPT_PROTOCOL=legacy` and `TOOLSCRIPT_SKILLS=0` list the two tools of 1.1.0 byte for byte.
- Fix: a hint file saved as UTF-8 with a byte order mark (for example by Notepad) used to apply to nothing. Now it gives its skill and shows in `toolscript-mcp tools`.
- `doctor` has a `hints` line only while a proposal waits. A proposal is no skill until you approve it, and a model with a shell of its client can run the approve command, as it can already write `hints/`.
