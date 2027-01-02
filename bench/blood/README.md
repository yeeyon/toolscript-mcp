# Blood search comparison

Which change reduces the cost of a ToolScript search? The first removes repeated work. The second moves the scoring loop into WebAssembly.

| Build | Search path |
| --- | --- |
| Current | Unmodified [ToolScript 1.1.7](https://github.com/yeeyon/toolscript-mcp/commit/f83e2e82c0ecdc16108621e4d05eb8db2883a961). The host ranks once for the reply and again for saved functions. |
| Optimized | The branch host ranks once and reuses the ordered names. |
| Blood | The same single pass with Blood 0.0.30 scoring compiled to WebAssembly. |

Blood scores words, joined name segments, stems, action matches, abbreviations and filler words.
TypeScript handles normalization, tokenization, exact identifiers, schema extraction, packing, final filtering, locale-aware tie breaks and rendering.
Each request pays for data preparation and the Wasm call. A trap, import, input over the frame limit or mismatch fails the experiment.
The normal build uses optimized TypeScript. It needs no compiler or Wasm file. No change to JavaScript execution, the MCP SDK, policy checks or sandbox permissions is part of this trial.

## Reproduce on Linux x86-64

Use a full checkout, Node 24, npm, Git, tar, Clang 18, wasm-ld and Blood 0.0.30.
The [experiment workflow](../../.github/workflows/blood-engine.yml) pins and verifies the compiler archive.
From the repository root, run the following commands.

```sh
npm ci
npm run build
out=$(mktemp -d)
(cd bench/blood && blood build search.root --cdylib --target wasm32-unknown-unknown -o "$out/search.wasm")
node bench/blood/run.mjs "$out/search.wasm" "$out/measurements.json"
```

The driver creates three temporary builds and removes them at exit. It uses local test data only.
Use a new output filename for each run. The workflow keeps the raw measurements and the compiled module for 14 days.

## How to read the numbers

- Before timing, compare full tool order and rendered pages at limits 1, 15 and 100 against the pinned build. Include Unicode, aliases, plural forms, action schemas, ties, missing tools and long queries.
- Use one local downstream stdio process. The 200-tool set comes from the held-out B fixture. The 640-tool set uses the synthetic distribution from the catalogue tests. Prefix tool names with their original server keys before combining them. Check the exact tool count and every timed response.
- Rotate all six orders twice. Each build and size gets 12 fresh hosts. Start time runs from process launch to the tools/list response. Ready time includes the first successful catalogue overview. Both use the median. These are process starts with warm filesystem caches.
- In six sessions per build and size, warm up with 114 queries. Then time five passes of the same queries, one request at a time. Report p50 and p95 over 3,420 stdio round trips. Each includes client framing and response parsing.
- Read CPU time from Linux user and system ticks of the host during each measured batch. Divide by calls, then take the median across sessions. Read resident memory at each batch end and report the median. Peak is the highest observed host high-water mark. These measures exclude the client and fixture processes.
- This experiment covers local search. It cannot predict model latency, network delays, token cost, or the cost of starting the JavaScript runner.

## First complete measurement

[Run on 1e66175](https://github.com/yeeyon/toolscript-mcp/actions/runs/53339625284/job/165188848372), Ubuntu 24.04 x86-64, Intel Xeon 6975P-C, Node 24.22.3.
The run completed all 20,520 timed calls. Both candidates matched 1,077 baseline pages and the Blood build passed 117 catalogue tests.
The later format check flagged one line break in the driver. The next commit applies the format fix and repeats the comparison.

| Tools | Build | CPU ms/call | RSS MiB | Peak MiB | Start ms | Ready ms | p50 ms | p95 ms |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 200 | Current | 2.49 | 130.4 | 135.5 | 150.5 | 163.5 | 2.27 | 2.95 |
| 200 | Optimized | 2.06 | 128.1 | 135.2 | 150.0 | 163.4 | 1.87 | 2.33 |
| 200 | Blood | 2.24 | 133.2 | 133.9 | 162.5 | 180.2 | 2.03 | 2.45 |
| 640 | Current | 5.68 | 168.5 | 170.7 | 151.5 | 169.9 | 5.93 | 6.63 |
| 640 | Optimized | 4.64 | 138.2 | 141.6 | 151.1 | 170.3 | 4.96 | 5.45 |
| 640 | Blood | 4.78 | 166.4 | 176.3 | 161.7 | 187.0 | 5.20 | 5.82 |

The single-pass TypeScript build had the lowest p95 and CPU cost at both sizes in this run.
With 640 tools it saved about 30 MiB of resident memory and 1.18 ms at p95 against the original.
Blood also improved on the original p95, but it shared the single-pass change.
Compare Blood with optimized TypeScript to isolate the additional effect of this Wasm implementation.
The results include marshalling and allocation. A profiler would be needed to attribute the gap to either one.

## Repeat on AMD

[Run on 6b073c8](https://github.com/yeeyon/toolscript-mcp/actions/runs/53340048039/job/165190203608), Ubuntu 24.04 x86-64, AMD EPYC 9V45, Node 24.22.3.
The measurement passed the same parity checks and completed another 20,520 timed calls. The later release-gate tests in the temporary copy needed Git metadata. The workflow now uses a Git worktree for that suite.

| Tools | Build | CPU ms/call | RSS MiB | Peak MiB | Start ms | Ready ms | p50 ms | p95 ms |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 200 | Current | 2.29 | 132.6 | 136.7 | 139.1 | 151.3 | 2.03 | 2.59 |
| 200 | Optimized | 1.96 | 127.7 | 133.4 | 137.7 | 148.9 | 1.72 | 2.37 |
| 200 | Blood | 2.03 | 133.4 | 133.9 | 150.4 | 164.4 | 1.81 | 2.27 |
| 640 | Current | 5.39 | 167.9 | 171.7 | 136.3 | 151.9 | 5.60 | 6.26 |
| 640 | Optimized | 4.47 | 136.6 | 139.9 | 136.7 | 151.4 | 4.76 | 5.20 |
| 640 | Blood | 4.52 | 167.2 | 169.3 | 146.7 | 165.8 | 4.86 | 5.40 |

On AMD, Blood led at p95 by 0.10 ms for 200 tools. The six session ranges overlapped.
For 640 tools, single-pass TypeScript led on both runners and used 28 to 31 MiB less resident memory than Blood.
Keep the single-pass change and leave Blood in the benchmark until a new design shows a consistent advantage.
