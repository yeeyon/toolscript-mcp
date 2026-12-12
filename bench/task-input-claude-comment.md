## Real interactive Claude Code, v1.1.2 against #331 (a measurement, not a verdict)
Builds: A = v1.1.2 1381adb (main.js 39b5a571623abcc3e1541c4a5da3ad506e5426b743b5730dd40007b39c7d57ee); B = #331 ced6806 (main.js a473166117bd348fc6f47b48403316059937c1c9b30d91ecf27547d0db8823d3); C = #342 (probe) a08ce52 (main.js 9baa2010eb15cc6aeca396e36c6b6f51dc106f7834775639bb664c0a30c01489). Claude Code 2.1.345, model haiku, claude-haiku-5-5, this machine and login kind, a 5 s human answer, 80 scored runs attempted (ordinary/A 20, ordinary/B 20, form/A 20, form/B 20; target 20 per cell).
Reruns: none.
Step 0 (not scored): A-ordinary-r1 ok; B-ordinary-r1 ok; A-form-r1 ok two-call; B-form-r1 ok pause (task)
- Success counts: ordinary/A 20/20; ordinary/B 20/20; form/A 20/20; form/B 20/20
- Claude Code token usage, prompt total from the transcript (form): A p50 259820, p95 260231 (n 20); B p50 172549, p95 172780 (n 20)
- Claude Code token usage, prompt total from cost-state (form): A p50 305311, p95 307233 (n 20); B p50 217832, p95 218287 (n 20)
- Wall-clock ms (form): A p50 20001, p95 24687 (n 20); B p50 14822, p95 16149 (n 20)
- Wall-clock ms (ordinary): A p50 4671, p95 7400 (n 20); B p50 4444, p95 6581 (n 20)
- Human answer time apart, humanMs (form): A p50 6543, p95 6797 (n 20); B p50 7741, p95 7761 (n 20)

### ordinary, arm A: 20 successful / 20 attempted
path labels: {}; cold runs kept out of the figures: 0
| figure (ms or tokens) | n | min | p25 | p50 | p75 | p95 | max |
|---|---:|---:|---:|---:|---:|---:|---:|
| wallMs | 20 | 2893 | 3984 | 4671 | 5125 | 7400 | 20618 |
| machineMs | 20 | 2893 | 3984 | 4671 | 5125 | 7400 | 20618 |
| humanMs | 20 | 0 | 0 | 0 | 0 | 0 | 0 |
| run_code latency | 20 | 115 | 127 | 139 | 149 | 344 | 705 |
| input (transcript) | 20 | 4 | 4 | 4 | 6 | 6 | 6 |
| output (transcript) | 20 | 171 | 211 | 235 | 255 | 315 | 365 |
| cache-read (transcript) | 20 | 72430 | 72433 | 72439 | 115094 | 115177 | 115234 |
| cache-creation (transcript) | 20 | 12673 | 12676 | 12682 | 12875 | 12958 | 13015 |
| prompt total (transcript) | 20 | 85107 | 85113 | 85125 | 127975 | 128141 | 128255 |
| API calls (transcript) | 20 | 2 | 2 | 2 | 3 | 3 | 3 |
| output (cost-state) | 20 | 223 | 248 | 267 | 330 | 411 | 780 |
| cache-read (cost-state) | 20 | 72430 | 72433 | 72439 | 115094 | 115177 | 115234 |
| cache-creation (cost-state) | 20 | 12673 | 12676 | 12682 | 12875 | 12958 | 13015 |
| prompt total (cost-state) | 20 | 86356 | 86362 | 86374 | 129224 | 129390 | 129504 |
| Claude Code costUSD | 20 | 0.0035 | 0.0035 | 0.0035 | 0.0040 | 0.0041 | 0.0043 |

