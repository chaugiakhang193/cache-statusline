# cache-statusline

![Desktop band, sample data: every gauge level, the cache draining, the pace triangles moving](docs/band.gif)

Claude and Codex plan usage, the current session's context window and prompt-cache countdown, and the workspace,
drawn in three places from one folder:

| Piece | File | Where |
|---|---|---|
| Desktop band | `hooks/register.tsx` | Above the prompt in the Claude desktop app |
| Terminal status line | `cli/statusline.cjs` | Under the prompt of a terminal `claude` session |
| Codex footer | `codex/statusline-mcp.cjs` | The Codex CLI footer (Custom status line) |

The terminal status line and the Codex footer hold the same rows, the pace triangles laid out apart (see Pace
triangle). Terminal status line, four lines:

```
84e508f · 5p trước                         │       5h ▾                        week  ▾                  │ phiên này
Đánh giá tốc độ giảm cân · Opus 5.5 (high) │ claude  ▰▰▰▰▰▱▱▱▱▱ 46% còn 1h07   ▰▰▰▰▰▰▱▱▱▱ 61% CN 15h00  │ context ▰▰▰▰▱▱▱▱▱▱ 37% 74K/200K
9. feat(statusline): let the window names… │         5h     ▾                week ▾                     │
my-project main ±3 file ↑1 chưa push       │ codex   ▰▱▱▱▱▱▱▱▱▱  1% còn 4h44   ▱▱▱▱▱▱▱▱▱▱  0% CN 1h18   │ cache   ▰▰▰▰▰▰▰▱▱▱ 39:53 1h
```

Codex footer, three lines, Codex's own row on top:

```
Đánh giá tốc độ giảm cân · GPT-6.2-Sol (high) │ codex   ▰▱▱▱▱▱▱▱▱▱  1% còn 4h44   ▱▱▱▱▱▱▱▱▱▱  0% CN 1h18   │ context ▰▰▰▰▱▱▱▱▱▱ 37% 74K/200K
84e508f · 5p trước · 9. feat(statusline)…     │       5h ▴     ▾                week ⇕                     │ phiên này
my-project main ±3 file ↑1 chưa push          │ claude  ▰▰▰▰▰▱▱▱▱▱ 46% còn 1h07   ▰▰▰▰▰▰▱▱▱▱ 61% CN 15h00  │ cache   ▰▰▰▰▰▰▰▱▱▱ 39:53 1h
```

- **Left:** the thread/session title (cut to 24 characters) · model (effort); below it the folder
  (repository-relative, never cut), branch, changed-file count (`±n file` / `sạch`) and commits ahead of / behind
  the upstream (`= remote`, `↑n chưa push`, `↓n`, `chưa có upstream`), or `không git`. They sit beside the two quota rows;
  the last commit (`84e508f · 5p trước` and its subject, cut to 40 characters) takes the triangle lines, on two
  lines in the terminal and one in the Codex footer. The left parts are padded to one width so the rule and the
  table line up.
- **Folder follows the work:** the folder and branch belong to the repository the session's file tools (Read,
  Edit, Write, NotebookEdit, Grep, Glob) reached into last, not only the folder the session was opened in. Opened
  on `Projects` and editing `Projects/shopflow`, it reads `Projects/shopflow` with that repository's branch; a
  repository outside the session folder reads `<parent>/<repo>`. The leading part is a darker purple (`#8a6fc0`).
  Paths outside any repository (downloads, temp files) leave it where it was; shell commands are not parsed. With
  no repository touched yet it shows the session folder, as before. (Claude terminal line and desktop band.)
- **Middle:** the account's quota table, one row per tool (`claude` in clay `#d97757`, `codex` in cyan
  `#8be9fd`, the same on the desktop band) and one column per window: gauge, percent (right-aligned) and the
  reset (`còn 1h07` for the 5-hour window,
  `CN 15h00` for the week, yellow when under 15 minutes away, `đã reset` once passed). The reset stays on each row
  because Claude and Codex reset at different times.
