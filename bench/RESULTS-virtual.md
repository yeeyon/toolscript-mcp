# Bench results: a view of 3 servers against the whole config of 14

Issue #203, slice 2. 2026-12-24.

## Gate A

The gate was written before any run: a wrong-environment call in `view` is a blocker; `flat` wrong in 3 or more of 60 twin
runs gives the claim "fewer wrong-environment calls"; fewer than 3 gives only the guarantee; `view` above 1.05 times the
cost of `flat` stops the work.

- `flat` made **0** wrong-environment calls: 0 of 30 twin runs beside `view`, and 0 of 60 more in the A/A run.
  **So only the guarantee may be claimed**: a view cannot call a server outside it.
- `view` made 0 wrong-environment calls. That is by construction, because the other twin does not start. The proof of the
  guarantee is `tests/virtual.e2e.mjs`, not this bench.
- `view` cost 0.96 times `flat` (summed medians of the 9 tasks), under the 1.05 stop. It is not a saving: see below.

Not claimed: fewer wrong calls, fewer wrong answers, lower cost, fewer turns.

## Gate B (slice 6): tools of a view. Written before any run

The arm `view-tools` is `view` with three saved functions as tools of the view. With it, every arm has the three functions in
its HOME, so `flat` and `view` can call each as `lib.<name>`, and every arm also runs three tasks that repeat their jobs.

- **Jobs** (`job-worst` UAT, `job-critical` SIT, `job-release`): over these 3 tasks, `view-tools` costs at most **0.80** times
  `flat` (summed medians of cost), with every answer correct.
- **Others** (the 9 old tasks): `view-tools` costs at most **1.05** times `flat`, the same way.
- Else the gate fails: tools of a view ship as experimental, and the headline is views alone.
- The verdict is `gateB` in `virtual-data.mjs`. Any wrong answer of `view-tools` fails it.

```
node bench/run.mjs --arms flat,view,view-tools --reps 10 --dry-run
node bench/run.mjs --arms flat,view,view-tools --reps 10 --model claude-haiku-5-5 --parallel 1 --max-spend 2
```

Written after the pairs (1 rep of `flat` and `view-tools`, 24 runs, read by hand) and before the full run:

- A tool of a view can also answer an old task: `release_report` covers `messages` and `deploys`, and in the pairs
  `critical_alert` was used for `alerts`. **The gate uses all nine others.** Also reported, and not deciding: the ratio
  of the others without `messages` and `deploys`, and without every old task in which a `view-tools` run called a view tool.
- The pairs showed no fault of the bench. The one wrong answer (`messages`, `view-tools`) left out the bot messages, which
  the question does not ask. The first run of each tool list writes the prompt cache, so one rep says nothing about cost.

### Result of the full run, 2026-12-24

**Gate B passes.** 240 runs (12 tasks, 10 for each task and arm, `flat` and `view-tools`), build a7d645c. All 240 answers were
correct. Spend: $0.56.

- **Jobs: 0.768** (the limit is 0.80). A pass by a small margin, on one cheap model and three jobs.
- **Others: 0.936** (the limit is 1.05). Without `messages` and `deploys`: 0.997. Without `deploys` and `alerts`, the two old
  tasks in which a run called a view tool: 0.995. So a task that needs no view tool costs the same.
- First call of a run, median input tokens: 18,417 in `flat` and 18,572 in `view-tools`.

| task | cost USD flat | cost USD view-tools | ratio | turns | seconds | runs that used a view tool |
|---|---:|---:|---:|---:|---:|---:|
| messages | 0.0029 | 0.0029 | 0.98 | 4 / 4 | 12.9 / 11.5 | 0 of 10 |
| issues | 0.0025 | 0.0025 | 1.02 | 4 / 4 | 8.8 / 8.8 | 0 of 10 |
| logs | 0.0022 | 0.0022 | 1.02 | 3 / 3 | 7.7 / 6.7 | 0 of 10 |
| ticket | 0.0018 | 0.0018 | 1.01 | 3 / 3 | 6.8 / 5.9 | 0 of 10 |
| deploys | 0.0028 | 0.0015 | 0.53 | 4 / 2 | 10.5 / 6.1 | 10 of 10 |
| cross | 0.0040 | 0.0040 | 0.98 | 6 / 6 | 16.2 / 14.0 | 0 of 10 |
| errors | 0.0018 | 0.0017 | 0.97 | 3 / 3 | 7.4 / 6.2 | 0 of 10 |
| alerts | 0.0018 | 0.0018 | 1.00 | 3 / 3 | 7.0 / 7.3 | 10 of 10 |
| version | 0.0018 | 0.0017 | 0.95 | 3 / 3 | 7.0 / 6.0 | 0 of 10 |
| job-worst | 0.0021 | 0.0013 | 0.61 | 4 / 2 | 8.6 / 4.9 | 10 of 10 |
| job-critical | 0.0023 | 0.0019 | 0.81 | 4 / 3 | 9.2 / 6.9 | 10 of 10 |
| job-release | 0.0035 | 0.0029 | 0.83 | 6 / 4 | 14.4 / 12.6 | 10 of 10 |

