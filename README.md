# cache-statusline

A Claude Code mod that draws a two-row band above the prompt, in three groups split by a vertical rule:

- **Workspace:** folder (repository-relative), branch, changed-file count, commits ahead of / behind the upstream.
- **Claude:** 5-hour and weekly plan usage with a 5-cell gauge and reset time; prompt-cache state (warm with a
  per-second countdown, or cold), reset by each main-thread request.
- **Codex:** 5-hour and weekly quota, read from the newest `~/.codex/sessions/**/rollout-*.jsonl`. The group is
  hidden when no rollout from the last 7 days is found.

Labels are in Vietnamese and the colours follow the Dracula palette.

## Terminal status line

`cli/statusline.cjs` draws the same three groups as a status line for terminal sessions, under a row with the
session title (the session name, else the last `custom-title` record in the transcript, else the first prompt) and
the model with its effort. The band itself is not drawn in a terminal, so the two never show together.
The cache countdown is read from the transcript: the send time of the last main-thread request and the lifetime
it wrote. Git, the Codex rollout and the title are recomputed every 30 s and kept in
`%TEMP%/cache-statusline-cli/<session>.json`, so a once-a-second run only redraws the countdown.

In `~/.claude/settings.json`:

```json
"statusLine": {
  "type": "command",
  "command": "node \"<path>/cli/statusline.cjs\"",
  "padding": 0,
  "refreshInterval": 1
}
```

## Codex footer

`codex/statusline-mcp.cjs` is a stdio MCP server that the Codex CLI polls for its footer (the experimental
**Custom status line**): one row with the thread name, model and effort, folder and branch, the Codex quota from
Codex's own snapshot, and Claude's quota from the file the terminal status line leaves in
`%TEMP%/cache-statusline-cli/claude-limits.json`.

```
codex mcp add cache-statusline -- node <path>/codex/statusline-mcp.cjs
```

Then in Codex: turn on Custom status line in `/experimental`, restart, start a new conversation, and pick
cache-statusline under `/statusline` → Choose a status line provider.

## Set up on another machine

All three pieces (desktop band, terminal status line, Codex footer) run from one working copy, so put the
repository at `~/.claude/mods/cache-statusline` rather than installing it from the marketplace (a marketplace
install lives in a versioned cache folder, which the two scripts below would have to point into).

1. **Check the tools.** `node --version` (any current LTS; checked with 24), `git --version`, `claude --version`
   (the status line's `refreshInterval` needs a recent build; checked with 2.1.329), `codex --version` (the custom
   footer needs a build with the Custom status line experiment; checked with 0.171.0-alpha.13.2, absent from
   0.160.0).
2. **Get the folder.** `git clone https://github.com/chaugiakhang193/cache-statusline.git ~/.claude/mods/cache-statusline`
   (private: needs GitHub access on that machine), or copy the folder over. Below, `<dir>` is its absolute path
   with forward slashes, e.g. `C:/Users/<you>/.claude/mods/cache-statusline`.
3. **Desktop band.** In `~/.claude/settings.json`, add to the `env` block:
   `"CLAUDE_CODE_PLUGIN_DIRS": "~/.claude/mods/cache-statusline"`. Open a new session in the desktop app; the band
   sits above the prompt. `claude plugin validate <dir>` should pass.
4. **Terminal status line.** In the same file, set (replacing any `statusLine` already there):
   ```json
   "statusLine": { "type": "command", "command": "node \"<dir>/cli/statusline.cjs\"", "padding": 0, "refreshInterval": 1 }
   ```
   Smoke test (PowerShell or bash): `'{}' | node <dir>/cli/statusline.cjs` prints the folder, a `claude` line
   with `cache --`, and the `codex` line once Codex has run on that machine. Then run `claude` in
   a terminal: three lines under the prompt (title · model · branch, then `claude`, then `codex`) and no band above
   it. The title row fills in after the first prompt.
5. **Codex footer.** Register the server, then pick it in the TUI:
   ```
   codex mcp add cache-statusline -- node <dir>/codex/statusline-mcp.cjs
   ```
   In Codex: `/experimental` → turn on Custom status line → quit and reopen → start a conversation →
   `/statusline` → Choose a status line provider → cache-statusline. If the footer falls back to the built-in one,
   F2 shows why. Claude's quota on that footer appears once a terminal `claude` session has drawn its status line.
   Without the experiment, the built-in footer can still be ordered alike in `~/.codex/config.toml`:
   `[tui] status_line = ["thread-name", "current-dir", "git-branch", "five-hour-limit", "weekly-limit", "run-state"]`.

## Install

The repository is private: installing needs read access on GitHub and a git credential for github.com already on the
machine (an SSH key, or `gh auth login` then `gh auth setup-git`).

At the prompt of a terminal session:

```
/plugin install cache-statusline --marketplace chaugiakhang193/cache-statusline
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

From a shell:

```
claude plugin install cache-statusline --marketplace chaugiakhang193/cache-statusline
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with
`chaugiakhang193/cache-statusline`, then Add plugin.

## Develop

Load the working copy directly by naming its folder in `CLAUDE_CODE_PLUGIN_DIRS` (the `env` block of
`~/.claude/settings.json`) or with `claude --plugin-dir <folder>`, then run `/reload-plugins` after each edit.
`claude plugin validate .` checks the manifest and the hooks module.