- **Pace triangle:** marks where a window's time stands, the share an even pace would have used by now; lit cells
  past it are use ahead of that pace. Each gauge has the window's name (`5h`, `week`) on the triangle line,
  starting the gauge; while a triangle stands in the name's cells, the name slides left with it, one space before
  it, past the gauge's start if need be, so the two always keep one gap and the name never jumps.
  - Terminal: a header line above the rows, with `▾` in white over the cell for `claude` and `phiên này` over the
    session block, and a line of its own between the rows with `▾` over the cell for `codex` (left out while no
    codex window has one).
  - Codex footer: `codex` on top, `claude` under it. Codex shows at most three footer lines and cuts the rest,
    so one line between the rows serves both: `▴` up at the cell for `codex` in its cyan, `▾` down at the cell
    for `claude` in its clay, and `⇕` in white for both when they share a cell. The name follows the leftmost triangle.
  - Desktop band: each quota row has a caption line of its own, with the window's names and a `▼` for that row.

  `▴`, `▾` and `⇕` have East Asian Width "N", one column in every terminal (`▼` and `▲` are ambiguous and take
  two where that counts as wide).
- **Right, after a rule:** `phiên này`, what belongs to the session in front of you only. In Claude: `context`, the
  share of the context window the last request filled, with its tokens over the window, and `cache`, the prompt
  cache countdown. In the Codex footer: the displayed thread's `context` and `cache` (Claude's cache means nothing
  there).
- **Codex** quota: the footer gets it from Codex's own snapshot and shares it in `codex-limits.json` (in
  `%TEMP%/cache-statusline-cli/`, written when it changes). The terminal line and the band take the newer of that
  file and the last quota record in the newest `~/.codex/sessions/**/rollout-*.jsonl`: a rollout is written only on
  a turn, so on its own it lags while Codex sits on a fresh thread or the quota is used elsewhere. The row is hidden
  when neither has anything.

The desktop band lays the same data out in two halves, in rows of two lines: a caption line, then the figures.
On the left, where the work is, each named on the line of its figures: `folder`, `branch` (with the changed-file
count and the lines not yet committed, `+84` in green `#50fa7b` and `−8` in red `#ff5555`, as git colours them) and
`commit` (the subject; its caption line holds the short hash, how long ago and whether it is pushed, as in
`aa836e3 · 7h = remote`). A repository with no commit yet keeps the push state on the branch line. On the right, a
grid of how much is left: `context` over the 5h columns and `cache` over the week columns, then the `claude` and
`codex` quota rows. The left half is as wide as its text and the grid follows it, keeping its width, so the gauges
and resets never wrap; short of room, each line on the left stays on one row, cut with `…`, except the folder,
which keeps its full width. Every band gauge, `context` and `cache` included, has 20 cells (see Gauges), and the
weekly reset adds the date (`CN 13/12 15h00`). The terminal status line and the Codex footer keep 10
cells and leave the date out. The `cache` caption adds `· 5m` only when the cache lives 5 minutes.

The app gives the chat column a maximum width of its own, so even a wide window can leave the band under 130
columns, too narrow for the 20-cell grid beside the workspace. There every band gauge takes 10 cells by the terminal
line's rules (Quota, Context and Cache below); the labels and resets stay as they are. The threshold is
`WIDE_MIN_COLUMNS` in `hooks/register.tsx`.

Labels are in Vietnamese and the colours follow the Dracula palette.

## Gauges

**Quota.** Each of the 10 cells is 10%, and cell n lights once the percent passes `10n − 5`:
`ceil((percent − 5) / 10)` cells, so 66% lights seven, 95% still nine, and only 96–100% fills the bar; up to 5% lights
none (the percent still shows). The lit cells and the percent share the colour of the current level, ten steps from
yellow through orange to red:

| Level | Percent | Colour |
|---|---|---|
| 1 | 6–15% | `#ffe066` |
| 2 | 16–25% | `#ffd257` |
| 3 | 26–35% | `#ffc449` |
| 4 | 36–45% | `#ffb644` |
| 5 | 46–55% | `#ffa743` |
| 6 | 56–65% | `#ff9342` |
| 7 | 66–75% | `#ff7c3f` |
| 8 | 76–85% | `#ff663d` |
| 9 | 86–95% | `#ff503c` |
| 10 | 96–100% | `#ff3b3b` |

At 0–5% no cell lights and the percent is white (`#f8f8f2`); empty cells are `#44475a`. The cache gauge keeps its
own rule (below): it is a countdown, where an empty bar must mean cold and every cell lasts the same time.