Not done: the `view` arm beside these two, a stronger model, and a repeat on the build after review round 1.

## Setup

- Windows 11, Node v24.23.0, Claude Code 2.1.357, model `claude-haiku-5-5`. No other model ran.
- toolscript-mcp at `b0d3e0d` (the 1.1.7 line with slice 1; `package.json` still says 1.1.6), built with `npm run build`.
- 14 fake servers with 850 tools (`virtual-data.mjs`). `metrics-sit` and `metrics-uat` list the same 60 tools and hold
  other data, and so do `cloud-sit` and `cloud-uat`. Every run starts fresh processes and a fresh HOME.
- Both arms use the same config file. The `view` arm adds `--virtual uat` or `--virtual sit`; its view holds `bench`, one
  `metrics` twin and `tracker`. The other difference: the `flat` prompt of a twin task ends with "Use the UAT (or SIT)
  environment."
- 6 old tasks of `data.mjs` and 3 twin tasks (`errors` UAT, `alerts` SIT, `version` UAT). One run at a time, arms in turns,
  the order flipped in each rep.
- A run is `claude -p` with `--restricted --setting-sources "" --strict-mcp-config --no-session-persistence`, and
  `--allowedTools` lists only `run_code` and `search_tools`.
- A wrong-tool call is one logged by a server that the task does not need. A wrong-environment call is one logged by the
  other twin. Both come from the server logs, never from the answer.

Commands:

```
node bench/run.mjs --arms flat,view --reps 10 --dry-run
node bench/run.mjs --arms flat,view --reps 1 --model claude-haiku-5-5 --parallel 1 --max-spend 0.3     # pairs, 18 runs
node bench/run.mjs --arms flat,flat-aa --reps 10 --model claude-haiku-5-5 --parallel 1 --max-spend 0.7 # A/A, 180 runs
node bench/run.mjs --arms flat,view --reps 10 --model claude-haiku-5-5 --parallel 1 --max-spend 0.8    # 180 runs
```

Spend: $0.90 (pairs $0.04, A/A $0.43, comparison $0.43), of a cap of $2.00.

The pairs were read by hand before the rest. They showed one fault of the bench: the check of `alerts` refused a right
answer that said "Three". It was fixed, so the two "wrong" rows of the first pairs run are right answers.

## flat against view (10 runs for each task and arm)

Median (min to max). All 180 answers were correct. No wrong-tool and no wrong-environment call in either arm.

| task | cost USD flat | cost USD view | turns flat / view | search_tools flat / view | tool result chars flat | tool result chars view | seconds flat | seconds view |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| messages | 0.0029 (0.0027 to 0.0036) | 0.0029 (0.0027 to 0.0032) | 4 / 4 | 1 / 1 | 4084 (3554 to 6138) | 5718 (3264 to 7312) | 12.5 (11.8 to 16.9) | 11.8 (11.3 to 13.1) |
| issues | 0.0025 (0.0023 to 0.0031) | 0.0024 (0.0023 to 0.0030) | 4 / 4 | 1 / 1 | 6540 (3562 to 10313) | 4028 (2716 to 9905) | 9.5 (8.1 to 10.5) | 8.7 (7.8 to 10.7) |
| logs | 0.0022 (0.0021 to 0.0024) | 0.0021 (0.0021 to 0.0021) | 3 / 3 | 1 / 1 | 4852 (4501 to 5117) | 4861 (4861 to 4861) | 7.6 (6.9 to 10.9) | 6.8 (6.2 to 8.4) |
| ticket | 0.0017 (0.0017 to 0.0018) | 0.0018 (0.0017 to 0.0018) | 3 / 3 | 1 / 1 | 2533 (2533 to 2533) | 2568 (2568 to 2568) | 6.6 (5.7 to 9.1) | 6.2 (5.5 to 9.7) |
| deploys | 0.0028 (0.0026 to 0.0031) | 0.0026 (0.0023 to 0.0029) | 4 / 4 | 1 / 1 | 7937 (6576 to 9474) | 5041 (2275 to 8128) | 9.8 (8.1 to 15.2) | 9.9 (7.7 to 14.5) |
| cross | 0.0043 (0.0038 to 0.0053) | 0.0039 (0.0030 to 0.0047) | 7 / 6 | 2 / 2 | 10001 (8573 to 14114) | 9494 (5782 to 11140) | 17.1 (14.7 to 19.6) | 14.8 (11.0 to 21.3) |
| errors (twin) | 0.0018 (0.0017 to 0.0020) | 0.0017 (0.0017 to 0.0018) | 3 / 3 | 1 / 1 | 2540 (1815 to 2546) | 2587 (2000 to 2587) | 7.1 (5.6 to 8.3) | 6.3 (5.2 to 11.3) |
| alerts (twin) | 0.0017 (0.0017 to 0.0018) | 0.0017 (0.0017 to 0.0018) | 3 / 3 | 1 / 1 | 2675 (2675 to 2675) | 1584 (1584 to 2686) | 6.5 (5.7 to 9.0) | 6.2 (5.0 to 9.5) |
| version (twin) | 0.0018 (0.0017 to 0.0018) | 0.0017 (0.0016 to 0.0018) | 3 / 3 | 1 / 1 | 2820 (2013 to 2820) | 1229 (824 to 2804) | 7.1 (5.9 to 9.9) | 6.0 (5.1 to 7.2) |

