#!/usr/bin/env node
// Footer provider for the Codex CLI: a stdio MCP server speaking
// newline-delimited JSON-RPC. Codex reads the advertised `ui://` resource about
// once a second, passing the displayed thread's snapshot in
// `params._meta["com.openai/codex-statusline-state"]`, and draws the returned
// UI tree as up to three lines:
//
//   title · model (effort) │ claude ▰▰▰▰▰▰▰▱▱▱ … ▰▰▰▱▱▱▱▱▱▱ … │ ctx   ▰▱▱▱▱▱▱▱▱▱ 4%
//                          │        ▾  ▴       5h   ⇕       week │ phiên này
//   folder branch ±n ↑k    │ codex  ▰▰▱▱▱▱▱▱▱▱ … ▰▱▱▱▱▱▱▱▱▱ … │ cache ▰▰▰▰▰▰▰▰▱▱ 24:10
//
// The quota table is the account's (both tools); the "phiên này" block is the
// displayed Codex thread's own: its context window and prompt cache, both read
// from its rollout.
//
// Each read must answer within a second, so git runs in the background and its
// result is reused for GIT_MS. Claude's quota comes from the file the terminal
// status line (cli/statusline.cjs) leaves behind on each run.
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')

const URI = 'ui://cache-statusline/footer'
const TOOL = {
  name: 'statusline',
  title: 'cache-statusline',
  description: 'Show the thread, workspace and the Codex and Claude quotas in the Codex footer.',
  inputSchema: { type: 'object', properties: {} },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: URI }] } },
}

const GIT_MS = 30_000
// Cells of the quota and context gauges.
const QUOTA_CELLS = 10
// The thread name sits beside the table's first line, so it stays short.
const TITLE_MAX = 24
const FOLDER_MAX = 22
const BRANCH_MAX = 20
const COMMIT_MAX = 40
const DAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']
const CLAUDE_LIMITS_FILE = path.join(os.tmpdir(), 'cache-statusline-cli', 'claude-limits.json')
const SESSIONS_DIR = path.join(os.homedir(), '.codex', 'sessions')
const ROLLOUT_LOOKBACK_DAYS = 7
const ROLLOUT_TAIL_BYTES = 512 * 1024
// How long Codex keeps a thread's prompt cache, counted like Claude's from the
// last request: 30 minutes, so one gauge cell per 3 minutes.
const CODEX_CACHE_MS = 30 * 60_000
// A reset this close reads in yellow.
const SOON_MS = 15 * 60_000

// Dracula palette, the same tones as the desktop band and terminal status line.
const TONE = {
  title: '#f8f8f2',
  model: '#ff79c6',
  folder: '#bd93f9',
  branch: '#ff79c6',
  changes: '#ffb86c',
  clean: '#6272a4',
  ahead: '#f1fa8c',
  behind: '#8be9fd',
  ok: '#f8f8f2',
  warn: '#f1fa8c',
  bad: '#ff5555',
  track: '#44475a',
  label: '#6272a4',
  cold: '#7dcfff',
  // The cache gauge's last tenth (about to go cold); its other levels are q2..q10.
  chill: '#8be9fd',
  // Ten levels, one per gauge cell, yellow to red in even steps, for the quota
  // and context gauges.
  q1: '#ffe066',
  q2: '#ffd257',
  q3: '#ffc449',
  q4: '#ffb644',
  q5: '#ffa743',
  q6: '#ff9342',
  q7: '#ff7c3f',
  q8: '#ff663d',
  q9: '#ff503c',
  q10: '#ff3b3b',
  // The ⇕ where both rows' pace triangles share a cell.
  paceMark: '#f8f8f2',
  // The last commit's subject.
  commit: '#f8f8f2',
  // The quota rows' names.
  claude: '#d97757',
  codex: '#8be9fd',
}

const FIVE_HOUR_MS = 5 * 3_600_000
const WEEK_MS = 7 * 86_400_000
// Narrow glyphs, East Asian Width "N", one column in every terminal (U+25BC ▼
// and U+25B2 ▲ are "A" and take two where ambiguous width counts as wide):
// ▴ points up at the codex row, ▾ down at the claude row, each in its row's
// colour; ⇕, in neither, at both when the two windows stand on one cell.
const PACE_UP = '▴'
const PACE_DOWN = '▾'
const PACE_BOTH = '⇕'