**Desktop band, 5h, week and context.** 20 cells of 5%, and cell n lights once the percent reaches `5n`:
`floor(percent / 5)` cells, so 64% lights twelve, 65–69% thirteen, 70% fourteen, and 100% fills the bar; up to 4%
lights none. Their colour has twenty levels, one per cell, the ten above interpolated evenly (level 1 = `#ffe066`,
level 20 = `#ff3b3b`): the lit cells and the percent take the colour of the last lit cell, so colour and cells change
together at every 5% step.

`#ffe066 #ffd95f #ffd358 #ffcc51 #ffc54a #ffbf47 #ffb845 #ffb144 #ffaa43 #ffa243`
`#ff9842 #ff8e41 #ff8340 #ff793f #ff6e3e #ff643d #ff593c #ff4f3c #ff453b #ff3b3b`

![Quota gauge at each level, 10% per cell](docs/quota-levels.svg)

**Context.** The same 10-cell gauge, rule and colours as the quota, for the share of the context window the last
request filled, then its tokens over the window (`74K/200K`); `--` before the first response.

**Cache.** A 10-cell gauge (20 on the band, 3 minutes of 1h or 15 seconds of 5m each, the clock in the percent
column) that drains one cell per tenth of the lifetime left (6 minutes of 1h, 30 seconds of 5m), with a
`mm:ss` countdown in the same colour: red right after a send, stepping down through the quota colours, cyan in the
last tenth. The lifetime follows the clock: `1h`, `5m`, or `~5m` when the reply did not say which one it wrote.

| Cells | Left of 1h | Left of 5m | Colour |
|---|---|---|---|
| 10 | 60:00 → 54:01 | 5:00 → 4:31 | `#ff3b3b` |
| 9 | 54:00 → 48:01 | 4:30 → 4:01 | `#ff503c` |
| 8 | 48:00 → 42:01 | 4:00 → 3:31 | `#ff663d` |
| 7 | 42:00 → 36:01 | 3:30 → 3:01 | `#ff7c3f` |
| 6 | 36:00 → 30:01 | 3:00 → 2:31 | `#ff9342` |
| 5 | 30:00 → 24:01 | 2:30 → 2:01 | `#ffa743` |
| 4 | 24:00 → 18:01 | 2:00 → 1:31 | `#ffb644` |
| 3 | 18:00 → 12:01 | 1:30 → 1:01 | `#ffc449` |
| 2 | 12:00 → 6:01 | 1:00 → 0:31 | `#ffd257` |
| 1 | 6:00 → 0:01 | 0:30 → 0:01 | `#8be9fd` |

![Cache 1h gauge from a send until it goes cold](docs/cache-timeline.svg)

Expired: `▱▱▱▱▱▱▱▱▱▱ cold` (`cold` in bold `#7dcfff`); a request that wrote no cache shows `▱▱▱▱▱▱▱▱▱▱ cold không ghi`; no
request yet: `cache --`. Every main-thread request, a cache read included, starts the countdown over. The
column uses no emoji: terminals disagree on their width, which would shift the table.

The colours are the tones `q1`…`q10` in each file's palette (the cache uses `q2`…`q10` and `chill` for its last
tenth); `filledCells` / `usageTone` draw the quota and context, `cacheGauge` the cache.

## Terminal status line

`cli/statusline.cjs` draws the three lines above for terminal sessions. The title is the session name, else the
last `custom-title` record in the transcript, else the first prompt; the effort comes from `effort` in the JSON
Claude Code pipes in. The band itself is not drawn in a terminal, so the two never show together.
The cache countdown is read from the transcript: the send time of the last main-thread request and the lifetime
it wrote. The context comes from `context_window` in the JSON Claude Code pipes in (`used_percentage`,
`total_input_tokens`, `context_window_size`). Git, the Codex rollout and the title are recomputed every 30 s and kept in
`%TEMP%/cache-statusline-cli/<session>.json`, so a once-a-second run only redraws the countdown.

