# MCP Tasks with form elicitation against v1.1.2

Prototype for #329 under #91. The tagged 1.1.2 host stops when the downstream service asks for input. In the identical single-program control it performed one preparation, returned an error and made zero commits. The prototype paused the same live sandbox, resumed only the pending downstream exchange, and made one commit.

## Matched successful runs

On v1.1.2 the driver plans two programs in advance. The first returns the receipt and the question. The second passes the answer and receipt to the same fixture. On the prototype a single program calls the same prepare and finish tools. Its client displays the form outside the model, supplies the same answer, and polls. Both end with the same receipt and color. The fixture records each preparation, question, and commit independently.

One Linux x86-64 machine, Node 24.22.3, synthetic stdio service. Each arm had a separate warm host process and temporary home. There were two unscored warmups and 30 scored runs per arm. The driver alternated arm order and supplied an immediate answer. Initialization, model inference, and human response time are excluded. The comparison is with tagged source built from v1.1.2 at `1381adb`. The baseline main.js SHA-256 is `39b5a571623abcc3e1541c4a5da3ad506e5426b743b5730dd40007b39c7d57ee`. The measured prototype bundle SHA-256 is `a473166117bd348fc6f47b48403316059937c1c9b30d91ecf27547d0db8823d3`.

| Per successful workflow | v1.1.2 two programs | Prototype one program |
|---|---:|---:|
| Correct runs / total | 30/30 | 30/30 |
| Commits per run | 1 | 1 |
| Tool-result text tokens, median | 124 | 89 |
| Tool-argument text tokens, median | 44 | 36 |
| Combined payload tokens, median | 168 | 125 |
| Upstream RPCs, median | 2 | 4 |
| Question available, median | 44.94 ms | 44.29 ms |
| Final result available, median | 92.19 ms | 65.85 ms |
| Final result available, p95 | 147.35 ms | 80.12 ms |

A single-call control with no form returned the same payload sizes, 63 result tokens and 16 argument tokens. Median completion was 46.08 ms on 1.1.2 and 45.26 ms on the prototype. Its p95 rose from 66.30 ms to 74.47 ms. With 30 samples, this tail estimate is sensitive to machine load. An earlier paired run on the candidate before final source cleanup also had a higher control p95 (59.00 vs 67.61 ms). A no-regression claim for short calls needs more evidence.

The token counts use tiktoken 0.14.0 and o200k_base on each serialized run_code argument and each returned text block. Both arms assume the host handles the answer UI. Counts exclude task polling, discovery, system instructions, message framing, cache use, reasoning, and assistant prose. No inference service participated in the paired runs. The measured 25.6% reduction applies to the combined tool payload. Whole-session input, output, provider cost, and human-in-the-loop latency are open measurements. A client that forwards task metadata to the model changes this comparison. The baseline workaround also assumes the downstream accepts an explicit choice and exposes the question in advance.

## Protocol checks

The stdio tests cover live pause, stable prompt identity on repeated reads, exactly-once effect with concurrent duplicate answers, decline, cancellation, invalid or stale updates, a policy change during the pause, and legacy or missing capabilities. The official JavaScript requester from `@modelcontextprotocol/ext-tasks@0.2.3` also completed the real host exchange through the fixture transport. Its application callback held the answer for two seconds and checked that only preparation and the question had occurred. It then accepted the form and verified a single commit.

The prototype retains each task in its host process. The existing sandbox timeout includes the wait for the user. A process restart loses the task. The experiment covers one explicitly selected trusted stdio server and form input. Before release, test with a real client UI and provider usage, repeat the ordinary-call tail check on an isolated runner, and verify restart expectations. The [earlier long-job experiment](RESULTS-tasks.md) covers a different workload.

## Native Codex interaction

Codex app-server can complete the two-call workaround on tagged v1.1.2 (`1381adb`) and the prototype (`ced6806`). The driver starts an ephemeral MCP-only thread with `environments: []`. This avoids initializing the local filesystem helper, which failed to start in the nested Linux runner. Codex calls the real ToolScript host over stdio. The driver displays the returned question in the terminal and passes the answer with the original receipt in the second call.

| Codex CLI | MCP version sent | Tasks advertised by Codex | v1.1.2 | Prototype |
|---|---|---|---|---|
| 0.172.0-alpha.2 | 2025-06-18 | No | One commit | One commit |
| 0.176.0 | 2026-07-28 | No | One commit | One commit |

Each run verified that the fixture made zero writes before the answer. On 0.176.0, canceling the terminal prompt also left zero writes. Both builds ran with the modern MCP option enabled. These runs cover the two-call workflow. The single-call Tasks UI and provider usage remain open for the signed-in Claude Code comparison.

With the prototype built and Codex on your path, run the first command for a terminal prompt or the second for automation. Add `--main ../toolscript-baseline-112/dist/host/main.js` to run against the baseline. The driver uses a temporary Codex home and starts no model turn.

```sh
python3 bench/task-input-codex.py
python3 bench/task-input-codex.py --color blue
```

## Reproduce

From the prototype checkout with Node 22.13 or newer and Python available:

```sh
git worktree add --detach ../toolscript-baseline-112 v1.1.2
(cd ../toolscript-baseline-112 && npm ci && npm run build)
npm ci && npm run build
node --test tests/mcp-tasks.e2e.mjs tests/mcp-tasks.test.ts
node bench/task-input-compare.mjs ../toolscript-baseline-112/dist/host/main.js dist/host/main.js 30 > task-input.jsonl
python -m venv .venv-task-bench
.venv-task-bench/bin/pip install tiktoken==0.14.0
.venv-task-bench/bin/python bench/task-input-report.py task-input.jsonl > task-input.csv
```

The scripts emit one scored sample per row. See the [recorded samples](task-input-samples.csv). The first-use tokenizer downloads its public encoding. The official requester smoke uses an isolated install:

```sh
sdk_dir=$(mktemp -d)
npm install --prefix "$sdk_dir" --ignore-scripts @modelcontextprotocol/ext-tasks@0.2.3 @modelcontextprotocol/client@2.4.0
node bench/task-input-sdk.mjs dist/host/main.js "$sdk_dir/node_modules/@modelcontextprotocol/ext-tasks/dist/client/index.js"
```
