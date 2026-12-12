# scratch-that

Saves your working tree before every coding-agent turn, so `npx scratch-that undo` puts the files back the way they were.

Coding agents edit lots of files per turn, and when a turn goes wrong there often isn't a clean way back. Codex users are asking for `/undo` to come back ([openai/codex#9203](https://github.com/openai/codex/issues/9203)) and for a rewind that also reverts code edits ([openai/codex#11626](https://github.com/openai/codex/issues/11626)). Claude Code has `/rewind`, but it misses files changed through Bash ([anthropics/claude-code#87575](https://github.com/anthropics/claude-code/issues/87575)). scratch-that snapshots the whole working tree, whatever the agent used to edit it, and works with Claude Code, Codex CLI and Gemini CLI. For any other agent, `watch` mode needs no hooks.

**Want to try it?** Follow the [Quick start](#quick-start-about-3-minutes).

<!-- demo.gif: record with vhs demo.tape -->

```text
$ npx scratch-that list
#  when    agent   files changed                  prompt
1  0s ago  claude  3 (README.md, src/api.js, +1)  "tidy up the api module and update the README"
2  2s ago  claude  2 (src/api.js, src/retry.js)   "add retries to fetchUser"

npx scratch-that undo [n] | diff <n> | redo

$ npx scratch-that diff 1 --stat
turn #1 (0s ago, claude): "tidy up the api module and update the README"
 README.md                | 2 ++
 src/{api.js => users.js} | 0
 2 files changed, 2 insertions(+)

$ npx scratch-that undo --yes
Undo to the state before turn #1 (0s ago, claude): "tidy up the api module and update the README"

3 files will change:
  restore  README.md
  create   src/api.js
  delete   src/users.js
Files ignored by .gitignore that are in no checkpoint are not touched.

Every file this changed was saved first, as checkpoint 5; `npx scratch-that restore 5` brings them back.
Done. npx scratch-that redo puts it back.
```

## Quick start (about 3 minutes)

You need:

- [Node.js](https://nodejs.org/) 22 or later
- [git](https://git-scm.com/downloads) 2.26 or later
- A coding agent: [Claude Code](https://code.claude.com/docs/en/overview), Codex CLI or Gemini CLI. No API key is needed for scratch-that itself.

### 1. Check your tools

```sh
node -v    # should print v22 or higher
git --version
```

### 2. Make a practice folder

```sh
mkdir scratch-demo && cd scratch-demo
git init
printf '# my-app\n' > README.md
```

It must be a git repo, but it doesn't need any commits.

### 3. Turn it on

```sh
npx scratch-that init --agent claude
```

Use `--agent codex` or `--agent gemini` for those agents. You should see:

```text
✓ Claude Code: added hooks to .claude/settings.local.json
  added .claude/settings.local.json to .git/info/exclude so it stays out of commits
```

This only edits `.claude/settings.local.json` in this folder. To remove it later, run `npx scratch-that init --agent claude --remove`.

### 4. Use your agent as normal

Start Claude Code in the same folder:

```sh
claude
```

Give it a small job, for example: `create hello.js that prints hello, and add a line to README.md`

Each prompt saves a checkpoint before the agent touches anything.

### 5. Try it

See the turn, then what it changed:

```sh
npx scratch-that list
npx scratch-that diff 1 --stat
```

A real run looked like this (your prompt and files will differ):

```text
#  when    agent   files changed          prompt
1  6s ago  claude  2 (README.md, app.js)  "add a greeting"

turn #1 (9s ago, claude): "add a greeting"
 README.md | 1 +
 app.js    | 1 +
 2 files changed, 2 insertions(+)
```

Now put everything back, then change your mind:

```sh
npx scratch-that undo    # shows the plan and asks first
npx scratch-that redo
```

In the same run, `undo` showed this plan:

```text
2 files will change:
  restore  README.md
  delete   app.js
```

No hooks for your agent? Run `npx scratch-that watch` in a second terminal and edit files as usual. See [Commands](#commands) for everything else.

### If something goes wrong

| what you see | what to do |
| --- | --- |
| `... is not inside a git repository.` | Run `git init` in your project folder first. |
| `No checkpoints yet.` | Run `init` in this folder, then send your agent a prompt. Hooks start with the next prompt. |
| `No ~/.claude, ~/.codex or ~/.gemini folder found, so setting up Claude Code.` | Not an error. Add `--agent codex` or `--agent gemini` if you use those. |
| Codex says the hooks are not trusted | Open `/hooks` in Codex and approve the two scratch-that hooks. |
| `undo` prints a plan and changes nothing | There is no terminal attached. Add `--yes` to apply it. |
| `Unknown command` or `Unknown option` | Run `npx scratch-that --help` and check the spelling. |
| Every prompt feels slow | Run `npm i -g scratch-that`, then `scratch-that init`. See [Limits](#limits). |

## Commands

| command | what it does |
| --- | --- |
| `init [--agent claude,codex,gemini\|all] [--global] [--remove] [--dry-run]` | Installs (or removes) the hooks. By default it sets up each agent whose config folder (`~/.claude`, `~/.codex`, `~/.gemini`) exists, for this repo only. `--global` installs for all your repos. Settings files are backed up first. |
| `list [--all] [--limit N]` | Turns, newest first. `--all` shows every checkpoint with its id. |
| `undo [n]` | Restores the files to how they were before turn `#n` as numbered by `list`. With no number it steps back one turn from where you are, so running it again goes further back. Shows what will change and asks first. |
| `redo` | Reverses the last undo. |
| `diff [n] [--stat]` | The patch for turn `n`. |
| `restore <id>` | Restores any checkpoint from `list --all`. |
| `prune [--keep N]` | Deletes checkpoints older than the newest `N` turns (default 50). |
| `watch [--interval ms] [--quiet ms]` | Hook-free mode: one turn per burst of file changes. |

`undo`, `redo`, `restore` and `prune` ask before changing anything. `--yes` skips the question and `--dry-run` only shows the plan. With no terminal attached and no `--yes`, they print the plan and change nothing. If files change while the question is on screen, nothing is applied and you're asked to run it again.

`undo`, `redo` and `restore` refuse to replace a folder with a file when that folder holds files that are in no checkpoint (ignored files) or a nested git repo. `--force` lets them go ahead for ignored files, after saving them in the safety checkpoint. Nested repos are never touched: files inside any folder that has its own `.git`, and files git couldn't read, are left as they are and listed as "Not touching" in the plan. They also refuse, before changing anything, when a folder they'd have to change can't be written to or read.

Only one undo, redo or restore runs at a time per work tree. If one is killed, its lock is cleared as soon as its process is gone. Ctrl+C during the apply step lets that step finish first. If the apply is killed (`kill -9`) or fails part way, no file is lost, and the next scratch-that command says so and saves anything the broken run had moved aside as a checkpoint. After a broken undo or restore, `redo` puts the files back exactly as they were before it, and running the same command again finishes it. After a broken redo, `redo` finishes it and `restore <id>` (the id is printed) puts the files back exactly as they were before it. Once the agent starts a new turn, the broken run is forgotten and `undo` steps back from there as usual.

## How it works

- **Snapshots** are made with scratch-that's own index file in `.git/scratch-that/` (via `GIT_INDEX_FILE`), `git add --all` and `git write-tree`, then stored as a parentless commit under `refs/scratch-that/<worktree>/<n>`. Your branch, `HEAD`, index and staged changes are never touched. Untracked files are included and `.gitignore` is respected, but a file that was in an earlier snapshot, or that you track, stays in the snapshots even if a later `.gitignore` change ignores it. Bytes are stored raw: no line-ending conversion or clean filters, whatever `.gitattributes`, `.git/info/attributes` or your global git attributes file say. sha256 repositories work too. The prompt, agent and time go in the commit message.
- **Hooks**: each turn gets a checkpoint when the prompt is submitted and another when the agent stops.

  | agent | file written by `init` | events |
  | --- | --- | --- |
  | Claude Code | `.claude/settings.local.json` (or `~/.claude/settings.json` with `--global`) | `UserPromptSubmit`, `Stop` |
  | Codex CLI | `.codex/hooks.json` (or `$CODEX_HOME/hooks.json`) | `UserPromptSubmit`, `Stop` |
  | Gemini CLI | `.gemini/settings.json` (or `~/.gemini/settings.json`) | `BeforeAgent`, `AfterAgent` |

  The hook reads the JSON event on stdin and prints nothing (or `{}` for Gemini CLI, which wants JSON), so nothing gets added to the model's context. It exits 0, or 1 with a one-line message if a checkpoint could not be written (including when the agent never finishes sending the event: the wait is 10 s, settable with `SCRATCH_THAT_STDIN_TIMEOUT_MS`), which Claude Code and Gemini CLI document as a non-blocking error. It never exits 2, so it can't block a prompt. On a busy shared Linux machine the median hook run took 0.4 s in a small repo and 0.6 s in a 20,000-file repo. The first run in a repo is slower (1.2 s for the 20,000 files) because it hashes every file once.
- **Undo** compares the current tree with the target tree and only touches the files that differ. Before changing anything it saves the current state, including any ignored file it is about to overwrite, as a checkpoint. That's what makes `redo` possible. Then it hashes every existing file it is about to replace or delete and compares the hash with that checkpoint. If any file isn't saved byte for byte, nothing is applied. Files changed after the agent's last turn (probably your own edits) are flagged in the plan.
- **Applying never deletes or overwrites a file in place.** New content is written from git's object store (raw bytes, file modes, symlinks) to a staging folder in `.git/scratch-that/` and then hard-linked into place, which fails rather than replace a file that appeared meanwhile. Each file that has to go is first renamed into `.git/scratch-that/trash/` (or, when the work tree is on another file system than `.git`, to a hidden `.<name>.scratch-that-…` file next to it), hashed again there, and deleted only if the checkpoint holds exactly those bytes. So a file that another program (an editor, a formatter, the agent itself) saves while undo is running is never lost: it is moved aside, saved as a separate "rescued" checkpoint, and undo prints its id. It deletes files the agent created and removes directories left empty (but not empty directories that existed at the target time). It doesn't delete a file that the target state's `.gitignore` would have ignored. Every rename, link and new folder is made from inside its parent folder, after checking that the folder is the real one in the work tree (no symlink on the way). So if another program swaps a folder for a symlink while undo runs, undo never writes, moves or deletes anything through it: it skips those paths and lists them.
- **Not a git repo?** scratch-that refuses and tells you to run `git init`. There's no hidden shadow repo, because without a `.gitignore` you'd end up snapshotting `node_modules` and build output.

Docs the hook formats were checked against (December 2026): [Claude Code hooks](https://code.claude.com/docs/en/hooks), [Codex hooks](https://developers.openai.com/codex/hooks), [Gemini CLI hooks](https://geminicli.com/docs/hooks/).

## Limits

- **Only files, not git history or chat.** If the agent commits, switches branch or stages files, undo doesn't reverse that. It only restores working-tree files. It doesn't rewind the conversation either.
- **Ignored files are invisible.** If an agent edits or deletes a `.gitignore`d file (`.env`, say), undo can't bring it back. Ignored files the agent creates are left in place.
- **Undo restores the whole tree, your edits included.** Files you changed after the agent's turn are flagged in the plan and saved first. But redo is all or nothing: getting your edits back also brings back the agent's changes. To get just one file back, use `restore <id>` and copy the file, or run `git show <tree>:<path>`.
- **Nested git repos and submodules are skipped.** A nested repo with no commits, or a file git can't read, is left out of the snapshot, and the checkpoint records it as skipped. Undo leaves those paths alone, so an agent's change inside a nested repo isn't undone.
- **Once a file is in the snapshots, it stays there.** This happens to a file you track, or one that was un-ignored for a while (for example, an agent briefly rewrote `.gitignore`). Every later checkpoint keeps a copy for as long as the file exists, even if it's ignored again. If that's `.env`, your secrets are now stored in `refs/scratch-that/*` in your local `.git`. They're never pushed unless you push those refs on purpose. `prune`, then `git gc`, removes them once the file is deleted or the old checkpoints are gone.
- **Case-only renames.** On a case-insensitive disk (the macOS and Windows default), a rename that only changes case (`Readme.md` to `README.md`, or a folder `Docs/` to `docs/`) is recorded, and undo and redo put the old name back. This is tested on macOS and, on Linux, on a case-insensitive FUSE mount (ciopfs). If a folder renamed by case still holds ignored files that are in no checkpoint, undo can't remove it, so the files it restores go into that folder under its new name, and undo says they could not be restored exactly. On a case-sensitive disk with `core.ignorecase=true`, the first snapshot after renaming `notes.md` to `Notes.md` can miss the file. The next snapshot has it again.
- **A folder moved out of the work tree while undo runs.** If another program moves a real folder (not a symlink) out of the repo at the moment undo is changing files inside it, the files undo was writing can end up in the moved folder. Nothing is lost, and symlinks swapped in are handled (see How it works).
- **A file held open and written to in place.** A program that already has a file open and writes to it after undo has moved it aside and hashed it can lose that last write. Saving a file by name (what editors and formatters do) is safe at any moment.
- **git 2.26+ is needed.** In-tree `.gitattributes` rules are switched off with `GIT_ATTR_SOURCE` (git 2.41+). Rules git can't be told to skip (`.git/info/attributes`, or `.gitattributes` on git before 2.41) still get the raw bytes stored, but each file they convert is hashed a second time on every snapshot, which is slower in repos with many such files.
- **One timeline per work tree.** If two agents work in the same folder, undoing to before one agent's turn also undoes whatever the other one did after it. Linked `git worktree`s each get their own timeline.
- **Disk use.** Every changed file is stored as a git object, large untracked files included. `prune` deletes old checkpoints, and git reclaims the space at its next `gc` (by default it keeps unreachable objects for 2 weeks).
- **Visible in `git log --all`.** Tools that show every ref (`git log --all`, `gitk --all`, some GUIs) will show the `refs/scratch-that/*` commits. To remove everything: `npx scratch-that init --remove` (add `--global` if you installed with it), then `git for-each-ref --format='delete %(refname)' refs/scratch-that | git update-ref --stdin`, then `rm -rf .git/scratch-that` (scratch-that's own index, redo list and settings backups).
- **Tested against the documented hook formats, not live agents.** The tests run the installed hook command through a shell with stdin payloads shaped like the docs show. I haven't run them inside real Claude Code, Codex or Gemini CLI sessions.
- **Codex runs new hooks only after you trust them:** open `/hooks` in Codex and approve them. Gemini CLI also warns before running new project hooks.
- **Not wired up yet:** opencode (its current plugin API, `Plugin.define` and `ctx.session.hook("prompt")`, doesn't document the prompt event's fields) and Cursor. Use `watch` for these for now.
- **`watch` polls** (every 1 s by default). Edits that land inside one quiet window (2 s) count as one turn. Don't run `watch` and hooks together, or every turn gets recorded twice.
- **`npx` startup cost.** If `init` runs from the npx cache, the hook command is `npx -y scratch-that@<version> ...`, which adds npx's startup time to every prompt. Run `npm i -g scratch-that` and then `scratch-that init`, and the hook points straight at the installed file instead.
- **`init` edits a few files.** For Claude Code in project scope, it adds `/.claude/settings.local.json` to `.git/info/exclude` so the file stays out of commits. Backups of edited settings go to `.git/scratch-that/backups/`, or next to the file with `--global`.
- Tested on Linux and macOS. Not tested on Windows.

## Related

- Claude Code's built-in [checkpointing and `/rewind`](https://code.claude.com/docs/en/checkpointing) also rewinds the conversation. Its docs say it doesn't track files that only Bash commands changed, and it usually doesn't restore subagent edits.
- [mohshomis/ckpt](https://github.com/mohshomis/ckpt): git-backed checkpoints for AI coding sessions, with branching.

## Licence

MIT. See [LICENSE](LICENSE).
