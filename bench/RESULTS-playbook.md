# Playbook POC: does a local skill with a tested program save tokens, calls and time? (decision 050)

Bar: `~/.claude/skills/toolscript-continue/references/bars/playbook-poc.md`. No README or docs claim follows from this file (decision 050: none before
the owner's #229 rerun). Haiku only, one fake server, 4 fit jobs: no claim covers another model, server or job, and no absolute saving is promised
(a run costs about 0.3 to 0.7 cents).

## Setup
- Date: 2026-11-30. System: Windows 11 Pro 10.0.26300, Node 22.23.3. Claude Code 2.1.332, interactive TUI in a pty (`bench/interactive.mjs`). Login: Claude
  Team (the TUI header). Model: `--model haiku`, which ran as `claude-haiku-5-5` in every run.
- Build: the head build of `6bf9cf5` (version 1.0.5 in package.json), `dist/host/main.js` SHA-256
  `749dd46d0afa2e9b19dc8bdc2482fb0540eb3e9c1cae992dc863dfb6b68ad9f2`, `runtime/runner.mjs` SHA-256 `2f4069061b990fdf3de9ea26c954fad97a4b293e4b61646efbac29173317c47a`,
  no protocol variable (default `legacy`). Bench code: branch `playbook-poc` at `d9dd8da`.
- Commands (cap 5 USD for the POC; the rerun had its own cap of 1 USD):
  - `node bench/interactive.mjs --model haiku --arms toolscript,toolscript-hintskill,toolscript-playbook --tasks archive,oldlogs,sev1,triage --reps 5 --max-spend 5 --out C:/tsbench/runs/playbook-poc`
  - the same with `--tasks messages,issues,logs,ticket,deploys,cross --reps 3` and the same `--out` (the 114 runs of the bar)
  - the fit command again with `--out C:/tsbench/runs/playbook-poc-rerun` and `--max-spend 1` (the one rerun that item 14 allows)
- Spend: main run 0.4687 USD (fit 0.2458, unfit 0.2229), rerun 0.2568 USD, one smoke of 3 runs 0.0176 USD. Total 0.7431 USD of the 5 USD cap.
- Tables: `node bench/interactive.mjs --report <out>` re-renders the main run and the rerun from their transcripts. The per-task tables below and the
  verdict numbers come from `results.jsonl` of both folders (medians of warm runs; total input is fresh + cache read + cache write).
- Cold runs: none in the main run, one in the rerun (oldlogs, hintskill); it is left out of every median, as the bar says.

## The arms, and one change from the bar
1. `toolscript`: no hint file, no skill.
2. The bar named `toolscript-hint` (the bench hint as `bench.md` in the fresh HOME). **That arm was dropped and replaced by `toolscript-hintskill`.**
   Reason: a user hint file never reaches the model in this build on the default protocol. `node bench/hint-probe.mjs` asks every surface that a model reads
   (initialize, `tools/list`, `search_tools`, `run_code` after a good call, a failed call and a wrong tool name) with `hints/bench.md` in HOME:
   0 of the 3 sentences appear on any of them, on the default protocol and on `TOOLSCRIPT_PROTOCOL=auto`. Hint files are served only as MCP Skills on a
   2026-07-28 connection (`docs/skills.md`), and `hintsFor` (`src/core/hints.ts`) has had no caller in `src/` since the fork. The smoke run agrees: the
   `toolscript-hint` run had `hintShown` false and a wrong answer. So the hint-file arm measures arm 1 (item 11, "Hint not shown"), and a comparison
   against it says nothing about hints. `toolscript-hint` is still defined in `bench/arms.mjs` and was not part of the 114 runs.
   `toolscript-hintskill` gives the same three facts of `BENCH_HINT` as one local skill (`.claude/skills/bench-hints/SKILL.md`, no program) in the arm's cwd.
   The question it answers is the sharper one: does a tested program beat the same facts delivered as a local skill?
3. `toolscript-playbook`: no hint file; the cwd holds the 4 skills of `bench/playbooks/` (`ops-highest-count`, `logs-errors-on-day`, `sev1-ticket`, `release-triage`).
   Each has a one-line description, a use line and one program with a marker line `// playbook <name>`.
- All three arms: same head build, config, policy, flags and one allowed-tools list (`Skill` is on it: in `dontAsk` mode an unallowed tool is refused).
  Free checks that ran before any paid run: `node bench/playbooks-check.mjs` (each program passes its task check through the built host with no model: archive 64,
  oldlogs 1313, sev1 INC-101, triage OPS-77 and INC-101; no answer inside a skill; `bench-hints` holds the 3 bullets and no program) and
  `node bench/playbooks-load.mjs --allow-skill --arm <arm>` (the TUI with `--setting-sources project` lists the skills of that arm only, none of the
  operator's 21 skills and none of the other arm's).
- The descriptions that load in every session:
  - `ops-highest-count`: Count the issues of a tracker project that have one priority, archived issues included.
  - `logs-errors-on-day`: Count the error logs of one service on one earlier day.
  - `sev1-ticket`: Create one severity 1 (SEV1) incident ticket with the prefix that the paging rule reads.
  - `release-triage`: Find the open, highest-priority, unassigned issue that a channel names most often, then open a SEV1 ticket for it.
  - `bench-hints`: Notes on the bench server: how to reach archived issues and earlier days of logs, and the title prefix of a SEV1 ticket.

## Fit tasks (5 reps each, warm runs). Main run and rerun side by side
Cells are "main / rerun". Cost is the median in USD with the range of the main run, and correct is runs correct out of runs (warm).

| task | arm | correct | cost USD, median (range of main) | API calls | total input tokens | output tokens | seconds |
|---|---|---|---|---|---|---|---|
| archive | toolscript | 0/5, 0/5 | 0.0045 (0.0040-0.0057) / 0.0046 | 5 / 5 | 213,556 / 212,368 | 1,175 / 1,310 | 8.5 / 10.0 |
| archive | hintskill | 5/5, 5/5 | 0.0041 (0.0035-0.0050) / 0.0041 | 4 / 4 | 170,579 / 170,939 | 1,210 / 1,216 | 7.9 / 10.4 |
| archive | playbook | 5/5, 5/5 | 0.0036 (0.0036-0.0037) / 0.0036 | 4 / 4 | 169,132 / 168,960 | 652 / 594 | 6.6 / 6.6 |
| oldlogs | toolscript | 0/5, 0/5 | 0.0034 (0.0032-0.0038) / 0.0034 | 3 / 3 | 127,171 / 127,125 | 633 / 744 | 5.6 / 5.9 |
| oldlogs | hintskill | 5/5, 4/4 | 0.0037 (0.0033-0.0038) / 0.0037 | 4 / 4 | 169,333 / 169,363 | 489 / 528 | 5.3 / 6.0 |
| oldlogs | playbook | 5/5, 5/5 | 0.0030 (0.0030-0.0031) / 0.0031 | 3 / 3 | 126,231 / 126,266 | 529 / 550 | 4.8 / 5.1 |
| sev1 | toolscript | 0/5, 0/5 | 0.0034 (0.0034-0.0034) / 0.0035 | 4 / 4 | 167,322 / 167,795 | 489 / 568 | 5.1 / 6.3 |
| sev1 | hintskill | 5/5, 5/5 | 0.0034 (0.0030-0.0035) / 0.0034 | 4 / 4 | 167,975 / 167,985 | 456 / 475 | 5.0 / 6.0 |
| sev1 | playbook | 5/5, 5/5 | 0.0030 (0.0029-0.0031) / 0.0030 | 3 / 3 | 126,206 / 126,202 | 479 / 463 | 4.4 / 4.5 |
| triage | toolscript | 0/5, 0/5 | 0.0068 (0.0059-0.0082) / 0.0073 | 6 / 6 | 270,096 / 271,533 | 2,375 / 2,702 | 15.7 / 16.8 |
| triage | hintskill | 5/5, 5/5 | 0.0067 (0.0060-0.0070) / 0.0068 | 6 / 7 | 271,580 / 315,127 | 2,526 / 2,409 | 15.0 / 17.4 |
| triage | playbook | 5/5, 5/5 | 0.0034 (0.0034-0.0035) / 0.0034 | 3 / 3 | 127,457 / 127,459 | 906 / 939 | 6.3 / 7.9 |

Correct, fit runs, warm: toolscript 0 of 20 in each run, hintskill 20 of 20 (main) and 19 of 19 (rerun), playbook 20 of 20 in each run. The wrong answers of
arm 1 are the missing fact (the archive, the earlier day, the `[SEV1] ` prefix), as the hint tasks were built to show.

## Unfit tasks (3 reps each, main run, warm). What the skills cost where none fits
| task | arm | correct | cost USD, median (range) | API calls | total input tokens | output tokens | seconds |
|---|---|---|---|---|---|---|---|
| messages | toolscript | 3/3 | 0.0043 (0.0042-0.0044) | 4 | 170,054 | 1,433 | 8.8 |
| messages | hintskill | 3/3 | 0.0045 (0.0045-0.0050) | 4 | 172,318 | 1,706 | 9.8 |
| messages | playbook | 3/3 | 0.0044 (0.0042-0.0046) | 4 | 171,054 | 1,440 | 8.8 |
| issues | toolscript | 3/3 | 0.0038 (0.0038-0.0038) | 4 | 170,375 | 717 | 6.3 |
| issues | hintskill | 3/3 | 0.0042 (0.0041-0.0044) | 4 | 172,986 | 1,249 | 7.9 |
| issues | playbook | 3/3 | 0.0040 (0.0040-0.0044) | 4 | 172,960 | 734 | 7.6 |
| logs | toolscript | 3/3 | 0.0033 (0.0033-0.0035) | 3 | 126,718 | 568 | 4.7 |
| logs | hintskill | 3/3 | 0.0038 (0.0038-0.0038) | 4 | 169,401 | 586 | 6.0 |
| logs | playbook | 3/3 | 0.0033 (0.0033-0.0034) | 3 | 127,185 | 589 | 5.0 |
| ticket | toolscript | 3/3 | 0.0028 (0.0028-0.0029) | 3 | 125,137 | 305 | 3.8 |
| ticket | hintskill | 3/3 | 0.0032 (0.0032-0.0032) | 3 | 126,515 | 699 | 5.0 |
| ticket | playbook | 3/3 | 0.0029 (0.0029-0.0030) | 3 | 125,858 | 382 | 4.4 |
| deploys | toolscript | 3/3 | 0.0039 (0.0039-0.0040) | 4 | 170,742 | 812 | 6.6 |
| deploys | hintskill | 3/3 | 0.0045 (0.0041-0.0046) | 5 | 214,315 | 940 | 7.9 |
| deploys | playbook | 3/3 | 0.0040 (0.0039-0.0040) | 4 | 171,301 | 748 | 6.3 |
| cross | toolscript | 3/3 | 0.0062 (0.0046-0.0066) | 6 | 266,634 | 2,082 | 12.7 |
| cross | hintskill | 3/3 | 0.0056 (0.0054-0.0061) | 5 | 220,236 | 2,521 | 14.8 |
| cross | playbook | 3/3 | 0.0057 (0.0050-0.0058) | 5 | 219,804 | 2,316 | 12.8 |

Median over the 6 tasks of the per-task ratio of medians against arm 1: total input playbook 1.005, hintskill 1.014; cost playbook 1.025. All 18 runs of each arm
are correct. The playbook arm is within 1.6% of arm 1 on total input on five of the six tasks (`cross`: -17.6%, where both skill arms did better than arm 1).
The hintskill arm is within 1.6% on `messages`, `issues` and `ticket`, and above arm 1 on `logs` (+33.7%) and `deploys` (+25.5%), where its `Skill` call added an API call and a cache write.

## Load rate and the other columns (item 9, item 11)
All runs, cold ones too. `skillLoaded` is a `Skill` call that names a playbook (for the hintskill arm, `bench-hints`), `programRan` a `run_code` input that is a
playbook program, `programMarker` the marker line only, `hintShown` a sentence of `BENCH_HINT` reached the model (a tool result, or a load of `bench-hints`).

| runs | arm | n | skillLoaded | programRan | programMarker | hintShown |
|---|---|---|---|---|---|---|
| fit, main | toolscript | 20 | 0 | 0 | 0 | 0 |
| fit, main | hintskill | 20 | 20 | 0 | 0 | 20 |
| fit, main | playbook | 20 | 20 | 20 | 0 | 0 |
| fit, rerun | toolscript | 20 | 0 | 0 | 0 | 0 |
| fit, rerun | hintskill | 20 | 20 | 0 | 0 | 20 |
| fit, rerun | playbook | 20 | 20 | 20 | 2 | 0 |
| unfit, main | toolscript | 18 | 0 | 0 | 0 | 0 |
| unfit, main | hintskill | 18 | 18 | 0 | 0 | 18 |
| unfit, main | playbook | 18 | 1 | 0 | 0 | 0 |

- **Skill not loaded:** the playbook arm loaded its skill in 40 of 40 fit runs (0 of 20 below the limit of 2). So no fit run of arm 3 measures arm 1, and all runs are judged.
- **`programRan` and the marker:** the model dropped the `// playbook` comment when it retyped the program in 38 of 40 fit runs (the marker survived in 2). `programRan`
  therefore uses the token share of the program (at least 80% of its own tokens, `bench/arms.mjs`), which a self-written solution of the unfit tasks never reached (0 of 18
  runs of any arm). It is a heuristic; `programMarker` is the strict count.
- **Hint not shown:** shown in 40 of 40 fit runs of the hintskill arm and in 18 of 18 unfit runs, because the model loads `bench-hints` every time. In the hint-file arm of the
  bar it would have been 0 (see the change above).
- **The description loads in every session:** median first-call input tokens, warm, fit runs: toolscript 41,492, hintskill 41,537 (+45), playbook 41,641 (+149); unfit runs
  41,491, 41,535 (+44), 41,642 (+151). The four narrow descriptions cost about 37 tokens each, the one broad description 45.
  Playbook invoked in unfit runs: **1 of 18** (`cross-1`, which names the same tools as `release-triage`; it loaded the skill and then wrote its own program). `bench-hints` loaded in **18 of 18** unfit runs.
- **Cache:** each arm has its own prefix; every median is of warm runs. Total input (fresh + read + write) is in the tables beside cost.
- **Output tokens:** arm 3 retypes its program as the `run_code` input. Median output (main run), arm 3 against arm 2, fit tasks: archive 652 / 1,210 (-46%), oldlogs 529 / 489, sev1 479 / 456, triage 906 / 2,526 (-64%). Typing the program costs little against
  the exploration that arm 2 does. API calls per task (median, main run; the rerun differs only on triage hintskill, 7): archive 4 / 4 / 4, oldlogs 3 / 4 / 3, sev1 4 / 4 / 3, triage 6 / 6 / 3 for toolscript / hintskill / playbook. The extra `Skill` round trip
  did not cancel a saved `search_tools` on any fit task: arm 3 has the fewest or equal API calls on all four.

## The verdict, computed (item 12 to 14)
Rules applied to warm runs. Per-task ratio of medians, arm 3 against the better of arms 1 and 2. "Better" is read in two ways, because arm 1 is cheaper than arm 2 on oldlogs and
sev1 but correct in 0 of 20 fit runs: (a) the literal reading, the arm with the lower median cost, and (b) the cheaper of the arms that are correct on the task, which is arm 2 on all four tasks.

| task | ratio (a) | ratio (b) | ranges do not overlap (b), main / rerun |
|---|---|---|---|
| archive | 0.893 (arm 2) | 0.893 | no / yes |
| oldlogs | 0.895 (arm 1) | 0.818 | yes / yes |
| sev1 | 0.888 (arm 1) | 0.881 | no / no |
| triage | 0.508 (arm 2) | 0.508 | yes / yes |

- Tasks with ratio 0.85 or less and non-overlapping ranges: **(a) 1 of 4 (triage), (b) 2 of 4 (oldlogs, triage)**, in the main run, in the rerun and pooled (10 runs a cell). Win needs 3 of 4.
- Median over the four tasks of the cost ratio: (a) 0.891 main, 0.876 rerun, 0.881 pooled; (b) 0.850, 0.840, 0.849. The loss limit is 0.95.
- Correctness: arm 3 20 of 20 (and 40 of 40 pooled), arm 2 20 of 20 (39 of 39), arm 1 0 of 20. The correctness win needs arms 1 and 2 at 10 or less: arm 2 is at 20.
- Unfit limits: total input median ratio 1.005 (limit 1.02), 18 of 18 correct, 1 of 18 invoked a playbook (win limit 1, loss limit 4). Met.

**Item 12, win: not met** (cost condition, 2 of 4 tasks at best, and no correctness win because arm 2 is as correct as arm 3).
**Item 13, loss: not met** (arm 3 not less correct than arm 2; median fit cost ratio 0.85 to 0.89, under 0.95; unfit total input +0.5%, under +5%; 1 of 18 unfit invoked, under 4).
**Item 14, non-result: this is it** (anything between win and loss). No cell has fewer than 3 warm runs (the smallest has 4), `skillLoaded` false in 0 of 20 fit runs, and no task has a range wider than 30% of its median in both
arms compared (arm 3 on sev1 in the rerun is exactly 30%, arm 2 is 13%). The one rerun that item 14 allows was done, gave the same result (2 of 4 tasks; the ratios moved by at most 0.032, archive 0.893 to 0.861), and **the non-result stands**.

## Go or no-go for the product design
By the bar: **non-result, so no go on the bar's terms** (a go needs a win). What the data says, for the owner's decision:

- No skill at all: 0 of 20 fit runs correct. The facts are what makes the answer right, in any delivery. Facts as a local skill: 20 of 20 correct (39 of 39 pooled), at the same cost as no skill on single-call jobs.
- A tested program on a job that takes several calls (triage): cost 0.0034 against 0.0067 (-49%), API calls 3 against 6, seconds 6.3 against 15.0, total input 127,457 against 271,580 tokens (-53%). In the rerun the facts skill took 7 calls, so the program was ahead by more: cost 0.0034 against 0.0068 (-50%), API calls 3 against 7, seconds 7.9 against 17.4, total input 127,459 against 315,127 tokens (-60%).
- A tested program on a one-call job (archive, oldlogs, sev1): cost -12% against the facts skill (ratios 0.82 to 0.89), API calls -25% on two of three, total input -25% on oldlogs and sev1 and -1% on archive, output tokens -46% on archive (-51% in the rerun) and flat on the others (oldlogs +8%, sev1 +5% in the main run).
- Where no skill fits: four narrow descriptions were loaded in 1 of 18 runs; they cost 149 first-call tokens, total input +0.5% and cost +2.5% (median of tasks). One broad facts skill was loaded in 18 of 18 runs, first-call +44 tokens, total input +1.4% median but +25% to +34% on
  `logs` and `deploys`, where the load is one more API call.
- Only Haiku, one fake server and 4 fit jobs ran. Sonnet, other servers and real tool counts did not.

If the owner goes on this data, the product must keep:
1. **The description shape of the playbook arm:** one line that names the job and the fact that makes it hard (the second project, the `archive:` day, the prefix), narrow per job, never one broad "notes for server X" description. The broad description is what made the facts skill load on every unfit run.
2. **One skill for each job, the program in the skill:** the model loaded the skill and ran the program in 40 of 40 fit runs, and kept the marker comment in only 2, so a product signal for "a playbook ran" cannot be a comment (use the shape of the program or a run-log field).
3. **The program typed inline in the `SKILL.md`:** that is the only placement measured. A program as a supporting file, or a saved function called by name, was not tested (the bar lists it as a next step if output tokens eat the saving; here they did not: arm 3 output is below arm 2 on archive and triage and within 8% above it on oldlogs and sev1).
4. **Consent, hash check and rollback** (the product design of decision 050) were not part of this POC.

The data favours a narrow go limited to multi-call jobs, on triage, the one multi-call job of this POC, where the saving is half of cost, calls and time. For one-call jobs the saving over a facts skill is about 12% of a fraction of a cent. That choice, and whether to spend the effort on it, is the owner's.