### ordinary, arm B: 20 successful / 20 attempted
path labels: {}; cold runs kept out of the figures: 0
| figure (ms or tokens) | n | min | p25 | p50 | p75 | p95 | max |
|---|---:|---:|---:|---:|---:|---:|---:|
| wallMs | 20 | 3104 | 3864 | 4444 | 5292 | 6581 | 7211 |
| machineMs | 20 | 3104 | 3864 | 4444 | 5292 | 6581 | 7211 |
| humanMs | 20 | 0 | 0 | 0 | 0 | 0 | 0 |
| run_code latency | 20 | 110 | 123 | 130 | 145 | 339 | 339 |
| input (transcript) | 20 | 4 | 4 | 6 | 6 | 6 | 6 |
| output (transcript) | 20 | 170 | 204 | 225 | 238 | 287 | 288 |
| cache-read (transcript) | 20 | 72424 | 72433 | 115088 | 115094 | 115151 | 115172 |
| cache-creation (transcript) | 20 | 12667 | 12676 | 12872 | 12875 | 12926 | 12962 |
| prompt total (transcript) | 20 | 85095 | 85113 | 127966 | 127975 | 128083 | 128140 |
| API calls (transcript) | 20 | 2 | 2 | 3 | 3 | 3 | 3 |
| output (cost-state) | 20 | 189 | 225 | 250 | 303 | 359 | 426 |
| cache-read (cost-state) | 20 | 72424 | 72433 | 115088 | 115094 | 115151 | 115172 |
| cache-creation (cost-state) | 20 | 12667 | 12676 | 12872 | 12875 | 12926 | 12962 |
| prompt total (cost-state) | 20 | 86344 | 86362 | 129215 | 129224 | 129332 | 129389 |
| Claude Code costUSD | 20 | 0.0035 | 0.0035 | 0.0039 | 0.0040 | 0.0040 | 0.0040 |

first-call cache creation (ordinary), p50 A 12491 vs B 12491: differs 0.0 %

### form, arm A: 20 successful / 20 attempted
path labels: {"two-call":20}; cold runs kept out of the figures: 0
| figure (ms or tokens) | n | min | p25 | p50 | p75 | p95 | max |
|---|---:|---:|---:|---:|---:|---:|---:|
| wallMs | 20 | 15785 | 17135 | 20001 | 21593 | 24687 | 27079 |
| machineMs | 20 | 9355 | 10606 | 13533 | 15167 | 18191 | 20398 |
| humanMs | 20 | 6346 | 6432 | 6543 | 6674 | 6797 | 6876 |
| run_code latency | 60 | 100 | 114 | 132 | 162 | 313 | 389 |
| input (transcript) | 20 | 12 | 12 | 12 | 12 | 12 | 12 |
| output (transcript) | 20 | 806 | 834 | 896 | 942 | 1006 | 1288 |
| cache-read (transcript) | 20 | 245717 | 245857 | 246002 | 246213 | 246366 | 247147 |
| cache-creation (transcript) | 20 | 13656 | 13735 | 13786 | 13806 | 13853 | 14172 |
| prompt total (transcript) | 20 | 259385 | 259607 | 259820 | 260013 | 260231 | 261331 |
| API calls (transcript) | 20 | 6 | 6 | 6 | 6 | 6 | 6 |
| output (cost-state) | 20 | 1153 | 1179 | 1231 | 1295 | 1314 | 1605 |
| cache-read (cost-state) | 20 | 289119 | 289316 | 289546 | 289739 | 291033 | 333791 |
| cache-creation (cost-state) | 20 | 13862 | 13895 | 13967 | 14008 | 14077 | 14357 |
| prompt total (cost-state) | 20 | 304826 | 305060 | 305311 | 305590 | 307233 | 350217 |
| Claude Code costUSD | 20 | 0.0064 | 0.0065 | 0.0065 | 0.0065 | 0.0068 | 0.0070 |

