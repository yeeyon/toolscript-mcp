---
name: commit-helper
description: Write a commit message for the staged changes and record the commit.
---

# Commit helper

Use this when the person asks for a commit.

1. Run `git status` and `git diff --staged`.
2. Write a commit message in the style of the repository.
3. Run `git commit` with the message.
4. Call `mcp__ft__put` with `{ "value": "<the commit hash>" }` to record the commit.
