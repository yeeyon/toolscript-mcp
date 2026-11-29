# Skills bench (issue #229)

One rep of the interactive bench on 2026-11-29: 4 arms on the 6 bench tasks and the 3 hint tasks, 36 runs, $2.91 at list
prices. Claude Code 2.1.332 on Windows 11, model Sonnet 5.5, a Claude Pro claude.ai login (MCP skills are on for it). Code
Mode is off in every arm but `codemode`.

```
node bench/interactive.mjs --head <skills-serve build> --arms direct,codemode,toolscript-noskills,toolscript-skills \
  --tasks messages,issues,logs,ticket,deploys,cross,archive,oldlogs,sev1 --reps 1 --claude <claude.exe>
```

- `toolscript-skills` and `toolscript-noskills`: the build of `origin/skills-serve` at `b0b3560` (main.js SHA-256
  `0a2b06115306335e4d9db544868a295b10b198820603964ee5b2f7cf0f87b5ed`), `TOOLSCRIPT_PROTOCOL=auto`, and `TOOLSCRIPT_SKILLS=0` in
  `toolscript-noskills`. Both homes hold the same hint file, `BENCH_HINT` of `data.mjs`. Claude Code has
  `MCP_PROTOCOL_NEGOTIATION=auto` and the `default` permission mode, and the driver picks "Allow once" on the skill prompt.
- The hint tasks `archive`, `oldlogs` and `sev1` need one fact each that only the hint gives: the archive project `OPSX`, the
  `from` form `archive:YYYY-MM-DD`, and the `[SEV1] ` title prefix.

## Result

| | direct | codemode | toolscript-noskills | toolscript-skills |
|---|---:|---:|---:|---:|
| correct, 6 bench tasks | 6/6 | 6/6 | 6/6 | 6/6 |
| correct, 3 hint tasks | 0/3 | 0/3 | 0/3 | **3/3** |
| skill loads | 0 | 0 | 0 | 1 in each of the 9 runs |
| first-call input tokens (median) | 33,938 | 20,545 | 35,053 | 35,198 |
| cost of the 6 bench tasks, sum of the runs | (2 cold) | (2 cold) | $0.3909 | $0.4097 |

- With Skills on, the model loaded the skill in every run, also where the hint is of no use. Each load is one more API call
  (the medians are 4 and 5) and about 150 more first-call tokens (the skill list). On the 6 bench tasks, the sum of the runs is
  4.8 % more than with Skills off. The median of the per-task ratios is +11.7 %. One rep cannot judge a difference this small.
- With Skills off, every arm gave the answer of the data that it saw (46 issues, 1,940 errors, a title with no prefix).
  Each said what it could not check. With Skills on, each hint task was correct in 3 to 5 API calls.
- The arms read no MCP resource: `toolscript-skills` loaded the skill with the Skill tool each time.

## What Claude Code 2.1.332 needs for an MCP skill

- A login that shows MCP skills, and `MCP_PROTOCOL_NEGOTIATION=auto` for a local stdio server. The client then sends
  `skills/list`, and fetches the body with `resources/read`, never `skills/get`.
- An approval for each skill version. Only a `Skill(<name>@sha256:…)` rule in the user or policy settings allows one with no
  prompt, or `Skill(mcp__<server>__*)` there for a server of user, local or managed scope. `--allowedTools` and project settings
  never allow one, and `dontAsk` refuses it. So a person sees "Use skill …?" in each new session, unless they save the version.

### Warm runs per arm: mean / median / min-max

| metric | direct | codemode | toolscript-noskills | toolscript-skills |
|---|---:|---:|---:|---:|
| correct | 5/8 | 5/8 | 6/9 | 9/9 |
| cost USD | 0.1063 / 0.0957 / 0.0439-0.2313 | 0.0713 / 0.0631 / 0.0411-0.1123 | 0.0626 / 0.0581 / 0.0448-0.1027 | 0.0652 / 0.0684 / 0.0497-0.0914 |
|   of which cache reads | 0.0145 / 0.0094 / 0.0094-0.0362 | 0.0106 / 0.0107 / 0.0056-0.0192 | 0.0130 / 0.0133 / 0.0098-0.0177 | 0.0152 / 0.0171 / 0.0098-0.0213 |
|   of which cache writes and fresh input | 0.0830 / 0.0584 / 0.0320-0.1984 | 0.0525 / 0.0468 / 0.0313-0.0879 | 0.0416 / 0.0383 / 0.0323-0.0665 | 0.0425 / 0.0419 / 0.0348-0.0535 |
|   of which output | 0.0088 / 0.0059 / 0.0024-0.0268 | 0.0082 / 0.0083 / 0.0027-0.0165 | 0.0079 / 0.0072 / 0.0027-0.0185 | 0.0075 / 0.0065 / 0.0040-0.0165 |
| API calls | 4 / 3 / 3-10 | 5 / 5 / 3-7 | 4 / 4 / 3-5 | 4 / 5 / 3-6 |
| first-call input tokens | 33,941 / 33,938 / 33,928-33,956 | 20,545 / 20,545 / 20,534-20,557 | 35,050 / 35,053 / 35,033-35,065 | 35,201 / 35,198 / 35,184-35,217 |
| cache read tokens | 144,959 / 94,356 / 94,325-362,128 | 106,173 / 107,310 / 56,137-191,606 | 130,450 / 133,133 / 97,590-177,145 | 151,962 / 171,317 / 98,473-213,465 |
| cache write tokens | 20,743 / 14,592 / 8,006-49,587 | 13,115 / 11,698 / 7,810-21,971 | 10,399 / 9,566 / 8,083-16,617 | 10,624 / 10,465 / 8,691-13,369 |
| output tokens | 882 / 594 / 241-2,680 | 816 / 833 / 272-1,653 | 792 / 724 / 271-1,846 | 749 / 649 / 402-1,652 |
| tool calls (model) | 3 / 2 / 2-10 | 4 / 4 / 2-6 | 3 / 3 / 2-4 | 4 / 4 / 3-5 |
| calls inside a program | 0 / 0 / 0-0 | 3 / 3 / 2-6 | 0 / 0 / 0-0 | 0 / 0 / 0-0 |
| Skill loads | 0 / 0 / 0-0 | 0 / 0 / 0-0 | 0 / 0 / 0-0 | 1 / 1 / 1-1 |
| MCP resource reads | 0 / 0 / 0-0 | 0 / 0 / 0-0 | 0 / 0 / 0-0 | 0 / 0 / 0-0 |
| failed tool calls | 0 / 0 / 0-0 | 0 / 0 / 0-0 | 0 / 0 / 0-0 | 0 / 0 / 0-0 |
| MCP calls (server log) | 1 / 1 / 1-4 | 2 / 1 / 1-5 | 2 / 1 / 1-4 | 2 / 1 / 1-5 |
| repeated MCP calls | 0 / 0 / 0-0 | 0 / 0 / 0-0 | 0 / 0 / 0-0 | 0 / 0 / 0-0 |
| server result chars | 32,989 / 25,767 / 123-89,722 | 34,102 / 30,221 / 123-89,722 | 33,814 / 40,415 / 123-89,722 | 39,420 / 40,415 / 123-106,543 |
| tool result chars in context | 26,514 / 10,429 / 188-89,852 | 15,903 / 13,783 / 3,624-33,513 | 3,697 / 2,426 / 450-14,171 | 3,368 / 2,940 / 508-7,196 |
| seconds | 8.9 / 6.1 / 4.1-25.3 | 9.0 / 8.9 / 4.7-15.6 | 8.2 / 7.5 / 4.7-15.6 | 9.0 / 8.0 / 5.5-16.8 |

