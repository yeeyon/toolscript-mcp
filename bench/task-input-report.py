"""Summarize JSONL from task-input-compare.mjs with the o200k_base tokenizer."""
import csv
import json
import math
import statistics
import sys
from collections import defaultdict

import tiktoken

encoding = tiktoken.get_encoding("o200k_base")
groups = defaultdict(list)
writer = csv.writer(sys.stdout)
writer.writerow(["arm", "mode", "rep", "result_tokens", "argument_tokens", "rpcs",
                 "first_ms", "question_ms", "commit_ms", "total_ms"])
with open(sys.argv[1], encoding="utf-8") as source:
    for line in source:
        row = json.loads(line)
        if "diagnostic" in row:
            continue
        # Each pair holds run_code arguments followed by the text returned to the model.
        blocks = [len(encoding.encode_ordinary(block)) for block in row["visible"]]
        results, args = sum(blocks[1::2]), sum(blocks[::2])
        values = [row["rep"], results, args, row["rpcs"], row["firstMs"],
                  row["questionMs"], row["commitMs"], row["totalMs"]]
        groups[row["arm"], row["mode"]].append(values)
        writer.writerow([row["arm"], row["mode"],
                         *(round(v, 3) if isinstance(v, float) else v for v in values)])

for (arm, mode), rows in groups.items():
    print(f"{arm} {mode} ({len(rows)} rows)", file=sys.stderr)
    for index, label in enumerate(["results", "arguments", "RPCs", "first", "question", "commit", "total"], 1):
        values = sorted(r[index] for r in rows if r[index] is not None)
        if values:
            p95 = values[math.ceil(len(values) * 0.95) - 1]
            print(f"  {label}: median {statistics.median(values):.2f}, p95 {p95:.2f}", file=sys.stderr)
