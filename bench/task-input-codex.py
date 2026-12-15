"""Run the two-call form fixture through a native Codex app-server without a model turn."""

import argparse
import asyncio
import json
import os
import shutil
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TASKS = "io.modelcontextprotocol/tasks"


def configure(folder, node, main, fixture, wire):
    config = folder / "toolscript.json"
    downstream = {"command": node, "args": [str(ROOT / "bench/task-input-server.mjs"), str(fixture)]}
    config.write_text(json.dumps({
        "mcpServers": {"bench": downstream},
        "policy": [{"match": "mcp__bench__*", "action": "allow"}],
    }), encoding="utf-8")
    args = [str(ROOT / "bench/tee.mjs"), str(wire), node, str(main), "--config", str(config)]
    env = {
        "HOME": str(folder), "USERPROFILE": str(folder), "APPDATA": str(folder),
        "TOOLSCRIPT_PROTOCOL": "auto", "TOOLSCRIPT_SHARE": "0",
        "TOOLSCRIPT_TASKS": "1", "TOOLSCRIPT_TASK_ELICIT_SERVER": "bench",
    }
    # JSON string quoting also escapes Windows path separators in TOML basic strings.
    lines = [
        "[features]", "mcp_2026_07_28 = true",
        "[mcp_servers.taskcheck]", "command = " + json.dumps(node), "args = " + json.dumps(args),
        "[mcp_servers.taskcheck.env]", *(f"{key} = {json.dumps(value)}" for key, value in env.items()),
    ]
    (folder / "config.toml").write_text("\n".join(lines) + "\n", encoding="utf-8")


def records(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


async def smoke(folder, codex, main, color):
    node = shutil.which("node")
    if not node or not main.is_file():
        raise RuntimeError("Install Node and build ToolScript with npm run build first.")
    fixture = folder / "events.jsonl"
    wire = folder / "wire.jsonl"
    configure(folder, node, main, fixture, wire)

    process = await asyncio.create_subprocess_exec(
        codex, "app-server", "--stdio",
        cwd=folder, env={**os.environ, "CODEX_HOME": str(folder)},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=2**20,
    )

    async def send(message):
        process.stdin.write((json.dumps(message) + "\n").encode())
        await process.stdin.drain()

    async def request(number, method, params):
        await send({"id": number, "method": method, "params": params})
        while True:
            line = await process.stdout.readline()
            if not line:
                raise RuntimeError(f"Codex closed during {method}")
            reply = json.loads(line)
            if "method" in reply:
                if "id" in reply:
                    raise RuntimeError(f"Unexpected Codex request during the two-call fixture: {reply['method']}")
                continue
            if reply.get("id") == number:
                if "error" in reply:
                    raise RuntimeError(f"{method}: {reply['error']}")
                return reply["result"]

    async def rpc(number, method, params):
        return await asyncio.wait_for(request(number, method, params), timeout=40)

    try:
        await rpc(1, "initialize", {
            "clientInfo": {"name": "taskcheck", "version": "1"},
            "capabilities": {"experimentalApi": True},
        })
        await send({"method": "initialized"})
        # Only MCP is needed. An empty environment list omits local filesystem and shell tools.
        thread = await rpc(2, "thread/start", {"ephemeral": True, "cwd": str(folder), "environments": []})

        async def tool(number, code):
            result = await rpc(number, "mcpServer/tool/call", {
                "threadId": thread["thread"]["id"], "server": "taskcheck", "tool": "run_code",
                "arguments": {"code": code},
            })
            text = result["content"][0]["text"]
            if result.get("isError"):
                raise RuntimeError(text)
            # ToolScript appends a plain-text footer after the JSON value.
            return json.JSONDecoder().raw_decode(text)[0]

        prepared = await tool(3, 'return await call("mcp__bench__prepare", {})')
        events = [record["event"] for record in records(fixture)]
        if events != ["prepare"] or prepared.get("question") != "Choose a color." or not prepared.get("receipt"):
            raise RuntimeError("Unexpected preparation or a write before the answer")
        if color is None:
            color = input(prepared["question"] + " [blue/green, Enter to cancel] ").strip()
        if color:
            if color not in ("blue", "green"):
                raise ValueError("Expected blue or green.")
            selected = {"receipt": prepared["receipt"], "color": color}
            result = await tool(4, 'return await call("mcp__bench__finish", ' + json.dumps(selected) + ')')
            if result != selected:
                raise RuntimeError("The result did not match the receipt and answer")
        messages = [record for record in records(wire) if record.get("dir") == "in"]
        calls = [m for m in messages if m.get("method") == "tools/call"]
        events = [r["event"] for r in records(fixture)]
        expected = ["prepare", "commit"] if color else ["prepare"]
        if events != expected or len(calls) != len(expected):
            raise RuntimeError(f"Unexpected fixture events {events} or tool call count {len(calls)}")
        # Legacy clients supply their capabilities on initialize. Modern clients send them on each call.
        connection = calls[0] if calls[0].get("version") else next(m for m in messages if m.get("method") == "initialize")
        capabilities = connection["clientCapabilities"]
        print(json.dumps({
            "mode": "two-call", "protocol": connection["version"],
            "advertisedTasks": TASKS in capabilities.get("extensions", {}),
            "question": prepared["question"], "answer": color or None, "events": events,
        }))
    finally:
        process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), 5)
        except asyncio.TimeoutError:
            process.kill()
            await process.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", default="codex", help="Codex executable")
    parser.add_argument("--main", type=Path, default=ROOT / "dist/host/main.js")
    parser.add_argument("--color", choices=["blue", "green"], help="Supply the fixture answer for automation")
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="toolscript-codex-form-") as tmp:
        asyncio.run(smoke(Path(tmp), options.codex, options.main.resolve(), options.color))
