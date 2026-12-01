---
name: functions
description: Turn the fixed run of MCP calls in one local skill into a tested saved function of toolscript-mcp, and change that skill to call it with one run_code. Use when the person names a skill with many MCP steps, or runs /toolscript:functions.
argument-hint: "<skill name>"
---

# toolscript-mcp functions

This skill reads one local skill of the person. It finds a run of MCP calls in a fixed order and drafts a saved function for that run. It drafts new skill text that calls the function with one `run_code`.
The skill tests the function with `functions check` and `functions try`. The person approves a diff, and then the skill writes two files.
A function with the line `skill: off` gets no skill of its own, so the local skill stays the one entry point. Each command here prints no secret value.

## Rules

- Before a step that writes a file, show the files and ask the person. Only step 9 writes the two target files.
- Never read, print or edit the toolscript-mcp config file, and never run `init --dry-run`. Both show the env and header values of the servers.
- Never read `~/.claude.json`. Never list or scan a skills folder. Read only the one named skill file.
- Write each path in full, with forward slashes, also on Windows. Put each path in double quotes.
- Never write a policy rule. Never run `login` or `skills export`. Never use `run_code` for a trial.
- Write the two target files with the Write or Edit tool of this client. Never write them with `run_code`, Workspace or a bridge.
- If a command fails, show its output and stop. Do not change a step to work around the failure.

The names in the commands:

- `<config>` is the toolscript-mcp config file.
- `<tmp>` is the output of `node -p "require('os').tmpdir()"`.
- `<home>` is the output of `node -p "require('os').homedir()"`.
- `<skill>` is the name of the local skill, and `<name>` is the name of the function.

## 1. Find the state

Do not repeat environment values from the Claude Code entry. Run `claude mcp get toolscript`. In each path of its arguments, write each `\` as `/`.

- If there is no server or the entry uses a clone, tell the person to run `/toolscript:setup`, and stop.
- Check for `npx -y toolscript-mcp` or its Windows form `cmd /c npx -y toolscript-mcp`.
- If the scope is neither user nor local, stop. The project can share this entry.
- If its arguments hold `--config`, the next argument is `<config>`.
- Otherwise, use the entry's `TOOLSCRIPT_CONFIG` if set, or the path that `node "${CLAUDE_SKILL_DIR}/../setup/config.mjs" path` prints. Use that path as `<config>`.
- If `<config>` holds `$`, a backtick, `"`, `%`, `!`, a curly quote or a long dash, stop. A shell can change such a path.
- If the package has a numeric version pin, keep that version in the npm commands below.
- If the entry uses a different launch command, give the steps for that command and stop.

## 2. Prove the package

Run `npx -y toolscript-mcp --version`. If it prints a version below 1.1.1, tell the person to run `/toolscript:setup update`, and stop.
Nothing is written. An older package has no `functions check` and no `functions try`.

## 3. Find the one skill

The person names one skill. With no name, ask for one and stop. Never list or scan a skills folder to find a skill.

- The name has 1 to 64 characters: letters, digits, `-` and `_`. Otherwise stop.
- Refuse a name that starts with `toolscript-`. The export owns those folders. Refuse `setup`, `start`, `doctor`, `workspace` and `functions`, the skills of this plugin.
- Refuse a skill of a plugin. Never read the plugin cache.
- The user skill is `<CLAUDE_CONFIG_DIR or ~/.claude>/skills/<skill>/SKILL.md`. The project skill is `<cwd>/.claude/skills/<skill>/SKILL.md`. Use the output of `node -p "process.env.CLAUDE_CONFIG_DIR || require('os').homedir() + '/.claude'"` and `node -p "process.cwd()"`.
- If both files exist, ask which one. For a project skill, tell the person that the repository shares the file.
- Before a read, run `node -e "for (const p of process.argv.slice(1)) { const s = require('fs').lstatSync(p); console.log(p, s.isSymbolicLink(), s.size) }" "<folder>" "<file>"`.
- Stop if the folder or the file is a link or a junction, or if the file is larger than 65,536 bytes.
- Stop if a path holds `$`, a backtick, `"`, `%`, `!`, a curly quote or a long dash.
- Read only that one file with the Read tool.

## 4. The fit test

Tell the person the test before any draft. A fit is a run of 2 or more MCP tool calls in a fixed order. Each call takes its input from the arguments of the person or from an earlier result. No judgment is between the calls.

Not a fit:

- One call or none.
- Steps that are only shell, file or web tools.
- A step that already names `lib.`.
- Tools of a server whose key `npx -y toolscript-mcp tools "<key>" --config "<config>"` does not find in the config.

For a skill that is not a fit, say why in 1 to 3 sentences, write nothing and stop.