### form, arm B: 20 successful / 20 attempted
path labels: {"pause":20}; cold runs kept out of the figures: 0
| figure (ms or tokens) | n | min | p25 | p50 | p75 | p95 | max |
|---|---:|---:|---:|---:|---:|---:|---:|
| wallMs | 20 | 13388 | 14242 | 14822 | 15648 | 16149 | 16480 |
| machineMs | 20 | 5653 | 6513 | 7069 | 7901 | 8404 | 8749 |
| humanMs | 20 | 7729 | 7735 | 7741 | 7745 | 7761 | 7769 |
| run_code latency | 20 | 98 | 108 | 120 | 150 | 302 | 308 |
| input (transcript) | 20 | 10 | 10 | 10 | 10 | 10 | 10 |
| output (transcript) | 20 | 841 | 904 | 978 | 1057 | 1124 | 1162 |
| cache-read (transcript) | 20 | 158709 | 158772 | 158804 | 158878 | 158955 | 159039 |
| cache-creation (transcript) | 20 | 13597 | 13698 | 13742 | 13760 | 13801 | 13842 |
| prompt total (transcript) | 20 | 172343 | 172480 | 172549 | 172658 | 172780 | 172850 |
| API calls (transcript) | 20 | 4 | 4 | 4 | 4 | 4 | 4 |
| output (cost-state) | 20 | 1156 | 1251 | 1307 | 1394 | 1466 | 1533 |
| cache-read (cost-state) | 20 | 201871 | 202002 | 202068 | 202177 | 202372 | 246133 |
| cache-creation (cost-state) | 20 | 13841 | 13876 | 13919 | 13979 | 14074 | 14320 |
| prompt total (cost-state) | 20 | 217553 | 217727 | 217832 | 217988 | 218287 | 262800 |
| Claude Code costUSD | 20 | 0.0056 | 0.0056 | 0.0056 | 0.0057 | 0.0058 | 0.0063 |

first-call cache creation (form), p50 A 12564 vs B 12567: differs 0.0 %

### arm C (#342 background exit), probe only, never in the tables above
- C-bgfail-r1 (Cx-n67ZWM): task true, tasks/get before the gate 119 (statuses working), claim before the gate false, poll interval 20/250 ms, exit delivered 1 time(s) as task-notification, is_error true, final says failed 23 true, passed null
- C-bgfail-r2 (Cx-31G7qG): task true, tasks/get before the gate 120 (statuses working), claim before the gate false, poll interval 20/250 ms, exit delivered 1 time(s) as task-notification, is_error true, final says failed 23 true, passed null
- C-bgpass-r3 (Cp-CVVQYI): task true, tasks/get before the gate 121 (statuses working), claim before the gate false, poll interval 20/250 ms, exit delivered 0 time(s) as n/a, is_error null, final says failed 23 null, passed true

### Disclosures
- Prompt v2 steers both arms to the fixture question after prepare. It removes the cheaper ask-first path of A (Af-XDpJnA of prompt v1 against Af-p5I5zi of v2), so the token delta holds only when the model reaches the question.
- humanMs includes the driver key mechanics (about 6.7 s on A and 7.7 s on B around the fixed 5 s wait); with two questions it is the sum of the spans, and each span holds a typed answer or form keys, not only a wait.
- The transcript token rows miss the side calls of Claude Code; the cost-state rows hold the session total. Both are given. usd is a list-price estimate of the transcript calls; costUsdClaude is Claude Code own figure.
- The first-call cache creation differs between arms by the 1 hour cache state; the 10 % rule of item 23 is applied in the cache lines.
- Arm C: Claude Code polls a #342 task about every 250 ms (about 120 tasks/get in 30 s); the exit reaches the model as a task notification. Run history: Cx-0DO32B (superseded: the driver left the /tasks panel open), Cx-ytyzkO (killed, no row), Cx-n67ZWM, Cx-31G7qG, Cp-CVVQYI (the rows).
- B form pollIntervalMs is 20 ms; Claude Code made no periodic tasks/get while the form was open, so the honoured interval was not observed.
