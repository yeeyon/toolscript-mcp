# v2 roadmap checks with a real Claude Code (ADR 0154, issue #154)

Run on 2026-11-29: Claude Code 2.1.332, Windows 11, a Claude Pro claude.ai login, `MCP_PROTOCOL_NEGOTIATION=auto` where a row
says so, Code Mode off. The base is the published `toolscript-mcp@1.0.5` tarball (main.js SHA-256
`bafac269650da58154a48d7ff9c147331784749cbf90a83212e460439b72c348`, the value of `PINNED_105` in `bench/arms.mjs`).

| Head | Commit | main.js SHA-256 |
|---|---|---|
| `origin/v2` | `f162fc0` | `0a4dd4f237c246df36ad4ec5875535afdd5370fc158115b51916ef3a082190cc` |
| `origin/skills-serve` | `b0b3560` | `0a2b06115306335e4d9db544868a295b10b198820603964ee5b2f7cf0f87b5ed` |
| `origin/modern-approval` | `b322b32` | built from the commit, not hashed |

## 1. Upgrade and rollback (`tests/upgrade.e2e.mjs`, no model)

`node tests/upgrade.e2e.mjs --base <1.0.5> --head <head>` from the checkout of each head: 7 of 7 cases pass on `v2`,
`skills-serve` and `modern-approval` (OAuth store both ways with and without the issuer stamp, mixed hosts on one HOME, rollback
and upgrade read).

## 2. Era 2026-07-28

With `TOOLSCRIPT_PROTOCOL=auto` on `skills-serve`, Claude Code sends `server/discover`, `subscriptions/listen`, then
`server/discover`, `skills/list`, `resources/list` and `tools/list` with the 2026-07-28 envelope. With 1.0.5 it gets -32601 for
`server/discover` and sends `initialize`. The `skills/list` request alone carries `io.modelcontextprotocol/skills` in its client
capabilities. Skills: `bench/RESULTS-skills.md`.

## 3. Approval on 2026-07-28 (MRTR), an `ask` rule on `create_ticket`

| Head | What Claude Code got | Retry of `tools/call` | Downstream calls |
|---|---|---|---|
| `skills-serve` (before Phase 3) | a complete result: "the program did not run, because some tools need approval and this MCP client cannot ask the person. No call was made." | none | 0 |
| `modern-approval`, Accept | `input_required` with `inputRequests.approve` (`elicitation/create`, form mode) and a `requestState`. The form "MCP server “toolscript” requests your input" showed. | `inputResponses: {approve: {action: "accept", content: {}}}` and the `requestState` | 1 (`INC-101`) |
| `modern-approval`, Esc | the same `input_required` | `{action: "cancel"}` and the `requestState` | 0: "the person did not approve" |
| `modern-approval`, Decline | the same `input_required` | `{action: "decline"}` and the `requestState` | 0: "the person did not approve" |

The client declared `elicitation: {form: {}, url: {}}` in each request. So section 8 holds: before Phase 3 an `ask` decision on a
modern client is a refusal, never an allow. With Phase 3 the approval goes through `input_required`, and only an accept runs the call.

## 4. List changes

Claude Code opens `subscriptions/listen`. No head sends a list change upstream (each declares `tools: {listChanged: true}`, and the
tool list of toolscript is fixed), so the receipt of a change is not tested.

## 5. Budgets (section 9), interactive bench, Sonnet 5.5, 6 tasks, 3 reps, warm runs

| Run | Arms | Correct | Total input, median of per-task ratios | First-call input | Failed `run_code` |
|---|---|---|---:|---:|---|
| release, head `v2` | 1.0.5, legacy, default | 18/18 each | legacy against 1.0.5: -0.02 % | 0.00 % | 0 against 0 |
| `auto`, head `skills-serve` | legacy, auto | 18/18 each | auto against legacy: -0.16 % | +0.01 % | 0 against 0 |

- The pass rule of `bench/arms.mjs` passed every line of the release run. `origin/v2` does not hold the protocol switch (PR 9 is on
  `main` only): its arms `toolscript-legacy` and `toolscript` ran the same code, so their difference (+0.19 %) is noise.
- The `auto` arm sets `MCP_PROTOCOL_NEGOTIATION=auto` on Claude Code and `TOOLSCRIPT_PROTOCOL=auto` on the entry, with no hint file,
  so no skill. Its downstream link stayed on `initialize`: `skills-serve` has no modern downstream (PR 10). Mean cost of a run: $0.0637
  legacy, $0.0638 auto.
- Spend at list prices: $3.54 for the release run and $2.29 for the `auto` run, on the Pro subscription.
