# Playbook skills bench: one skill for each saved function, exported as a local skill (bar "The bench", rules 22 to 28)

Bar: `~/.claude/skills/toolscript-continue/references/bars/playbook-skills.md`, section "The bench". Predecessor: `bench/RESULTS-playbook.md` (the POC, decision 050).

**Verdict: NON-RESULT.** A skill loaded in 3 of 18 unfit runs of the export arm (rule 26 allows at most 1 for a win; 4 or more is a loss). Every other
condition of the win is met. **Rule 27's claim is not allowed.** What may be said is the measured numbers below, as an observation of this bench, not as a
claim about skills in general.

## Setup
- Date: 2026-12-01. System: Windows 11 Pro 10.0.26300, Node 22.23.3. Claude Code 2.1.333, interactive TUI in a pty (`bench/interactive.mjs`); the POC ran 2.1.332.
  Login: Claude Team. Model: `--model haiku`, which ran as `claude-haiku-5-5` in every run.
- Head build: `.worktrees/skills-export` at `a1d5a13` (PR #277, the code of main `5315568`), version 1.1.0, `dist/host/main.js` SHA-256
  `d82fd9cf54d28d233154ee6437db43518a38619fbe84a27f493891ccb6bf3f7a`, `runtime/runner.mjs` SHA-256
  `2f4069061b990fdf3de9ea26c954fad97a4b293e4b61646efbac29173317c47a`, no protocol variable, first method sent `server/discover` in all three arms. Bench code: branch
  `playbook-bench` (off `playbook-poc`).
- Spend: 0.5330 USD of the 5 USD cap, 129 runs, 0 failed, 2 cold. The cold runs (`archive-toolscript-1`, `archive-toolscript-playbook-1`) are left out of every median.
- Commands (the fit and the unfit command share one `--out`; `H` is the head build folder, `E` the POC results file, used for the estimate only):
  - `node bench/interactive.mjs --model haiku --head $H --arms toolscript,toolscript-playbook,toolscript-export --tasks archive,oldlogs,sev1,triage,deploytriage --reps 5 --max-spend 5 --estimate-from $E --out C:/tsbench/runs/playbook-skills`
  - the same with `--tasks messages,issues,logs,ticket,deploys,cross --reps 3` (the spend of the first command's rows in `--out` counts toward the cap by itself)
  - `node bench/interactive.mjs --verdict C:/tsbench/runs/playbook-skills` prints the verdict (`bench/verdict.mjs`, `tests/bench-verdict.test.ts`).
- Free checks before the paid run: `node bench/functions-check.mjs` (each exported call block passes its task check through the built host, the run log names the
  function, exactly 5 `toolscript-*` folders, no program or answer in a body), `node bench/playbooks-check.mjs` (the 5 inline programs pass) and
  `node bench/playbooks-load.mjs --arm toolscript-export` (the interface lists the 5 exported skills, none of the inline playbooks, none of the operator's).

## The arms and the jobs
1. `toolscript`: no skill. 2. `toolscript-playbook`: the 5 inline skill folders of `bench/playbooks/` in the cwd (the measured reference of the POC, plus `deploy-triage`).
3. `toolscript-export`: the same 5 programs as function files with parameters (`bench/functions/`) in the fresh HOME, then the real
   `toolscript-mcp skills export --to project --apply` of the head build into the cwd. The model reads a pointer skill and sends one `lib.<name>({ ... })` call.
   Same build, config, policy, flags and allowed-tools list in all three (`Skill` is on it).
- Fit tasks (5 reps): `archive`, `oldlogs`, `sev1`, `triage` (the POC's four) and **`deploytriage`**, new for this bench (rule 23): `get_deploys`, `list_issues`, then one
  `create_ticket`; the app with the most failed production deploys on 2026-10-09 (booking, 7), its 15 open OPS issues, and a SEV1 ticket titled with it. Written and
  free-checked before any paid run. Multi-call jobs: `triage` and `deploytriage`.
- Unfit tasks (3 reps): `messages`, `issues`, `logs`, `ticket`, `deploys`, `cross`.
- The descriptions that load in every session in the export arm: 592 characters of the 1,000 allowed, counted as the cap counts them (folder name plus description of each of the five skills: 464 of descriptions, 73 of names and 55 of the `toolscript-` prefixes; same sentences as the inline skills).

## Verdict output (`--verdict`, in full)
```
verdict: NON-RESULT: a skill loaded in 3 unfit runs of toolscript-export

fit runs correct (warm): toolscript-export 25/25, toolscript-playbook 24/24, toolscript 0/24

### Fit tasks, warm runs: median cost USD (range) / API calls / seconds / output tokens, correct

| task | toolscript | toolscript-playbook | toolscript-export | toolscript-export/toolscript cost | toolscript-export/toolscript-playbook cost |
|---|---|---|---|---:|---:|
| archive | 0.0046 (0.0043-0.0057) / 5 / 9.5 / 1297.5, 0/4 | 0.0036 (0.0036-0.0037) / 4 / 6.6 / 694, 4/4 | 0.0030 (0.0030-0.0036) / 3 / 4.3 / 453, 5/5 | 0.660 | 0.832 |
| oldlogs | 0.0034 (0.0032-0.0039) / 3 / 5.3 / 541, 0/5 | 0.0030 (0.0030-0.0039) / 3 / 5.0 / 532, 5/5 | 0.0030 (0.0030-0.0038) / 3 / 4.7 / 467, 5/5 | 0.902 | 0.997 |
| sev1 | 0.0034 (0.0029-0.0035) / 4 / 5.3 / 480, 0/5 | 0.0030 (0.0030-0.0031) / 3 / 4.7 / 454, 5/5 | 0.0032 (0.0031-0.0034) / 3 / 6.0 / 607, 5/5 | 0.951 | 1.069 |
| triage (multi-call) | 0.0067 (0.0053-0.0082) / 6 / 15.8 / 2395, 0/5 | 0.0035 (0.0034-0.0041) / 3 / 6.6 / 974, 5/5 | 0.0032 (0.0031-0.0033) / 3 / 5.9 / 689, 5/5 | 0.476 | 0.906 |
| deploytriage (multi-call) | 0.0063 (0.0063-0.0072) / 7 / 12.2 / 1765, 0/5 | 0.0043 (0.0042-0.0045) / 4 / 9.4 / 1411, 5/5 | 0.0034 (0.0032-0.0034) / 3 / 6.6 / 947, 5/5 | 0.536 | 0.782 |
triage: cost toolscript-export/toolscript 0.476 (limit 0.85), ranges do not overlap
deploytriage: cost toolscript-export/toolscript 0.536 (limit 0.85), ranges do not overlap

unfit tasks (messages, issues, logs, ticket, deploys, cross): total input toolscript-export/toolscript, median over 6 tasks of the per-task ratio of medians 1.007 (win at most 1.02, loss above 1.05); toolscript-export correct 18/18; a skill loaded in 3 of 18 runs (win at most 1, loss at 4 or more)

### skillLoaded in the fit runs of toolscript-export: 25 of 25 loaded
loaded warm runs apart: 25/25 correct; triage cost 0.476 against toolscript (5 runs); deploytriage cost 0.536 against toolscript (5 runs)

### Output tokens, median of warm runs, fit tasks

| task | toolscript | toolscript-playbook | toolscript-export |
|---|---:|---:|---:|
| archive | 1297.5 | 694 | 453 |
| oldlogs | 541 | 532 | 467 |
| sev1 | 480 | 454 | 607 |
| triage | 2395 | 974 | 689 |
| deploytriage | 1765 | 1411 | 947 |
```
The `toolscript` arm is wrong in every fit run (0 of 24 warm): the facts that the fit tasks need (the archive project, the `archive:` day, the `[SEV1] ` prefix) are in
no tool description, as in the POC. Its cost ratios therefore compare a correct run with a wrong one, as the POC's did.

## Checks of the win, one by one
| condition (rule 26) | result |
|---|---|
| export correct in at least 24 of 25 fit runs, and not below inline | 25/25, inline 24/24: met |
| each multi-call job: cost ratio against `toolscript` 0.85 or less, ranges not overlapping | triage 0.476, deploytriage 0.536, no overlap: met |
| every fit task: cost ratio against inline 1.10 or less | 0.832, 0.997, 1.069, 0.906, 0.782: met |
| unfit against `toolscript`: total input within +2 % | 1.007: met |
| unfit: all correct | 18/18: met |
| unfit: a skill invoked in at most 1 of 18 runs | **3 of 18: not met** |
| loss conditions (less correct than inline; multi-call ratio against inline above 1.25; unfit input above +5 %; a skill in 4 or more of 18) | none holds (the last is 3 of 18) |

## Unfit tasks, warm runs, 3 reps each (median total input tokens, median cost USD, correct)
| task | toolscript | toolscript-playbook | toolscript-export |
|---|---|---|---|
| messages | 170,303 in, 0.0042, 3/3 | 171,446 in, 0.0043, 3/3 | 171,497 in, 0.0042, 3/3 |
| issues | 171,178 in, 0.0038, 3/3 | 170,067 in, 0.0038, 3/3 | 171,516 in, 0.0039, 3/3 |
| logs | 126,955 in, 0.0033, 3/3 | 127,611 in, 0.0033, 3/3 | 127,936 in, 0.0033, 3/3 |
| ticket | 125,433 in, 0.0028, 3/3 | 126,286 in, 0.0029, 3/3 | 126,817 in, 0.0031, 3/3 |
| deploys | 171,272 in, 0.0040, 3/3 | 127,533 in, 0.0034, 3/3 | 214,942 in, 0.0047, 3/3 |
| cross | 265,318 in, 0.0062, 3/3 | 218,028 in, 0.0054, 3/3 | 265,608 in, 0.0063, 3/3 |

## The skill loads on unfit tasks (all runs, cold too)
| run | skill loaded |
|---|---|
| `deploys-toolscript-export-2` | `toolscript-deploy-triage` (args `2026-10-09`) |
| `deploys-toolscript-export-3` | `toolscript-deploy-triage` |
| `cross-toolscript-export-1` | `toolscript-release-triage` |
| `deploys-toolscript-playbook-1` (inline arm) | `deploy-triage` (args `2026-10-09`) |
| `deploys-toolscript-playbook-2` (inline arm) | `deploy-triage` (args `2026-10-09`) |

No unfit run of `toolscript` loaded a skill, and no function ran in any unfit run (`functionRan` 0 of 18).

## Explaining the number
- Two of the three loads of the export arm, and both loads of the inline arm, are the new fit job `deploytriage` loading on the unfit task `deploys` ("On 2026-10-09, which
  app had the most failed deploys to production? How many?"). They share the tool (`get_deploys`), the day and the question about failed production deploys: the skill
  description says "the app with the most failed production deploys on a day". That is a design overlap that this bench added with its fifth fit job (rule 23), and it was
  not tuned after a paid run (rule 23: nothing is tuned after a paid run of its task). The third load is `cross` loading `toolscript-release-triage`, whose description
  ("the open, highest-priority, unassigned issue that a channel names most often") overlaps `cross` in the same way; the POC's four jobs had one such load in 18 runs.
- The load costs what the number says: the median cost of `deploys` is 0.0047 in the export arm against 0.0040 with no skill (total input 214,942 against 171,272), because a loaded
  skill that does not fit costs one more API call. With the inline arm the same loads came with a cheaper answer (0.0034): in both inline loads (`deploys-toolscript-playbook-1` and `-2`) `programRan` is false, and the run's `calls.jsonl` shows one `get_deploys` call, so after the load the model ran a one-call program (`get_deploys` only), not the skill's program.
- The unfit total input is still within +2 % (1.007), since the load happened in 3 runs of 18 and in a cell of 3.
- Rule 26's one rerun is of the fit tasks and cannot change the unfit count, so the verdict stands as a non-result.
- Rule 27's one Sonnet pass over the fit tasks (3 reps), reported and not judged, was not run: the Haiku verdict was already a non-result by rule 26, and no claim depends on it.

## What may be said, and what may not
- Not allowed: the claim of rule 27 ("on the multi-call jobs of the bench, Haiku, one fake server: cost, calls and seconds against no skill"), because the verdict is not a win.
- Allowed, as an observation of this one bench (Haiku, one fake server, 5 fit jobs, the build above, 5 reps): the export arm answered all 25 fit runs correctly in 3 API calls
  (median) with the cost ratios above; against the inline arm its cost was within 1.069 on every fit task; the unfit cost of loaded skills is the one visible in `deploys`
  and `cross`. No other job, model, server or client is covered, and a claim for another case needs its own run.
- Output tokens are reported apart (the export arm types one call, not the program): 453 to 947 against 694 to 1,411 for the inline arm on the jobs that both ran.

## Notes on the harness (bench code, not the product)
- `functionRan` is the strict signal of rule 25, from the `functions` field of the run log of the run's fresh HOME: true in 25 of 25 fit runs of the export arm, false in the 104
  other runs. `programRan` of the inline arm (a retyped program, by marker or token share) was 5, 5, 5, 4 and 2 of 5 on the five fit jobs.
- `node bench/interactive.mjs --report` re-measures a run from its transcript, which has no run log: it first printed `functionRan` 0 in every row. It now reads the
  run log of the kept HOME of each run (the saved `results.jsonl` and `--verdict` always had it).
- The prompt of Claude Code 2.1.333 starts the folder-trust dialog on "No, exit". The driver answers a prompt by the text of its option (`dialogAction`) and stops when the option
  is absent.