// ---------- formatting ----------

function pad2(n) {
  return String(n).padStart(2, '0')
}

function minutesLeft(ms) {
  const mins = Math.max(0, Math.ceil(ms / 60_000))
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return h ? `${h}h${pad2(m)}` : `${m}p`
}

// "CN 15h00", "T2 14h58": the week label beside it already says what resets, as
// on the desktop band; it keeps the table's first line inside the footer.
function weekReset(atMs) {
  const d = new Date(atMs)
  return `${DAYS[d.getDay()]} ${d.getHours()}h${pad2(d.getMinutes())}`
}

function cut(text, max, isMiddle) {
  const chars = [...text]
  if (chars.length <= max) return text
  if (!isMiddle) return `${chars.slice(0, max - 1).join('')}…`
  const head = Math.ceil((max - 1) / 2)
  const tail = max - 1 - head
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`
}

// ---------- UI tree ----------

function text(content, color, isBold) {
  const props = { color }
  if (isBold) props.weight = 'bold'
  return { type: 'text', props, children: [content] }
}

const dim = content => text(content, TONE.label)
const RULE = dim('│')
const DOT = dim('·')

// Codex trims the spaces at both ends of every text leaf, so spacing between
// items comes from a row's `gap` (terminal columns), never from the text.
function row(gap, children) {
  return { type: 'row', props: { gap, wrap: 'nowrap' }, children: children.filter(Boolean) }
}

const LEVEL_TONES = [TONE.q1, TONE.q2, TONE.q3, TONE.q4, TONE.q5, TONE.q6, TONE.q7, TONE.q8, TONE.q9, TONE.q10]

// Each cell is 10%; cell n lights once the percent passes 10n − 5, so 66%
// lights 7, 95% still 9 and only 96–100% fills the bar. Up to 5% lights none.
function filledCells(percent) {
  return Math.min(QUOTA_CELLS, Math.max(0, Math.ceil((percent - 5) / 10)))
}

// The lit cells and the percent take the colour of the current level; 0% none.
function usageTone(percent) {
  const filled = filledCells(percent)
  return filled ? LEVEL_TONES[filled - 1] : TONE.ok
}

// The gauge cell where a window's time stands: what an even pace would have
// used by now, so lit cells past it are use ahead of that pace. Undefined when
// the reset is unknown or already passed.
function paceCell(resetsAtMs, windowMs, now) {
  if (!resetsAtMs || resetsAtMs <= now) return undefined
  const left = resetsAtMs - now
  const elapsed = left > windowMs ? 0 : 1 - left / windowMs
  return Math.min(QUOTA_CELLS - 1, Math.floor(elapsed * QUOTA_CELLS))
}

// A window whose reset has passed since its figures were taken has started
// over, so it reads as 0%. { percent, meta, isSoon, mark }, or null when the
// window is unknown; `isSoon`: the reset is under SOON_MS away; `mark`: the
// pace cell.
function windowData(usedPercent, resetsAtMs, now, describe, windowMs) {
  if (typeof usedPercent !== 'number') return null
  const isLive = !resetsAtMs || resetsAtMs > now
  const meta = !isLive ? 'đã reset' : resetsAtMs ? describe(resetsAtMs) : ''
  const isSoon = Boolean(resetsAtMs) && isLive && resetsAtMs - now < SOON_MS
  const mark = paceCell(resetsAtMs, windowMs, now)
  return { percent: isLive ? Math.round(usedPercent) : 0, meta, isSoon, mark }
}

// ---------- table ----------

// Terminal columns of a leaf, counted per grapheme so that combining marks
// and the parts of a joined emoji sequence add nothing. A grapheme drawn as an
// emoji picture (🔥 ✅ ⭐, or any character followed by U+FE0F) or a wide East
// Asian character takes two; the rest, Vietnamese letters and ▰▱│· included,
// one.
const GRAPHEMES = new Intl.Segmenter()
const WIDE =
  /\p{Emoji_Presentation}|️|[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u

function width(content) {
  let sum = 0
  for (const { segment } of GRAPHEMES.segment(content)) sum += WIDE.test(segment) ? 2 : 1
  return sum
}

const cell = (node, content) => ({ node, content })

// One quota row's cells in column order: name (in the row's colour), then per
// window gauge, percent, reset; null where there is nothing to draw. The
// window names sit on the triangle line between the rows, before the
// triangles.
function quotaCells(name, five, week) {
  const cells = [cell(text(name, TONE[name]), name)]
  for (const w of [five, week]) {
    if (!w) {
      cells.push(cell(dim('–'), '–'), null, null)
      continue
    }
    const tone = usageTone(w.percent)
    const filled = filledCells(w.percent)
    const gauge = row(0, [
      filled > 0 ? text('▰'.repeat(filled), tone) : null,
      filled < QUOTA_CELLS ? text('▱'.repeat(QUOTA_CELLS - filled), TONE.track) : null,
    ])
    cells.push(cell(gauge, '▰'.repeat(QUOTA_CELLS)), cell(text(`${w.percent}%`, tone), `${w.percent}%`))
    cells.push(w.meta ? cell(text(w.meta, w.isSoon ? TONE.warn : TONE.label), w.meta) : null)
  }
  return cells
}

const RULE_CELL = cell(RULE, '│')

// One window's cell on the triangle line: its name, then ▴ at the cell where
// codex's window time stands and ▾ at claude's, ⇕ where both stand on one
// cell. The name starts the gauge; while a triangle stands in its cells, the
// name slides left with the leftmost one, one space before it, past the
// gauge's start if need be, so the two keep one gap and the name never jumps.
// `offset`: columns from the gauge's start to the name, negative left of it.
// Codex trims the spaces in a leaf, so the gaps are rows' gaps.
function nameMarkCell(name, up, down) {
  const marks = []
  if (up !== undefined && up === down) marks.push({ text: PACE_BOTH, at: up, color: TONE.paceMark })
  else {
    if (up !== undefined) marks.push({ text: PACE_UP, at: up, color: TONE.codex })
    if (down !== undefined) marks.push({ text: PACE_DOWN, at: down, color: TONE.claude })
  }
  marks.sort((x, y) => x.at - y.at)
  const offset = marks.length ? Math.min(0, marks[0].at - 1 - name.length) : 0
  let node = dim(name)
  let content = name
  let end = offset + name.length
  const tail = marks.reduceRight((rest, m, i) => {
    const leaf = text(m.text, m.color)
    if (!rest) return leaf
    return row(marks[i + 1].at - m.at - 1, [leaf, rest])
  }, null)
  for (const m of marks) {
    content += ' '.repeat(m.at - end) + m.text
    end = m.at + 1
  }
  if (tail) node = row(marks[0].at - offset - name.length, [node, tail])
  return { ...cell(node, content), offset }
}

// The line between the codex and claude rows. Over each gauge, the window's
// name and the triangles where the two windows' time stands (Claude and Codex
// reset apart), so one line serves both rows within Codex's three footer
// lines; "phiên này" heading the session block between its two lines (a
// spanning cell, left out of the column widths).
function markCells(codex, claude) {
  const session = { ...cell(dim('phiên này'), 'phiên này'), span: true }
  return [
    null,
    nameMarkCell('5h', codex?.five?.mark, claude?.five?.mark),
    null,
    null,
    nameMarkCell('week', codex?.week?.mark, claude?.week?.mark),
    null,
    null,
    RULE_CELL,
    session,
  ]
}

// Spaces after each column, and the columns aligned right (the percents).
// Columns: name, 5h gauge/percent/reset, week gauge/percent/reset, rule, then
// the session block's label, gauge, value.
const COL_AFTER = [2, 1, 1, 3, 1, 1, 3, 1, 1, 1, 0]
const ALIGN_RIGHT = new Set([2, 5])

// Lines the quota rows up as a table. Codex has no column element and trims
// spaces inside leaves, so each node is followed by exactly the spaces that
// bring the next one to its column: nested rows, whose gap is the space after
// their first child. Returns per row { items: [{ node, after }], lead, end },
// `lead` being where the first node starts (the header row starts past the
// name column), `end` where the last one stops, and the table's width.
function layoutTable(rows) {
  const span = c => (c.offset ?? 0) + width(c.content)
  const widths = COL_AFTER.map((_, c) => Math.max(0, ...rows.map(r => (r[c] && !r[c].span ? span(r[c]) : 0))))
  // Where the last column with anything in it stops: empty trailing columns
  // (no cache file yet) leave no gap behind.
  let tableWidth = 0
  widths.reduce((x, w, c) => {
    if (w > 0) tableWidth = x + w
    return x + w + COL_AFTER[c]
  }, 0)
  const laid = rows.map(cells => {
    const items = []
    let x = 0
    let end = 0
    let lead = 0
    cells.forEach((c, i) => {
      if (c) {
        const w = width(c.content)
        const start = x + (c.offset ?? 0) + (ALIGN_RIGHT.has(i) ? widths[i] - w : 0)
        if (items.length) items[items.length - 1].after = start - end
        else lead = start
        items.push({ node: c.node, after: 0 })
        end = start + w
      }
      x += widths[i] + COL_AFTER[i]
    })
    return { items, lead, end }
  })
  return { laid, tableWidth }
}

// Joins the items into one line as a balanced tree of two-child rows, the gap
// of each row being the space after the last item of its left half; balanced
// keeps the tree well under Codex's depth limit of 16.
function chain(items) {
  if (items.length === 1) return items[0].node
  const mid = Math.ceil(items.length / 2)
  return row(items[mid - 1].after, [chain(items.slice(0, mid)), chain(items.slice(mid))])
}

// ---------- git (background) ----------

const gitCache = new Map()

function run(args, cwd) {
  return new Promise(resolve => {
    execFile('git', args, { cwd, timeout: 5_000, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : String(stdout).trim())
    })
  })
}

function splitPath(p) {
  return p.split(/[\\/]+/).filter(Boolean)
}

// Inside a repository: "<repo>/<sub/folder>"; elsewhere the folder's own name.
function folderLabel(cwd, root) {
  const cwdParts = splitPath(cwd)
  const fallback = cwdParts[cwdParts.length - 1] ?? cwd
  if (!root) return fallback
  const rootParts = splitPath(root)
  const isInside = rootParts.every((seg, i) => cwdParts[i]?.toLowerCase() === seg.toLowerCase())
  if (!isInside) return fallback
  return [rootParts[rootParts.length - 1] ?? fallback, ...cwdParts.slice(rootParts.length)].join('/')
}

async function readGit(cwd) {
  const root = await run(['rev-parse', '--show-toplevel'], cwd)
  const info = { folder: cut(folderLabel(cwd, root), FOLDER_MAX, true), root }
  if (!root) return info
  let branch = await run(['rev-parse', '--abbrev-ref', 'HEAD'], root)
  if (branch === 'HEAD') branch = await run(['rev-parse', '--short', 'HEAD'], root)
  // A repository with no commit yet has no HEAD to name.
  if (!branch) branch = await run(['symbolic-ref', '--short', 'HEAD'], root)
  info.branch = cut(branch || '?', BRANCH_MAX, true)
  const status = await run(['status', '--porcelain'], root)
  if (status !== null) info.changes = status ? status.split('\n').length : 0
  const counts = await run(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], root)
  if (counts === null) {
    info.hasUpstream = false
  } else {
    const [behind = 0, ahead = 0] = counts.split(/\s+/).map(Number)
    Object.assign(info, { hasUpstream: true, ahead, behind })
  }
  const commit = await run(['log', '-1', '--format=%h%n%ct%n%s'], root)
  if (commit) {
    const [hash, time, subject] = commit.split('\n')
    if (hash && subject) info.commit = { hash, at: Number(time) * 1000, subject }
  }
  return info
}

function ageText(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}p trước`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h trước` : `${Math.floor(hours / 24)} ngày trước`
}

// "84e508f · 5p trước · subject", the subject cut so the whole stays within
// COMMIT_MAX; null with no commit.
function commitPart(commit, now) {
  if (!commit) return null
  const age = ageText(now - commit.at)
  const room = COMMIT_MAX - commit.hash.length - age.length - 6
  return row(1, [dim(commit.hash), DOT, dim(age), DOT, text(cut(commit.subject, room, false), TONE.commit)])
}

// The last result for this folder, refreshed in the background once stale.
function gitInfo(cwd, now) {
  let entry = gitCache.get(cwd)
  if (!entry) {
    entry = { at: 0, info: { folder: cut(folderLabel(cwd, null), FOLDER_MAX, true) }, isRunning: false }
    gitCache.set(cwd, entry)
  }
  if (!entry.isRunning && now - entry.at > GIT_MS) {
    entry.isRunning = true
    readGit(cwd)
      .then(info => {
        entry.info = info
      })
      .catch(() => {})
      .finally(() => {
        entry.at = Date.now()
        entry.isRunning = false
      })
  }
  return entry.info
}

function workspacePart(info) {
  const parts = [text(info.folder, TONE.folder, true)]
  if (info.branch) {
    parts.push(text(info.branch, TONE.branch))
    if (typeof info.changes === 'number') {
      parts.push(info.changes > 0 ? text(`±${info.changes} file`, TONE.changes) : text('sạch', TONE.clean))
    }
    if (info.hasUpstream === false) parts.push(dim('chưa có upstream'))
    if (info.hasUpstream) {
      if (!info.ahead && !info.behind) parts.push(text('= remote', TONE.clean))
      if (info.ahead) parts.push(text(`↑${info.ahead} chưa push`, TONE.ahead))
      if (info.behind) parts.push(text(`↓${info.behind}`, TONE.behind))
    }
  }
  // Read and found no repository (`root` stays undefined until the first read):
  // says so outright, so a missing branch never reads as the footer failing.
  if (info.root === null) parts.push(dim('không git'))
  return row(1, parts)
}

// ---------- quotas ----------

const fiveMeta = now => at => `còn ${minutesLeft(at - now)}`

// Codex's own quota, as the snapshot hands it; cells, or null.
function codexWindows(account, now) {
  const limits = account?.rate_limits ?? []
  const own = limits.find(l => l.limit_id === 'codex') ?? limits[0]
  if (!own) return null
  const five = own.primary_limit
  const week = own.secondary_limit
  const f = windowData(five?.used_percent, five?.resets_at && five.resets_at * 1000, now, fiveMeta(now), FIVE_HOUR_MS)
  const w = windowData(week?.used_percent, week?.resets_at && week.resets_at * 1000, now, weekReset, WEEK_MS)
  return f || w ? { five: f, week: w } : null
}

// Codex's own quota, as the server last sent it, shared with the Claude
// terminal line and band: they otherwise read it from the newest rollout,
// which lags while Codex has no turn to write one (a fresh thread, quota used
// elsewhere). Written only when it changes, so `at` is when this value came;
// to a temp name and renamed, so a reader never sees half a file.
const CODEX_LIMITS_FILE = path.join(os.tmpdir(), 'cache-statusline-cli', 'codex-limits.json')
let sharedCodex = null

function shareCodexLimits(account, now) {
  const limits = account?.rate_limits ?? []
  const own = limits.find(l => l.limit_id === 'codex') ?? limits[0]
  if (!own) return
  const pick = w => (w ? { used_percent: w.used_percent, resets_at: w.resets_at } : null)
  const body = JSON.stringify({ primary: pick(own.primary_limit), secondary: pick(own.secondary_limit) })
  if (body === sharedCodex) return
  try {
    fs.mkdirSync(path.dirname(CODEX_LIMITS_FILE), { recursive: true })
    const tmp = CODEX_LIMITS_FILE + '.tmp'
    fs.writeFileSync(tmp, `{"at":${now},"rate_limits":${body}}`)
    fs.renameSync(tmp, CODEX_LIMITS_FILE)
    sharedCodex = body
  } catch {}
}

// Claude's quota from the file a Claude session left; cells, or null.
function claudeWindows(now) {
  let saved
  try {
    saved = JSON.parse(fs.readFileSync(CLAUDE_LIMITS_FILE, 'utf8'))
  } catch {
    return null
  }
  const five = saved?.rate_limits?.five_hour
  const week = saved?.rate_limits?.seven_day
  const f = windowData(five?.used_percentage, five?.resets_at && five.resets_at * 1000, now, fiveMeta(now), FIVE_HOUR_MS)
  const w = windowData(week?.used_percentage, week?.resets_at && week.resets_at * 1000, now, weekReset, WEEK_MS)
  return f || w ? { five: f, week: w } : null
}

// ---------- context ----------

// The rollout of a thread: rollout-<time>-<thread id>.jsonl under
// sessions/YYYY/MM/DD. A thread with no turn yet has none. Found paths are
// kept, since the thread's file never moves.
const rolloutPaths = new Map()

function findRollout(threadId, now) {
  const known = rolloutPaths.get(threadId)
  if (known) return known
  const suffix = `-${threadId}.jsonl`
  for (let offset = 0; offset < ROLLOUT_LOOKBACK_DAYS; offset++) {
    const day = new Date(now - offset * 86_400_000)
    const dir = path.join(SESSIONS_DIR, String(day.getFullYear()), pad2(day.getMonth() + 1), pad2(day.getDate()))
    let names
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    const name = names.find(n => n.startsWith('rollout-') && n.endsWith(suffix))
    if (name) {
      const file = path.join(dir, name)
      rolloutPaths.set(threadId, file)
      return file
    }
  }
  return null
}

// The last token_count record's figures: tokens the last turn took (input,
// cached included, plus output) over the model's window, and when it came
// (the end of the last response, where the cache countdown starts).
function lastContext(text) {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"') || !lines[i].includes('model_context_window')) continue
    try {
      const record = JSON.parse(lines[i])
      const info = record?.payload?.info
      const tokens = info?.last_token_usage?.total_tokens
      const window = info?.model_context_window
      const at = Date.parse(record?.timestamp)
      if (typeof tokens === 'number' && typeof window === 'number' && window > 0) return { tokens, window, at }
    } catch {}
  }
  return null
}

// The thread's context, re-read only when its rollout grew; null when the
// thread has no rollout or no token record yet.
let contextCache = { file: null, size: -1, value: null }

function threadContext(threadId, now) {
  if (!threadId) return null
  const file = findRollout(threadId, now)
  if (!file) return null
  let size
  try {
    size = fs.statSync(file).size
  } catch {
    return null
  }
  if (contextCache.file === file && contextCache.size === size) return contextCache.value
  let value = null
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const length = Math.min(size, ROLLOUT_TAIL_BYTES)
      const buf = Buffer.alloc(length)
      fs.readSync(fd, buf, 0, length, size - length)
      value = lastContext(buf.toString('utf8'))
    } finally {
      fs.closeSync(fd)
    }
  } catch {}
  contextCache = { file, size, value }
  return value
}

// "47:05", or "1:00:00" from an hour up.
function clockLeft(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  return h ? `${h}:${pad2(m)}:${pad2(sec)}` : `${m}:${pad2(sec)}`
}

// The cache drains like Claude's: ten cells, one per tenth of the 30 minutes
// left, red right after a response, down through the quota colours to cyan in
// the last tenth; the clock takes the same colour. Cold: an empty gauge.
const CACHE_TONES = [TONE.chill, TONE.q2, TONE.q3, TONE.q4, TONE.q5, TONE.q6, TONE.q7, TONE.q8, TONE.q9, TONE.q10]

function cacheCells(at, now) {
  const left = Number.isFinite(at) ? at + CODEX_CACHE_MS - now : 0
  if (left <= 0) {
    return [cell(text('▱'.repeat(QUOTA_CELLS), TONE.track), '▱'.repeat(QUOTA_CELLS)), cell(text('cold', TONE.cold, true), 'cold')]
  }
  const filled = Math.min(QUOTA_CELLS, Math.max(1, Math.ceil((left / CODEX_CACHE_MS) * QUOTA_CELLS)))
  const tone = CACHE_TONES[filled - 1]
  const gauge = row(0, [
    text('▰'.repeat(filled), tone),
    filled < QUOTA_CELLS ? text('▱'.repeat(QUOTA_CELLS - filled), TONE.track) : null,
  ])
  const clock = clockLeft(left)
  return [cell(gauge, '▰'.repeat(QUOTA_CELLS)), cell(text(clock, tone, true), clock)]
}

// The session block's two lines: "ctx ▰▱▱▱▱▱▱▱▱▱ 4%" and "cache ▰▰▰▰▰▰▰▰▱▱ 24:10";
// "--" before the thread's first turn.
function sessionLines(ctx, now) {
  const label = name => cell(dim(name), name)
  if (!ctx) return [[label('context'), label('--'), null], [label('cache'), label('--'), null]]
  const percent = Math.round((ctx.tokens / ctx.window) * 100)
  const tone = usageTone(percent)
  const filled = filledCells(percent)
  const gauge = row(0, [
    filled > 0 ? text('▰'.repeat(filled), tone) : null,
    filled < QUOTA_CELLS ? text('▱'.repeat(QUOTA_CELLS - filled), TONE.track) : null,
  ])
  return [
    [label('context'), cell(gauge, '▰'.repeat(QUOTA_CELLS)), cell(text(`${percent}%`, tone), `${percent}%`)],
    [label('cache'), ...cacheCells(ctx.at, now)],
  ]
}

// ---------- effort ----------

const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const EFFORT_KEY = /reasoning|effort/i

// The thread's reasoning effort as the snapshot carries it: the first string
// under a key named like reasoning/effort that is a known level, searched a few
// levels deep since the field's place in the snapshot is not documented.
function snapshotEffort(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 4) return null
  for (const [key, value] of Object.entries(node)) {
    if (EFFORT_KEY.test(key) && typeof value === 'string' && EFFORTS.has(value.toLowerCase())) return value
    if (EFFORT_KEY.test(key) && value && typeof value.level === 'string') return value.level
  }
  for (const value of Object.values(node)) {
    const found = snapshotEffort(value, depth + 1)
    if (found) return found
  }
  return null
}

// Fallback: the default level in ~/.codex/config.toml, re-read at most every
// CONFIG_MS. A thread whose level was changed with /model differs from it,
// which is why the snapshot is asked first.
const CODEX_CONFIG = path.join(os.homedir(), '.codex', 'config.toml')
const CONFIG_MS = 10_000
let configEffort = { at: 0, value: null }

function defaultEffort(now) {
  if (now - configEffort.at > CONFIG_MS) {
    let value = null
    try {
      const m = fs.readFileSync(CODEX_CONFIG, 'utf8').match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)
      value = m ? m[1] : null
    } catch {}
    configEffort = { at: now, value }
  }
  return configEffort.value
}

// The last snapshot, for checking which fields Codex sends; written at most
// every DUMP_MS.
const STATE_DUMP_FILE = path.join(os.tmpdir(), 'cache-statusline-cli', 'codex-state.json')
const DUMP_MS = 10_000
let dumpedAt = 0

function dumpState(state, now) {
  if (now - dumpedAt < DUMP_MS) return
  dumpedAt = now
  try {
    fs.mkdirSync(path.dirname(STATE_DUMP_FILE), { recursive: true })
    fs.writeFileSync(STATE_DUMP_FILE, JSON.stringify(state, null, 2))
  } catch {}
}

// ---------- render ----------

// Columns a UI tree takes: its leaves plus the gaps between a row's children.
function treeWidth(node) {
  if (!node) return 0
  if (node.type === 'text') return width(String(node.children?.[0] ?? '').trim())
  const kids = (node.children ?? []).filter(Boolean)
  return kids.reduce((sum, k) => sum + treeWidth(k), 0) + (node.props?.gap ?? 0) * Math.max(0, kids.length - 1)
}

// Three lines, the thread and workspace first, then the quota table under its
// header row and the thread's own block after a rule:
//   Đánh giá tốc độ giảm cân · GPT-6.2-Sol (high) │         5h                        week                    │ phiên này
//   my-project main sạch                          │ claude  ▰▱▱▱▱▱▱▱▱▱ 11% còn 1h07   ▰▰▰▰▰▱▱▱▱▱ 48% CN 15h   │ ctx   ▰▱▱▱▱▱▱▱▱▱ 4%
//                                                 │ codex   ▱▱▱▱▱▱▱▱▱▱  1% còn 4h40   ▰▱▱▱▱▱▱▱▱▱  7% T2 14h58 │ cache ▰▰▰▰▰▰▰▰▱▱ 24:10
// The left parts are padded to one width so the rules and the table line up.
// Each line is one unbreakable row and the root wraps between them, so the
// table holds its columns whenever the footer is too narrow for both side by
// side; a wider footer shows them on one line.
function render(state) {
  const now = Date.now()
  dumpState(state, now)
  const thread = state?.thread ?? {}

  const head = []
  if (thread.name) head.push(text(cut(thread.name, TITLE_MAX, false), TONE.title, true))
  const model = thread.model?.display_name || thread.model?.id
  if (model) {
    if (head.length) head.push(DOT)
    head.push(text(model, TONE.model))
    const effort = snapshotEffort(thread) || defaultEffort(now)
    if (effort) head.push(dim(`(${effort})`))
  }
  const cwd = thread.workspace?.cwd
  const git = cwd ? gitInfo(cwd, now) : null
  const info = [head.length ? row(1, head) : null, git ? workspacePart(git) : null].filter(Boolean)

  const claude = claudeWindows(now)
  const codex = codexWindows(state?.account, now)
  shareCodexLimits(state?.account, now)
  // Codex's own quota on top, Claude's under it; the session block's two
  // lines sit beside the two rows. A missing quota row keeps its columns empty.
  const [ctxLine, cacheLine] = sessionLines(threadContext(thread.id, now), now)
  const empty = Array(7).fill(null)
  // Codex shows at most three footer lines and cuts the rest, so both rows'
  // triangles share the line between them.
  const { laid } = layoutTable([
    [...(codex ? quotaCells('codex', codex.five, codex.week) : empty), RULE_CELL, ...ctxLine],
    markCells(codex, claude),
    [...(claude ? quotaCells('claude', claude.five, claude.week) : empty), RULE_CELL, ...cacheLine],
  ])
  // The head beside the codex row, the last commit beside the triangle line,
  // the workspace beside the claude row.
  const left = [info[0], commitPart(git?.commit, now), info[1]]
  const leftWidth = Math.max(0, ...left.map(treeWidth))
  const lines = laid.map(({ items, lead }, i) => {
    // An empty leaf carries the lead, since Codex trims spaces inside leaves.
    if (leftWidth === 0) return lead ? chain([{ node: text('', TONE.label), after: lead }, ...items]) : chain(items)
    // A line with no left part gets a leaf of braille blanks (U+2800) as wide
    // as the left column: Codex drops an empty leaf and trims whitespace, even
    // no-break spaces, but keeps this blank character, so the rule stays put.
    const node = left[i] ?? text('⠀'.repeat(leftWidth), TONE.label)
    return chain([{ node, after: leftWidth - treeWidth(node) + 1 }, { node: RULE, after: 1 + lead }, ...items])
  })
  return { type: 'row', props: { gap: 4, wrap: 'wrap' }, children: lines }
}

// ---------- MCP ----------

function respond(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'cache-statusline', version: '0.1.0' },
      }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: [TOOL] }
    case 'tools/call':
      if (params?.name !== TOOL.name) throw invalid('Unknown tool name')
      return { content: [{ type: 'text', text: `The statusline resource is ${URI}.` }] }
    case 'resources/list':
      return { resources: [{ name: 'footer', uri: URI, mimeType: 'application/json' }] }
    case 'resources/templates/list':
      return { resourceTemplates: [] }
    case 'resources/read': {
      if (params?.uri !== URI) throw invalid('Unknown resource URI')
      const state = params?._meta?.['com.openai/codex-statusline-state'] ?? {}
      return { contents: [{ uri: URI, mimeType: 'application/json', text: JSON.stringify(render(state)) }] }
    }
    default: {
      const error = new Error('Method not found')
      error.code = -32601
      throw error
    }
  }
}

function invalid(message) {
  const error = new Error(message)
  error.code = -32602
  return error
}

function handle(line) {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }
  }
  if (!request || typeof request.method !== 'string') {
    return { jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32600, message: 'Invalid request' } }
  }
  // A notification gets no reply.
  if (!('id' in request)) return null
  try {
    return { jsonrpc: '2.0', id: request.id, result: respond(request.method, request.params) }
  } catch (error) {
    return { jsonrpc: '2.0', id: request.id, error: { code: error.code ?? -32603, message: error.message } }
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let newline
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (!line) continue
    const reply = handle(line)
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`)
  }
})
process.stdin.on('end', () => process.exit(0))
