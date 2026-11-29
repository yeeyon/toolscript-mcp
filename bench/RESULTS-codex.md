# Paid Codex benchmark results

On 2026-11-29, 54 runs completed on ChatGPT Plus with `gpt-6-luna` and Codex CLI 0.172.0.
Each arm ran the same six fixture tasks three times. All 54 runs called the fixture server.

| Arm | Correct | Total input tokens | Cached input tokens | Uncached input tokens | Output tokens | Median wall time (range) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct MCP | 13/18 | 1,267,545 | 870,016 | 397,529 | 6,406 | 13.29 s (7.24 to 26.84) |
| Native Codex Code Mode | 13/18 | 873,308 | 559,488 | 313,820 | 4,896 | 10.18 s (6.38 to 19.59) |
| toolscript-mcp | 17/18 | 873,335 | 693,376 | 179,959 | 6,029 | 13.56 s (11.08 to 21.11) |

ToolScript used 31.1% fewer total input tokens and 54.7% fewer uncached input tokens than direct MCP across these runs.
Native Code Mode and ToolScript used almost identical total input tokens.
On the 10 task and repeat combinations that all arms answered correctly, total input was 745,865 for direct MCP,
483,165 for native Code Mode, and 481,301 for ToolScript.

## Correct answers by task

| Task | Direct MCP | Native Code Mode | toolscript-mcp |
| --- | ---: | ---: | ---: |
| Messages | 2/3 | 1/3 | 3/3 |
| Issues | 3/3 | 2/3 | 3/3 |
| Logs | 2/3 | 1/3 | 2/3 |
| Ticket | 3/3 | 3/3 | 3/3 |
| Deploys | 0/3 | 3/3 | 3/3 |
| Cross | 3/3 | 3/3 | 3/3 |

The fixture returned one tool error in the direct MCP arm and zero in each other arm. The totals include incorrect answers and the tool error.
The CLI completed every turn. A second pass scored the saved answers against the fixture logs and matched all token counts to the CLI events.

## First run of each arm

The first task was Messages for all three arms. The CLI already reported cache hits on each first run.

| Arm | Correct | Input tokens | Cached input tokens | Output tokens | Wall time |
| --- | --- | ---: | ---: | ---: | ---: |
| Direct MCP | Yes | 73,633 | 51,072 | 525 | 16.97 s |
| Native Codex Code Mode | No | 71,537 | 46,976 | 351 | 12.86 s |
| toolscript-mcp | Yes | 53,874 | 39,680 | 446 | 16.25 s |

## Method and limits

The run used Windows x64 build 26320 and Node 24.19.0. ToolScript 1.0.5 and the runner came from
[commit `1961a03`](https://github.com/yeeyon/toolscript-mcp/commit/1961a0358582f544faa64eaa6efd7988d8b61d1c).
The runner launched one session at a time, in an empty working directory, and rotated the arm order on each repeat.
It disabled Artifact, apps, plugins, hooks, web search, and shell tools.

The signed-in model picker listed `gpt-6-luna` as `code_mode_only`.
The experiment used two local catalog copies of the same model entry. The native arm kept `code_mode_only`.
The direct MCP and ToolScript arms used `direct`. Only the `tool_mode` field differed between the catalogs.
The native arm omitted fixture tools from direct and deferred calls. Its fixture log confirms that the native route reached the server.

Wall time includes CLI startup, remote inference, and local tool execution. The CLI did not expose separate timings for those phases.
Token counts come from the CLI's turn totals. The Plus subscription does not provide a per-run price.
The results cover one model, one machine, and these six tasks. Each task has three repeats per arm.
See the [run plan](CODEX.md) and the [54 scored rows](results-codex.jsonl).
