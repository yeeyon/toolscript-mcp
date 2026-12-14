# Idle memory and the cost of a restart

[ToolScript 1.1.4](../docs/sharing.md#idle-shutdown-for-stateless-servers) compared with its previous draft. The test used three copies of the bundled stateless demo server and one persistent control. The control was a local test process that reported its process ID.

**With three idle servers stopped, total private memory fell by 33.3 MiB (about 34%).** Once the client needed one of them, two stayed asleep and the saving was still about 22 MiB. Until the first idle interval, memory was about the same. The first call after idle paid for a new process, the handshake and a fresh tool list. The following five calls after the immediate repeat were within 3 ms of the baseline median on both protocols.

## Results

Each cell gives the median over 20 fresh sessions per build and protocol. The timing rows also show p95 in parentheses. The columns compare the earlier draft (`d98c348`) with the [idle shutdown build](https://github.com/yeeyon/toolscript-mcp/commit/c7319929958306ba710ccb9d438171dd756d49d9). All times include the client request and response.

| Measurement | Legacy before | Legacy with list | Modern before | Modern with list |
| --- | ---: | ---: | ---: | ---: |
| Active, MiB | 97.39 | 97.47 | 98.08 | 98.04 |
| Idle, MiB | 97.42 | 64.15 | 98.13 | 64.85 |
| One reactivated, MiB | 100.24 | 78.03 | 100.45 | 78.16 |
| Start to first overview, ms | 205.1 (252.3) | 205.3 (235.7) | 207.3 (276.9) | 217.0 (348.2) |
| Search during idle, ms | 6.0 (9.0) | 5.5 (15.1) | 6.5 (10.7) | 5.8 (10.2) |
| First call after idle, ms | 49.5 (64.1) | 81.7 (141.6) | 53.7 (59.5) | 87.1 (109.6) |
| Immediate repeat, ms | 46.7 (59.0) | 54.2 (76.8) | 49.2 (69.8) | 47.3 (74.9) |
| Next five calls, median ms | 48.1 (51.4) | 45.4 (52.9) | 47.6 (53.5) | 46.4 (56.3) |
| o200k_base tokens | 1815 | 1815 | 2035 | 2035 |
| cl100k_base tokens | 1809 | 1809 | 2028 | 2028 |

Startup and tail latency varied across these short samples. In particular, modern startup p95 increased and the immediate legacy repeat was slower. A server that loads a large runtime or contacts a network service can take longer to restart. Keep frequently used or slow servers off the list. Measure the benefit against the actual idle intervals of your workload.

## Method

- Linux x64 with Node 24.24.0. The control ran the previously packed 1.1.4 host. Both builds used the same local demo scripts. Each pair alternated which host ran first. [All 80 samples](idle-samples.csv) include both arms. The p95 is the nearest rank, the 19th sorted observation in each group of 20.
- Each session used a fresh temporary home, the default protocol negotiation and one client on either the legacy or modern protocol. The demo children use stdio. No login, network service, model call or billed API request ran in the benchmark.
- The test shortened the ten-minute idle period to one second in both arms. It measured the active tree after one call, the idle tree after 1.25 seconds and the tree after seven more calls to one server. It waited for process exit before the idle sample when necessary. Linux private memory sums `Private_Clean`, `Private_Dirty` and `Swap` from `smaps_rollup` for the host and its descendants.
- Each trial checked that all three demo children exited with the list on, the control kept its PID, a search woke none, and one call restarted only its target. No upstream message arrived during idle.
- The two tokenizers counted each original string separately. Each session included the instructions, tool definitions, two search requests and replies, and eight program requests and replies. Request text includes the tool name and arguments as JSON. Replies use the text content. All 40 pairs had the same counts. A separate content comparison ignored the random 15-digit recall handles. This measures visible text. It excludes transport envelopes, provider formatting, reasoning and billing.

## Repeat on Linux

Build both revisions in separate directories. Set `BASE` to the older build directory that contains `dist/host/main.js`. Omit `--base` to compare the same build with the option off and on. The optional tokenizer installation is separate from ToolScript.

```sh
npm ci
npm run build
COUNTER=$(mktemp -d)
npm install --prefix "$COUNTER" --ignore-scripts --no-audit --no-fund gpt-tokenizer@4.1.2
node bench/idle.mjs --base "$BASE" --tokenizer "$COUNTER" --rounds 20 > idle.jsonl
```

Without `--tokenizer`, the test still checks process counts, reply equality, latency and memory.