A judgment between calls splits the steps. The function covers one run of calls on one side of a judgment point. The judgment, the trigger, the questions to the person and every step that is not an MCP call stay as text, in their place.
Make one function for each run of the skill. If the skill has more than one run, ask which run to convert. The default is the first run. The person can run this skill again for the next run.

## 5. Draft the function

Use these tool names only: the names that `npx -y toolscript-mcp tools "<key>" --config "<config>"` printed. Never guess a tool or an argument name.

- `<name>` is a JavaScript name of 40 characters at most, such as `releaseDigest`.
- `description` is one line of 200 characters at most. It says the job and the fact that makes it hard. `search_tools` shows it.
- Add the line `skill: off` after `description`. Then toolscript-mcp serves no `toolscript:<name>` skill and no `more-hints` entry for it, and `skills export` skips it.
- The code is one async function with one object parameter. Name each tool as a literal string in `call("mcp__<key>__<tool>", ...)`.
- Ids, keys, project names, queries and dates of the skill text become parameters of that object.
- The code holds no data of the person. If a step holds a literal that looks like a token, a password or a key, stop. Tell the person which line.

The file has this form:

````md
---
name: releaseDigest
description: One line: the job, and the fact that makes it hard.
skill: off
---

```js
async ({ count }) => {
  // the calls, each as call("mcp__<key>__<tool>", { ... })
}
```
````

## 6. Draft the new skill text

Replace only the steps of the run. Keep the frontmatter and every line outside the replaced steps byte-equal. Put no code of the function in the skill.
The replaced steps become one block. Label it with the numbers of the replaced steps, such as `2-3.`, so that the next steps keep their numbers. For a bullet list, use the bullet.

````md
2-3. Run the saved function with the `run_code` tool of toolscript-mcp. Use this call, with each `…` replaced by the value from the steps above:

   ```js
   return await lib.<name>({ count: … })
   ```

   If this session has no `run_code` tool of toolscript-mcp, tell the person that toolscript-mcp is not connected, and stop. Do not rebuild the program from memory.
````

The call names the parameters of the function. The old steps are removed, with no fallback copy and no backup file.

## 7. Trial

Write the draft to `<tmp>/toolscript-function-<name>.md`. Write the arguments of the trial, one JSON object, to `<tmp>/toolscript-function-<name>-args.json`.

1. Show the tools that the code names, the argument values and whether `--writes` is needed. Ask the person to go on.
2. Pass `--writes` only when the person says so in words for these tools. Without it, a function that names a tool that is not read-only is not run.
3. Run `npx -y toolscript-mcp functions check "<tmp>/toolscript-function-<name>.md" --config "<config>"`. It must print `description: skill off`. If it does not, the draft is wrong. Fix the draft before the trial.
4. Run `npx -y toolscript-mcp functions try "<tmp>/toolscript-function-<name>.md" --args "<tmp>/toolscript-function-<name>-args.json" --config "<config>"`. If the person said so in words for these tools, add `--writes` to that command.

Show a failed trial as printed. Run at most 3 trials for one run of the skill. After the third, stop with nothing written.
A trial that did not run is "not run". An `ask` tool, a write with no flag or a login is such a case. Give the reason and the two choices: allow the tool with `/toolscript:start` step 5, or approve with no trial. Never call it a pass.

At the end of this skill, on every path, delete both temp files with `node -e "for (const f of process.argv.slice(1)) require('fs').rmSync(f, { force: true })" "<file>" "<args file>"`.

## 8. Approval

Show all of this in one message:

- The whole function file.
- A unified diff of the skill text.
- The result line of the trial.
- One line: `skill: off` keeps the local skill the only entry point.
- The two full target paths.

Ask one question, with the default no. Anything but a clear yes writes nothing.

## 9. Write

After a yes, write exactly two files with the Write or Edit tool. Write the function file first.

- The function file is `<home>/.toolscript-mcp/functions/<name>.md`. It must not exist. Check with `node -e "console.log(require('fs').existsSync(process.argv[1]))" "<file>"`. Never overwrite a function file.
- The second file is the named `SKILL.md`, with the text that the person approved.
- If the second write fails, say which file exists and how to remove it.

## 10. Check the result

Run `npx -y toolscript-mcp functions check "<home>/.toolscript-mcp/functions/<name>.md" --config "<config>"`. Its `sha256` line must equal the `sha256` line of the trial.
If the hash differs, say that the check failed and name the file to delete. Then read the `SKILL.md` again with the Read tool and compare it with the text that the person approved.

## 11. Last message

Say these things:

- The two paths.
- A new session loads the new skill text.
- How to undo: delete the function file, and put the old steps back from the diff or from git.
- The local skill is the only entry point. Without the line `skill: off` in the function file, toolscript-mcp adds a second skill, `toolscript:<name>`.

This skill runs no `skills export`, writes no policy rule and runs no `login`.