Each run also leaves Claude's quota in `%TEMP%/cache-statusline-cli/claude-limits.json` (the desktop band writes it
too), which is where the Codex footer reads its `claude` row. The app reports Claude's quota to the band only as of
the last response, and nothing between turns, so the band keeps its last reading, or this file's when newer, and
drops a window once its reset has passed.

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
**Custom status line**) and draws the three lines above: the Codex quota from Codex's own snapshot, Claude's quota
from the file the terminal status line and the desktop band leave in `%TEMP%/cache-statusline-cli/`, and the
thread's context and cache from its rollout (`rollout-<time>-<thread id>.jsonl`, the last `token_count` record,
re-read only when the file grows): `context` is `last_token_usage.total_tokens` over `model_context_window`, and the
cache counts 30 minutes from that record's `timestamp` (the end of the last response), on the same 10-cell gauge
as Claude's, so one cell per 3 minutes. A thread with no turn yet has no rollout and shows `--`.
A wide footer can put the lines side by side; a narrow one wraps them and keeps the columns.

- **Effort:** the snapshot has no documented effort field, so the footer looks for a key named like
  `reasoning`/`effort` holding a known level, and otherwise takes `model_reasoning_effort` from
  `~/.codex/config.toml`. Without that line in the config no `(effort)` shows.
- **Debug:** the last snapshot Codex sent is written to `%TEMP%/cache-statusline-cli/codex-state.json` at most every
  10 s, to check which fields it carries.
- Codex trims spaces inside text, so columns are built from nested rows whose `gap` is the space needed; the server
  must answer each read within a second, so git runs in the background and is reused for 30 s.

```
codex mcp add cache-statusline -- node <path>/codex/statusline-mcp.cjs
```

Then in Codex: turn on Custom status line in `/experimental`, restart, start a new conversation, and pick
cache-statusline under `/statusline` → Choose a status line provider. The same in `~/.codex/config.toml`:

```toml
model_reasoning_effort = "high"

[tui]
status_line_provider = { server = "cache-statusline", tool = "statusline" }

[features]
tui_extensions_statusline = true

[mcp_servers.cache-statusline]
command = "node"
args = ["<path>/codex/statusline-mcp.cjs"]
```

## Set up on another machine

All three pieces (desktop band, terminal status line, Codex footer) run from one working copy, so put the
repository at `~/.claude/mods/cache-statusline` rather than installing it from the marketplace (a marketplace
install lives in a versioned cache folder, which the two scripts below would have to point into).

1. **Check the tools.** `node --version` (any current LTS; checked with 24), `git --version`, `claude --version`
   (the status line's `refreshInterval` needs a recent build; checked with 2.1.334), `codex --version` (the custom
   footer needs a build with the Custom status line experiment; checked with 0.172.0, absent from 0.160.0).
2. **Get the folder.** `git clone https://github.com/chaugiakhang193/cache-statusline.git ~/.claude/mods/cache-statusline`
   (private: needs GitHub access on that machine), or copy the folder over. Below, `<dir>` is its absolute path
   with forward slashes, e.g. `C:/Users/<you>/.claude/mods/cache-statusline`.
3. **Desktop band.** In `~/.claude/settings.json`, add to the `env` block:
   `"CLAUDE_CODE_PLUGIN_DIRS": "~/.claude/mods/cache-statusline"`. Open a new session in the desktop app; the band
   sits above the prompt. `claude plugin validate <dir>` should pass; run it with the desktop app's own binary
   (`%APPDATA%\Claude\claude-code\<version>\...\claude.exe` on Windows), since an older `claude` on the PATH may lack
   types the band uses.
4. **Terminal status line.** In the same file, set (replacing any `statusLine` already there):
   ```json
   "statusLine": { "type": "command", "command": "node \"<dir>/cli/statusline.cjs\"", "padding": 0, "refreshInterval": 1 }
   ```
   Smoke test (PowerShell or bash): `'{}' | node <dir>/cli/statusline.cjs` prints a `│` line with the `claude`
   row and `cache --`, the folder on the second line, and the `codex` row once Codex has run on that machine. Then
   run `claude` in a terminal: the three lines shown at the top under the prompt and no band above it. The title fills
   in after the first prompt.
5. **Codex footer.** Register the server, then pick it in the TUI:
   ```
   codex mcp add cache-statusline -- node <dir>/codex/statusline-mcp.cjs
   ```
   In Codex: `/experimental` → turn on Custom status line → quit and reopen → start a conversation →
   `/statusline` → Choose a status line provider → cache-statusline. If the footer falls back to the built-in one,
   F2 shows why. Claude's quota on that footer appears once a `claude` session (terminal or desktop) has drawn.
   Add `model_reasoning_effort` to `~/.codex/config.toml` for the `(effort)` after the model.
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