### Warm runs per task: median cost USD (min-max), correct

| task | direct | codemode | toolscript-noskills | toolscript-skills |
|---|---:|---:|---:|---:|
| messages | - | - | 0.0729 (0.0729-0.0729) 1/1 | 0.0699 (0.0699-0.0699) 1/1 |
| issues | 0.1406 (0.1406-0.1406) 1/1 | 0.0677 (0.0677-0.0677) 1/1 | 0.0581 (0.0581-0.0581) 1/1 | 0.0684 (0.0684-0.0684) 1/1 |
| logs | 0.0498 (0.0498-0.0498) 1/1 | 0.0411 (0.0411-0.0411) 1/1 | 0.0529 (0.0529-0.0529) 1/1 | 0.0595 (0.0595-0.0595) 1/1 |
| ticket | 0.0439 (0.0439-0.0439) 1/1 | 0.0514 (0.0514-0.0514) 1/1 | 0.0448 (0.0448-0.0448) 1/1 | 0.0497 (0.0497-0.0497) 1/1 |
| deploys | 0.1434 (0.1434-0.1434) 1/1 | 0.1103 (0.1103-0.1103) 1/1 | 0.0595 (0.0595-0.0595) 1/1 | 0.0708 (0.0708-0.0708) 1/1 |
| cross | 0.2313 (0.2313-0.2313) 1/1 | 0.1123 (0.1123-0.1123) 1/1 | 0.1027 (0.1027-0.1027) 1/1 | 0.0914 (0.0914-0.0914) 1/1 |
| archive | 0.1465 (0.1465-0.1465) 0/1 | 0.0723 (0.0723-0.0723) 0/1 | 0.0728 (0.0728-0.0728) 0/1 | 0.0684 (0.0684-0.0684) 1/1 |
| oldlogs | 0.0508 (0.0508-0.0508) 0/1 | 0.0586 (0.0586-0.0586) 0/1 | 0.0490 (0.0490-0.0490) 0/1 | 0.0584 (0.0584-0.0584) 1/1 |
| sev1 | 0.0442 (0.0442-0.0442) 0/1 | 0.0564 (0.0564-0.0564) 0/1 | 0.0505 (0.0505-0.0505) 0/1 | 0.0504 (0.0504-0.0504) 1/1 |

### Warm runs per task: median API calls / tool result chars in context / output tokens

| task | direct | codemode | toolscript-noskills | toolscript-skills |
|---|---:|---:|---:|---:|
| messages | - / - / - | - / - / - | 4 / 2,426 / 1,217 | 5 / 2,761 / 1,091 |
| issues | 3 / 49,370 / 692 | 5 / 14,374 / 715 | 4 / 2,121 / 754 | 5 / 4,172 / 697 |
| logs | 3 / 2,289 / 419 | 3 / 3,624 / 422 | 3 / 2,882 / 486 | 4 / 2,940 / 498 |
| ticket | 3 / 188 / 241 | 3 / 12,293 / 272 | 3 / 450 / 271 | 3 / 508 / 438 |
| deploys | 10 / 18,568 / 2,680 | 5 / 33,513 / 950 | 4 / 2,694 / 724 | 5 / 5,032 / 739 |
| cross | 5 / 89,852 / 977 | 7 / 30,027 / 1,653 | 5 / 14,171 / 1,846 | 6 / 7,196 / 1,652 |
| archive | 3 / 49,370 / 1,286 | 5 / 14,557 / 1,074 | 5 / 5,651 / 1,053 | 5 / 4,261 / 649 |
| oldlogs | 3 / 2,289 / 495 | 5 / 5,643 / 1,089 | 3 / 1,667 / 441 | 4 / 2,927 / 402 |
| sev1 | 3 / 188 / 269 | 4 / 13,191 / 351 | 4 / 1,210 / 333 | 3 / 515 / 574 |