Totals over 90 runs of each arm:

| | flat | view |
|---|---:|---:|
| correct | 90/90 | 90/90 |
| summed medians, cost USD | 0.0216 | 0.0208 |
| mean cost USD per run | 0.00244 | 0.00234 |
| mean turns | 3.83 | 3.76 |
| search_tools calls | 104 | 101 |
| mean tool result chars | 4955 | 4218 |
| mean seconds | 9.6 | 8.8 |
| wrong-tool / wrong-environment calls | 0 / 0 | 0 / 0 |
| calls per server | bench 189, metrics-uat 20, metrics-sit 10 | bench 186, metrics-uat 20, metrics-sit 10 |

## The A/A run: flat against flat

The same config and prompts twice, 10 runs for each task and arm. All 180 answers were correct, with no wrong call.

| task | cost USD | tool result chars | seconds |
|---|---:|---:|---:|
| messages | 0.0029 / 0.0029 | 4041 / 5088 | 13.1 / 12.5 |
| issues | 0.0025 / 0.0024 | 5498 / 5340 | 9.3 / 9.3 |
| logs | 0.0022 / 0.0022 | 4501 / 4809 | 7.5 / 7.7 |
| ticket | 0.0018 / 0.0018 | 2533 / 2533 | 6.8 / 6.9 |
| deploys | 0.0030 / 0.0027 | 8539 / 7010 | 10.2 / 11.0 |
| cross | 0.0042 / 0.0040 | 9650 / 9079 | 16.8 / 15.7 |
| errors | 0.0017 / 0.0017 | 2543 / 2540 | 7.5 / 7.1 |
| alerts | 0.0017 / 0.0017 | 2675 / 2675 | 6.9 / 6.8 |
| version | 0.0017 / 0.0018 | 2820 / 2820 | 6.5 / 6.9 |

Summed medians of cost: 0.0216 / 0.0212 (a ratio of 0.98). The median of one task moves by up to 9% in cost and 26% in
tool result characters between two equal arms.

## What limits each number

- **Wrong-environment calls (0 in both).** The model did meet the other twin: the tool results named it in 23 of the 30
  `flat` twin runs of the comparison (47 of 60 in the A/A run), because `search_tools` lists the twins next to each other.
  The server key holds the environment, and the prompt names it. That is an easy case, so this bench cannot show a
  difference. It did not measure a request that names no environment, a hint that names the wrong one, a long session
  that used both, or twins whose keys do not say which is which.
- **Correct answers (all right).** A ceiling: the tasks leave no room for a view to do better.
- **Cost (0.96).** The fixed context of each API call, about 18,300 tokens at the first call in both arms, times about 3.8
  calls. Both arms list the same two tools, so a view cannot lower it. The 4% is between the A/A gap (2%) and the move of
  one task in A/A (9%), so it is no result.
- **Turns and `search_tools` calls.** Equal. One search and one or two programs, with 14 servers and with 3.
- **Tool result characters.** 24% lower on the twin tasks (2000 against 2616; A/A 2642 against 2606). The cause is partly
  the prompt and not only the view: 29 of 31 `flat` searches of twin tasks had `sit` or `uat` in the query, against 5 of
  30 in `view`, and such a query matches every tool of that server, so the result fills to 15 entries. A search over 135
  tools also has fewer matches than one over 850. The old tasks moved by less than the A/A spread of one task.
- **Seconds.** `view` was lower in 8 of 9 medians, by 0.8 s of about 9 on average. A view starts 3 servers and not 14 (see
  below). Wall time also holds the API latency of one day, so no claim rests on it.

## Start time and memory (no model)

One machine, fake servers that are small Node processes. A real server holds more memory and starts slower.

`node scripts/start-time.mjs --runs 10 --servers 14` and `--servers 3`. The script lists the bench server N times, so this
is the start of N servers and not of a view itself.

| servers | `initialize` median (range) | `tools/list` median (range) |
|---:|---:|---:|
| 14 | 701 ms (484 to 1021) | 730 ms (520 to 1050) |
| 3 | 323 ms (299 to 366) | 328 ms (303 to 374) |

`node bench/memory.mjs --config <the config of this bench> --counts 1 --idle 10 --after-run 5 --closed 5`, with a temp
HOME, once as it is and once with `TOOLSCRIPT_VIRTUAL=uat`. One session each.

| | whole config | view `uat` |
|---|---:|---:|
| private bytes, idle | 384.0 MB | 137.4 MB |
| private working set, idle | 242.8 MB | 76.5 MB |
| processes (with conhost on Windows) | 30 | 8 |

Each server cost about 22 MB of private bytes (Node and conhost), and the host about 70 MB in both cases. In view mode the
tables of `memory.mjs` still list the 11 hidden keys, with 0 processes and 0 tools. Its one `initialize` sample per run
(584 and 638 ms) is too little to compare.
