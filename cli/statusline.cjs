#!/usr/bin/env node
// Terminal status line laid like the Codex footer:
//                          │      5h  ▾             week   ▾      │ phiên này
//   title · model (effort) │ claude ▰▰▰▰▰▰▰▱▱▱ … ▰▰▰▱▱▱▱▱▱▱ … │ context ▰▰▰▰▱▱▱▱▱▱ 37% 74K/200K
//                          │        5h    ▾          week ▾      │
//   folder branch ±n ↑k    │ codex  ▰▰▱▱▱▱▱▱▱▱ … ▰▱▱▱▱▱▱▱▱▱ … │ cache   ▰▰▰▰▰▰▰▰▰▰ 59:00 1h
//
// The quota table is the account's (both tools); the "phiên này" block is this
// Claude session's own: its context window and its prompt cache.
//
// Claude Code runs this on every event and, with `refreshInterval: 1`, once a
// second; the JSON it pipes in carries the cwd, session name, transcript path
// and rate limits. Slow parts (git, the Codex rollout, the title) are kept in a
// small state file and recomputed every SLOW_MS, so a once-a-second run only
// redraws the cache countdown.
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const SLOW_MS = 30_000
const TTL_MS = { '5m': 5 * 60_000, '1h': 60 * 60_000 }
const DAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']
// Cells of the quota and the cache gauges.
const QUOTA_CELLS = 10
const BAR_CELLS = 10
const BRANCH_MAX = 20
// The title shares the left column with the workspace, so it stays short.
const TITLE_MAX = 24
const TRANSCRIPT_TAIL_BYTES = 512 * 1024
const CODEX_TAIL_BYTES = 512 * 1024
const CODEX_LOOKBACK_DAYS = 7
const STATE_DIR = path.join(os.tmpdir(), 'cache-statusline-cli')

// Dracula palette, the same tones as the desktop band.
const TONE = {
  title: '#f8f8f2',
  folder: '#bd93f9',
  folderParent: '#8a6fc0',
  branch: '#ff79c6',
  changes: '#ffb86c',
  clean: '#6272a4',
  ahead: '#f1fa8c',
  behind: '#8be9fd',
  ok: '#f8f8f2',
  warn: '#f1fa8c',
  bad: '#ff5555',
  muted: '#6272a4',
  warm: '#ff9e64',
  cooling: '#f1fa8c',
  cold: '#7dcfff',
  track: '#44475a',
  label: '#6272a4',
  divider: '#6272a4',
  // The cache gauge's last tenth (about to go cold); its other levels are q2..q10.
  chill: '#8be9fd',
  // Ten levels, one per gauge cell, yellow to red in even steps; the quota
  // gauge uses all ten, the cache gauge q2..q10 and chill.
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
  // The pace triangles over the quota rows.
  paceMark: '#f8f8f2',
  // The last commit's subject.
  commit: '#f8f8f2',
  // The quota rows' names.
  claude: '#d97757',
  codex: '#8be9fd',
}

const FIVE_HOUR_MS = 5 * 3_600_000
const WEEK_MS = 7 * 86_400_000
// A narrow glyph, East Asian Width "N", one column in every terminal (U+25BC ▼
// is "A" and takes two where ambiguous width counts as wide); it points down
// at the row under it.
const PACE_GLYPH = '▾'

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

// "47:05", or "1:00:00" from an hour up.
function clockLeft(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`
}

function weekReset(atMs) {
  const d = new Date(atMs)
  return `${DAYS[d.getDay()]} ${d.getHours()}h${pad2(d.getMinutes())}`
}

const LEVEL_TONES = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10']

// Each cell is 10%; cell n lights once the percent passes 10n − 5, so 66%
// lights 7, 95% still 9 and only 96–100% fills the bar. Up to 5% lights none.
function filledCells(percent) {
  return Math.min(QUOTA_CELLS, Math.max(0, Math.ceil((percent - 5) / 10)))
}

// The lit cells and the percent take the colour of the current level; 0% none.
function usageTone(percent) {
  const filled = filledCells(percent)
  return filled ? LEVEL_TONES[filled - 1] : 'ok'
}

// A reset this close reads in yellow.
const SOON_MS = 15 * 60_000

function metaTone(resetsAtMs, now) {
  return resetsAtMs > now && resetsAtMs - now < SOON_MS ? 'warn' : undefined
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

// A short gauge before the number: filled cells in the usage tone, the rest dim.
function usagePieces(percent) {
  const tone = usageTone(percent)
  const filled = filledCells(percent)
  const pieces = []
  if (filled > 0) pieces.push({ text: '▰'.repeat(filled), tone })
  if (filled < QUOTA_CELLS) pieces.push({ text: '▱'.repeat(QUOTA_CELLS - filled), tone: 'track', tight: filled > 0 })
  pieces.push({ text: `${percent}%`, tone })
  return pieces
}

// Cuts the middle so both the start (repo name) and the end (current folder,
// branch suffix) stay readable.
function middleCut(text, max) {
  const chars = [...text]
  if (chars.length <= max) return text
  const head = Math.ceil((max - 1) / 2)
  const tail = max - 1 - head
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`
}

function endCut(text, max) {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

// ---------- workspace (git) ----------

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 3_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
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
  const repoName = rootParts[rootParts.length - 1] ?? fallback
  return [repoName, ...cwdParts.slice(rootParts.length)].join('/')
}

function startsWithPath(parts, prefix) {
  return prefix.length <= parts.length && prefix.every((seg, i) => parts[i]?.toLowerCase() === seg.toLowerCase())
}

// The folder column. Inside the repository: "<repo>/<sub/folder>". A
// repository below the session folder: "<session folder>/<path to it>"; one
// elsewhere: "<its parent>/<repo>". The leading part takes a darker purple so
// the repository's name stands out.
function folderPieces(cwd, root) {
  const cwdParts = splitPath(cwd)
  const rootParts = root ? splitPath(root) : []
  if (!root || startsWithPath(cwdParts, rootParts)) {
    return [{ text: folderLabel(cwd, root), tone: 'folder' }]
  }
  const isBelow = cwdParts.length > 0 && startsWithPath(rootParts, cwdParts)
  const prefix = isBelow ? cwdParts[cwdParts.length - 1] : rootParts[rootParts.length - 2]
  const rest = isBelow ? rootParts.slice(cwdParts.length).join('/') : (rootParts[rootParts.length - 1] ?? root)
  if (!prefix) return [{ text: rest, tone: 'folder' }]
  const head = `${prefix}/`
  return [
    { text: head, tone: 'folderParent' },
    { text: rest, tone: 'folder', tight: true },
  ]
}

function workspaceParts(cwd, activeRoot) {
  let root = null
  try {
    root = git(['rev-parse', '--show-toplevel'], activeRoot || cwd)
  } catch {}

  const parts = [{ label: 'folder', pieces: folderPieces(cwd, root) }]
  // Says so outright, so a missing branch never reads as the line failing.
  if (!root) return [...parts, { label: 'branch', pieces: [{ text: 'không git', tone: 'muted', isPlain: true }] }]

  let branch = '?'
  try {
    branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], root)
    if (branch === 'HEAD') branch = git(['rev-parse', '--short', 'HEAD'], root)
  } catch {
    // A repository with no commit yet has no HEAD to name.
    try {
      branch = git(['symbolic-ref', '--short', 'HEAD'], root)
    } catch {}
  }
  const pieces = [{ text: middleCut(branch, BRANCH_MAX), tone: 'branch' }]

  try {
    const status = git(['status', '--porcelain'], root)
    const count = status ? status.split('\n').length : 0
    pieces.push(count > 0 ? { text: `±${count} file`, tone: 'changes' } : { text: 'sạch', tone: 'clean' })
  } catch {}

  // Commits not yet pushed (↑) and not yet pulled (↓), against the upstream as
  // of the last fetch. No upstream: the branch exists only locally.
  try {
    const out = git(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], root)
    const [behind = 0, ahead = 0] = out.split(/\s+/).map(Number)
    if (ahead === 0 && behind === 0) pieces.push({ text: '= remote', tone: 'clean' })
    if (ahead > 0) pieces.push({ text: `↑${ahead} chưa push`, tone: 'ahead' })
    if (behind > 0) pieces.push({ text: `↓${behind}`, tone: 'behind' })
  } catch {
    pieces.push({ text: 'chưa có upstream', tone: 'muted' })
  }

  parts.push({ label: 'branch', pieces })
  return parts
}

// The last commit: short hash, when (ms) and subject; null when the folder is
// not in a repository or the repository has no commit yet.
function lastCommit(cwd, activeRoot) {
  try {
    const [hash, time, subject] = git(['log', '-1', '--format=%h%n%ct%n%s'], activeRoot || cwd).split('\n')
    return hash && subject ? { hash, at: Number(time) * 1000, subject } : null
  } catch {
    return null
  }
}

function ageText(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}p trước`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h trước` : `${Math.floor(hours / 24)} ngày trước`
}

const COMMIT_MAX = 40

// The commit for the left column, { plain, colored } or null: "84e508f · 5p
// trước" in grey and the subject (cut) as two lines, or on one line when the
// table has only one free line beside it.
function commitLines(commit, now, isOneLine) {
  if (!commit) return [null, null]
  const head = `${commit.hash} · ${ageText(now - commit.at)}`
  const subject = endCut(commit.subject, isOneLine ? COMMIT_MAX - [...head].length - 3 : COMMIT_MAX)
  const headLine = { plain: head, colored: fg(TONE.label) + head + RESET }
  const subjectLine = { plain: subject, colored: fg(TONE.commit) + subject + RESET }
  if (!isOneLine) return [headLine, subjectLine]
  const dot = ' · '
  return [{ plain: head + dot + subject, colored: headLine.colored + fg(TONE.divider) + dot + RESET + subjectLine.colored }, null]
}

// ---------- files ----------

// The last `bytes` of a file, starting at a line boundary.
function readTail(file, size, bytes) {
  const offset = Math.max(0, size - bytes)
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(size - offset)
    fs.readSync(fd, buf, 0, buf.length, offset)
    const text = buf.toString('utf8')
    return offset > 0 ? text.slice(text.indexOf('\n') + 1) : text
  } finally {
    fs.closeSync(fd)
  }
}

function parseLines(text) {
  const out = []
  for (const raw of text.split('\n')) {
    if (!raw) continue
    try {
      out.push(JSON.parse(raw))
    } catch {
      // A record still being written; the next run reads it whole.
    }
  }
  return out
}

// ---------- active repository ----------

// Path arguments of the file tools (Read, Edit, Write, NotebookEdit, Grep,
// Glob). Shell commands are not parsed: guessing paths from them misleads.
const FILE_KEYS = ['file_path', 'notebook_path']
const DIR_KEYS = ['path']
// New folders resolved per run, so a burst of reads never stalls the line.
const ACTIVE_LOOKUPS_MAX = 8
// Folder → repository root lookups kept between runs; cleared past this size.
const ROOTS_CACHE_MAX = 300

// The folders one tool call names; relative paths are taken from the session folder.
function toolDirs(input, cwd) {
  if (!input || typeof input !== 'object') return []
  const dirs = []
  for (const key of [...FILE_KEYS, ...DIR_KEYS]) {
    const raw = input[key]
    if (typeof raw !== 'string' || !raw.trim()) continue
    const p = path.resolve(cwd, raw.trim())
    dirs.push(FILE_KEYS.includes(key) ? path.dirname(p) : p)
  }
  return dirs
}

function repoRootOf(dir, roots, budget) {
  const key = dir.toLowerCase()
  if (key in roots) return roots[key]
  if (budget.left <= 0) return null
  budget.left--
  let root = null
  try {
    if (fs.statSync(dir).isDirectory()) root = git(['rev-parse', '--show-toplevel'], dir)
  } catch {}
  roots[key] = root
  return root
}

// The repository the main thread's file tools reached into last, read from
// the transcript tail; null when none of them did. Paths outside any
// repository (downloads, temp files) are skipped.
function lastToolRepo(transcript, size, cwd, roots) {
  const entries = parseLines(readTail(transcript, size, TRANSCRIPT_TAIL_BYTES))
  const budget = { left: ACTIVE_LOOKUPS_MAX }
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.type !== 'assistant' || e.isSidechain || !Array.isArray(e.message?.content)) continue
    const uses = e.message.content.filter(b => b && b.type === 'tool_use')
    for (let j = uses.length - 1; j >= 0; j--) {
      const dirs = toolDirs(uses[j].input, cwd)
      for (let k = dirs.length - 1; k >= 0; k--) {
        const root = repoRootOf(dirs[k], roots, budget)
        if (root) return root
      }
    }
  }
  return null
}

// ---------- title ----------

function promptText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const block = content.find(b => b && b.type === 'text' && typeof b.text === 'string')
  return block ? block.text : ''
}

// The name the session was given (by the app or a rename); otherwise its
// first real prompt.
function sessionTitle(input, transcript) {
  if (typeof input.session_name === 'string' && input.session_name.trim()) return input.session_name.trim()
  if (!transcript) return null
  let text
  try {
    text = fs.readFileSync(transcript, 'utf8')
  } catch {
    return null
  }
  const titles = [...text.matchAll(/"type":"custom-title","customTitle":("(?:[^"\\]|\\.)*")/g)]
  if (titles.length > 0) {
    try {
      return JSON.parse(titles[titles.length - 1][1])
    } catch {}
  }
  for (const raw of text.split('\n')) {
    if (!raw.includes('"type":"user"')) continue
    let entry
    try {
      entry = JSON.parse(raw)
    } catch {
      continue
    }
    if (entry.type !== 'user' || entry.isSidechain || entry.isMeta) continue
    const prompt = promptText(entry.message?.content).trim()
    // Command wrappers and injected context start with a tag.
    if (prompt && !prompt.startsWith('<')) return prompt.replace(/\s+/g, ' ')
  }
  return null
}

// ---------- cache ----------

// When the last main-thread request was sent and which cache lifetime it
// wrote. The lifetime counts from the request's start, so the send time is
// taken from the request record before the reply, or else from the entry the
// reply answers.
function lastCacheState(transcript) {
  let stat
  try {
    stat = fs.statSync(transcript)
  } catch {
    return null
  }
  const entries = parseLines(readTail(transcript, stat.size, TRANSCRIPT_TAIL_BYTES))

  let replyIndex = -1
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.type === 'assistant' && !e.isSidechain && e.message?.usage && e.message.model !== '<synthetic>') {
      replyIndex = i
      break
    }
  }
  if (replyIndex < 0) return null

  const reply = entries[replyIndex]
  const messageId = reply.message.id
  let first = replyIndex
  while (first > 0 && entries[first - 1].type === 'assistant' && entries[first - 1].message?.id === messageId) first--

  let sentAt = Date.parse(reply.timestamp)
  for (let i = first - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.type === 'api-request' || (e.type === 'user' && !e.isSidechain)) {
      const at = Date.parse(e.timestamp)
      if (isFinite(at)) sentAt = at
      break
    }
    if (e.type === 'assistant') break
  }

  const usage = reply.message.usage
  const created = usage.cache_creation || {}
  const isEmpty = !(usage.cache_creation_input_tokens > 0) && !(usage.cache_read_input_tokens > 0)
  let ttl = null
  if ((created.ephemeral_1h_input_tokens ?? 0) > 0) ttl = '1h'
  else if ((created.ephemeral_5m_input_tokens ?? 0) > 0) ttl = '5m'
  return { sentAt, ttl, isEmpty }
}

// The cache drains like the quota gauge fills: ten cells, one per tenth of the
// lifetime left (6 minutes of 1h, 30 seconds of 5m), red right after a send,
// stepping through the quota colours down to cyan in the last tenth; the clock
// takes the same colour. Cold: an empty gauge and "cold".
const CACHE_TONES = ['chill', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10']

function cacheGauge(left, ttlMs) {
  const filled = Math.min(BAR_CELLS, Math.max(1, Math.ceil((left / ttlMs) * BAR_CELLS)))
  const tone = CACHE_TONES[filled - 1]
  const pieces = [{ text: '▰'.repeat(filled), tone }]
  if (filled < BAR_CELLS) pieces.push({ text: '▱'.repeat(BAR_CELLS - filled), tone: 'track', tight: true })
  pieces.push({ text: clockLeft(left), tone, isBold: true })
  return pieces
}

const COLD_PIECES = [{ text: '▱'.repeat(BAR_CELLS), tone: 'track' }, { text: 'cold', tone: 'cold', isBold: true }]

function cachePart(cache, lastTtl, now) {
  if (!cache) return { label: 'cache', pieces: [{ text: '--', tone: 'muted' }] }
  if (cache.isEmpty) return { label: 'cache', meta: 'không ghi', pieces: COLD_PIECES }
  // A read-only request keeps the lifetime the last write was given; unknown
  // lifetime assumes the shorter one and marks it as approximate.
  const known = cache.ttl ?? lastTtl
  const ttl = known ?? '5m'
  const meta = known ? ttl : `~${ttl}`
  const left = cache.sentAt + TTL_MS[ttl] - now
  if (left <= 0) return { label: 'cache', meta, pieces: COLD_PIECES }
  return { label: 'cache', meta, pieces: cacheGauge(left, TTL_MS[ttl]) }
}

// ---------- Claude quota ----------

function claudeParts(input, now) {
  const parts = []
  const rl = input.rate_limits || {}
  const five = rl.five_hour
  const week = rl.seven_day
  if (five && typeof five.used_percentage === 'number') {
    const meta = five.resets_at ? `còn ${minutesLeft(five.resets_at * 1000 - now)}` : undefined
    const tone = five.resets_at ? metaTone(five.resets_at * 1000, now) : undefined
    const mark = paceCell(five.resets_at && five.resets_at * 1000, FIVE_HOUR_MS, now)
    parts.push({ label: '5h', meta, metaTone: tone, mark, pieces: usagePieces(Math.round(five.used_percentage)) })
  }
  if (week && typeof week.used_percentage === 'number') {
    const meta = week.resets_at ? weekReset(week.resets_at * 1000) : undefined
    const tone = week.resets_at ? metaTone(week.resets_at * 1000, now) : undefined
    const mark = paceCell(week.resets_at && week.resets_at * 1000, WEEK_MS, now)
    parts.push({ label: 'week', meta, metaTone: tone, mark, pieces: usagePieces(Math.round(week.used_percentage)) })
  }
  return parts
}

// ---------- Codex quota ----------

function codexWindow(raw) {
  if (!raw || typeof raw.used_percent !== 'number' || typeof raw.resets_at !== 'number') return null
  return { percent: raw.used_percent, resetsAt: raw.resets_at * 1000 }
}

// Codex refuses a turn with this message once a window runs out; the refusal
// carries no quota record, so the last record still shows the window short of full.
const CODEX_LIMIT_MESSAGE = /usage limit/i

// A turn Codex ended because the quota ran out, as its time, or null.
function codexLimitAt(event) {
  const message = event?.payload?.error?.message
  if (event?.payload?.type !== 'task_complete' || typeof message !== 'string') return null
  if (!CODEX_LIMIT_MESSAGE.test(message)) return null
  const at = Date.parse(event.timestamp)
  return isFinite(at) ? at : null
}

// The latest Codex rate-limit record in one rollout's text, and the latest
// refusal for quota after it.
function lastCodexSnapshot(text) {
  const lines = text.split('\n')
  let limitedAt = null
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]
    const isLimit = raw.includes('"task_complete"') && CODEX_LIMIT_MESSAGE.test(raw)
    const isRecord = raw.includes('"token_count"') && raw.includes('rate_limits')
    if (!isLimit && !isRecord) continue
    try {
      const event = JSON.parse(raw)
      if (isLimit) {
        limitedAt ??= codexLimitAt(event)
        continue
      }
      const limits = event?.payload?.rate_limits
      if (event?.payload?.type !== 'token_count' || !limits) continue
      // Other quota buckets can appear beside the regular Codex one.
      if (limits.limit_id && limits.limit_id !== 'codex') continue
      const at = Date.parse(event.timestamp)
      const snapshot = { at: isFinite(at) ? at : 0, five: codexWindow(limits.primary), week: codexWindow(limits.secondary) }
      return { snapshot, limitedAt }
    } catch {}
  }
  return { snapshot: null, limitedAt }
}

// A refusal newer than the snapshot means a window ran out after it: the
// fuller of the windows still open at that moment is the one that did.
function exhaustCodex(snapshot, limitedAt) {
  if (!snapshot || limitedAt == null || limitedAt <= (snapshot.at ?? 0)) return snapshot
  const open = w => (w && w.resetsAt > limitedAt ? w : null)
  const five = open(snapshot.five)
  const week = open(snapshot.week)
  if (!five && !week) return snapshot
  const isWeek = week !== null && (five === null || week.percent > five.percent)
  return isWeek
    ? { ...snapshot, at: limitedAt, week: { ...week, percent: 100 } }
    : { ...snapshot, at: limitedAt, five: { ...five, percent: 100 } }
}

// Codex keeps rollouts under sessions/YYYY/MM/DD; the newest file holds the
// latest quota the server reported to it.
function newestCodexRollout(now) {
  const root = path.join(os.homedir(), '.codex', 'sessions')
  for (let offset = 0; offset < CODEX_LOOKBACK_DAYS; offset++) {
    const day = new Date(now - offset * 86_400_000)
    const dir = path.join(root, String(day.getFullYear()), pad2(day.getMonth() + 1), pad2(day.getDate()))
    let names
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    let newest = null
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
      const file = path.join(dir, name)
      const stat = fs.statSync(file)
      if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { file, size: stat.size, mtimeMs: stat.mtimeMs }
    }
    if (newest) return newest
  }
  return null
}

// The quota the Codex footer last got from the server, or null: fresher than
// the rollouts while Codex is open, since a rollout is written only on a turn.
const CODEX_LIMITS_FILE = path.join(STATE_DIR, 'codex-limits.json')

function sharedCodexSnapshot() {
  try {
    const saved = JSON.parse(fs.readFileSync(CODEX_LIMITS_FILE, 'utf8'))
    const limits = saved?.rate_limits
    if (typeof saved?.at !== 'number' || !limits) return null
    return { at: saved.at, five: codexWindow(limits.primary), week: codexWindow(limits.secondary) }
  } catch {
    return null
  }
}

// The newest of the rollout's last record, the footer's shared quota and the
// snapshot kept from before (a newer rollout without a quota record yet keeps
// the older one), marked full when Codex has since refused a turn for quota.
function readCodex(previous, now) {
  const rollout = newestCodexRollout(now)
  const read = rollout ? lastCodexSnapshot(readTail(rollout.file, rollout.size, CODEX_TAIL_BYTES)) : null
  const candidates = [read?.snapshot, sharedCodexSnapshot(), previous].filter(Boolean)
  if (candidates.length === 0) return null
  const newest = candidates.reduce((a, b) => ((b.at ?? 0) > (a.at ?? 0) ? b : a))
  return exhaustCodex(newest, read?.limitedAt ?? null)
}

// A window whose reset has passed since Codex last ran has started over, so
// it reads as 0%.
function codexParts(snapshot, now) {
  if (!snapshot) return []
  const parts = []
  if (snapshot.five) {
    const isLive = snapshot.five.resetsAt > now
    parts.push({
      label: '5h',
      meta: isLive ? `còn ${minutesLeft(snapshot.five.resetsAt - now)}` : 'đã reset',
      metaTone: metaTone(snapshot.five.resetsAt, now),
      mark: paceCell(snapshot.five.resetsAt, FIVE_HOUR_MS, now),
      pieces: usagePieces(isLive ? Math.round(snapshot.five.percent) : 0),
    })
  }
  if (snapshot.week) {
    const isLive = snapshot.week.resetsAt > now
    parts.push({
      label: 'week',
      meta: isLive ? weekReset(snapshot.week.resetsAt) : 'đã reset',
      metaTone: metaTone(snapshot.week.resetsAt, now),
      mark: paceCell(snapshot.week.resetsAt, WEEK_MS, now),
      pieces: usagePieces(isLive ? Math.round(snapshot.week.percent) : 0),
    })
  }
  return parts
}

// ---------- state ----------

function statePath(sessionId) {
  return path.join(STATE_DIR, `${String(sessionId || 'default').replace(/[^\w-]/g, '_')}.json`)
}

function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

function saveState(file, state) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    const tmp = `${file}.${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(state))
    fs.renameSync(tmp, file)
  } catch {}
}

// The Codex footer provider shows Claude's quota too; it has no source of its
// own, so each run leaves the latest figures here.
const CLAUDE_LIMITS_FILE = path.join(STATE_DIR, 'claude-limits.json')

function saveClaudeLimits(rateLimits, now) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    const tmp = `${CLAUDE_LIMITS_FILE}.${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify({ at: now, rate_limits: rateLimits }))
    fs.renameSync(tmp, CLAUDE_LIMITS_FILE)
  } catch {}
}

// ---------- drawing ----------

function fg(hex) {
  const n = parseInt(hex.slice(1), 16)
  return `\x1b[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`
}

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'

// "Opus 5.5 (high)": the session's model and its reasoning effort.
function modelText(input) {
  const model = input.model?.display_name || String(input.model?.id || '').replace(/^claude-/, '')
  if (!model) return null
  const level = typeof input.effort === 'string' ? input.effort : input.effort?.level
  const effort = level ? ` ${fg(TONE.muted)}(${level})${RESET}` : ''
  return { plain: level ? `${model} (${level})` : model, colored: `${fg(TONE.branch)}${model}${RESET}${effort}` }
}

// ---------- table (laid like the Codex footer) ----------

// Terminal columns, counted per grapheme so that combining marks and the
// parts of a joined emoji sequence add nothing. A grapheme drawn as an emoji
// picture (🔥 ✅ ⭐, or any character followed by U+FE0F) or a wide East Asian
// character takes two; the rest, Vietnamese letters and ▰▱│· included, one.
const GRAPHEMES = new Intl.Segmenter()
const WIDE =
  /\p{Emoji_Presentation}|️|[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u

function columns(text) {
  let sum = 0
  for (const { segment } of GRAPHEMES.segment(text)) sum += WIDE.test(segment) ? 2 : 1
  return sum
}

const cell = (colored, plain) => ({ colored, plain })
const dimCell = text => cell(fg(TONE.label) + text + RESET, text)

// One quota row in column order: name (in the row's colour), then per window
// gauge, percent, reset; null where there is nothing to draw. The window names
// sit on the triangle lines above the rows.
function quotaCells(name, parts) {
  const cells = [cell(fg(TONE[name]) + name + RESET, name)]
  for (const label of ['5h', 'week']) {
    const part = parts.find(p => p.label === label)
    if (!part) {
      cells.push(dimCell('–'), null, null)
      continue
    }
    const [gauge, ...rest] = part.pieces
    const track = rest.length > 1 ? rest[0] : null
    const percent = rest[rest.length - 1]
    const gaugeColored = fg(TONE[gauge.tone]) + gauge.text + RESET + (track ? fg(TONE.track) + track.text + RESET : '')
    cells.push(cell(gaugeColored, '▰'.repeat(QUOTA_CELLS)), cell(fg(TONE[percent.tone]) + percent.text + RESET, percent.text))
    cells.push(part.meta ? cell(fg(TONE[part.metaTone || 'label']) + part.meta + RESET, part.meta) : null)
  }
  return cells
}

const coloredPiece = p => (p.isBold ? BOLD : '') + fg(TONE[p.tone]) + p.text + RESET

// "74K", "1M": a token count in thousands, or millions from a million up.
function tokensText(n) {
  if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`
  return `${Math.round(n / 1000)}K`
}

// One line of the "phiên này" block: label, gauge, value (percent or clock),
// meta (tokens or lifetime).
function sessionCells(label, gauge, value, meta) {
  return [
    dimCell(label),
    cell(gauge.map(coloredPiece).join(''), '▰'.repeat(BAR_CELLS)),
    cell(coloredPiece(value), value.text),
    meta ? dimCell(meta) : null,
  ]
}

// "ctx ▰▰▰▰▱▱▱▱▱▱ 37% 74K/200K": the share of the context window the last
// request filled, coloured like the quota; "--" before the first response.
function contextCells(window) {
  const percent = window?.used_percentage
  if (typeof percent !== 'number') return [dimCell('context'), cell(fg(TONE.muted) + '--' + RESET, '--'), null, null]
  const pieces = usagePieces(Math.round(percent))
  const value = pieces.pop()
  const size = window.context_window_size
  const meta = size ? `${tokensText(window.total_input_tokens ?? 0)}/${tokensText(size)}` : null
  return sessionCells('context', pieces, value, meta)
}

// "cache ▰▰▰▱▱▱▱▱▱▱ 34:10 1h" / "▱▱▱▱▱▱▱▱▱▱ cold" / "--".
function cacheCells(part) {
  const value = part.pieces[part.pieces.length - 1]
  const gauge = part.pieces.slice(0, -1)
  if (gauge.length === 0) return [dimCell('cache'), cell(coloredPiece(value), value.text), null, null]
  return sessionCells('cache', gauge, value, part.meta)
}

const RULE_CELL = cell(fg(TONE.divider) + '│' + RESET, '│')

// A gauge-wide cell over a quota row: the window's name, then a triangle over
// the cell where the row's window time stands. The name starts the gauge;
// while the triangle stands in its cells, the name slides left with it, one
// space before it, past the gauge's start if need be (`offset`, negative), so
// the two keep one gap and the name never jumps.
function nameMarkCell(name, mark) {
  const offset = mark === undefined ? 0 : Math.min(0, mark - 1 - name.length)
  const label = fg(TONE.label) + name + RESET
  if (mark === undefined) return { ...cell(label, name), offset }
  const gap = ' '.repeat(mark - offset - name.length)
  return { ...cell(label + gap + fg(TONE.paceMark) + PACE_GLYPH + RESET, name + gap + PACE_GLYPH), offset }
}

const partMark = (parts, label) => parts.find(p => p.label === label)?.mark

// The header line: window names and claude's triangles over the gauges;
// "phiên này" over the session block (a spanning cell, left out of the column
// widths). The resets stay on each row, Claude and Codex reset apart.
function headerCells(claude) {
  return [
    null,
    nameMarkCell('5h', partMark(claude, '5h')),
    null,
    null,
    nameMarkCell('week', partMark(claude, 'week')),
    null,
    null,
    RULE_CELL,
    { ...dimCell('phiên này'), span: true },
  ]
}

// The line between the claude and codex rows: the same names, with codex's
// own triangles (codex resets at other times); null when neither codex window
// has one.
function gapCells(codex) {
  const five = partMark(codex, '5h')
  const week = partMark(codex, 'week')
  if (five === undefined && week === undefined) return null
  return [null, nameMarkCell('5h', five), null, null, nameMarkCell('week', week), null, null, RULE_CELL]
}

// Spaces after each column and the right-aligned columns (the quota percents), the
// same as the Codex footer. Columns: name, 5h gauge/percent/reset, week
// gauge/percent/reset, rule, then the session block's label, gauge, value and
// meta. A cell's `offset` starts it that many columns off its column's start
// (negative: into the empty columns before it).
const COL_AFTER = [2, 1, 1, 3, 1, 1, 3, 1, 1, 1, 1, 0]
const ALIGN_RIGHT = new Set([2, 5])

function drawTable(rows) {
  const extent = c => (c && !c.span ? columns(c.plain) + (c.offset ?? 0) : 0)
  const widths = COL_AFTER.map((_, c) => Math.max(0, ...rows.map(r => extent(r[c]))))
  return rows.map(cells => {
    let out = ''
    let x = 0
    let end = 0
    cells.forEach((c, i) => {
      if (c) {
        const w = columns(c.plain)
        const start = x + (c.offset ?? 0) + (ALIGN_RIGHT.has(i) ? widths[i] - w : 0)
        out += ' '.repeat(Math.max(0, start - end)) + c.colored
        end = start + w
      }
      x += widths[i] + COL_AFTER[i]
    })
    return out
  })
}

// Folder name bold, then branch and its state, one space apart; a `tight`
// piece follows the previous one with no space.
function workspaceText(parts) {
  const pieces = parts.flatMap(part => part.pieces)
  return pieces
    .map((p, i) => (i > 0 && !p.tight ? ' ' : '') + (p.tone === 'folder' ? BOLD : '') + fg(TONE[p.tone]) + p.text + RESET)
    .join('')
}

function workspacePlain(parts) {
  const pieces = parts.flatMap(part => part.pieces)
  return pieces.map((p, i) => (i > 0 && !p.tight ? ' ' : '') + p.text).join('')
}

// ---------- main ----------

function main(raw) {
  let input = {}
  try {
    input = JSON.parse(raw)
  } catch {}

  const now = Date.now()
  const cwd = input.workspace?.current_dir || input.cwd || process.cwd()
  const transcript = input.transcript_path || null
  const file = statePath(input.session_id)
  const state = loadState(file)

  // The transcript grew: look again for the repository the tools work in. It
  // stays on the last one found until a file tool reaches into another.
  let transcriptSize = null
  if (transcript) {
    try {
      transcriptSize = fs.statSync(transcript).size
    } catch {}
  }
  const previousRoot = state.activeRoot || null
  if (transcriptSize !== null && transcriptSize !== state.activeSize) {
    try {
      if (!state.roots || Object.keys(state.roots).length > ROOTS_CACHE_MAX) state.roots = {}
      const root = lastToolRepo(transcript, transcriptSize, cwd, state.roots)
      if (root) state.activeRoot = root
      state.activeSize = transcriptSize
    } catch {}
  }

  const isStale =
    !state.slowAt || now - state.slowAt > SLOW_MS || state.cwd !== cwd || (state.activeRoot || null) !== previousRoot
  if (isStale) {
    try {
      state.workspace = workspaceParts(cwd, state.activeRoot)
    } catch {
      state.workspace = []
    }
    state.commit = lastCommit(cwd, state.activeRoot)
    try {
      state.codex = readCodex(state.codex, now)
    } catch {}
    try {
      state.title = sessionTitle(input, transcript)
    } catch {}
    state.slowAt = now
    state.cwd = cwd
  }
  // A rename shows at once, without waiting for the slow refresh.
  if (typeof input.session_name === 'string' && input.session_name.trim()) state.title = input.session_name.trim()

  if (transcript && transcriptSize !== null) {
    try {
      const size = transcriptSize
      if (size !== state.transcriptSize) {
        const cache = lastCacheState(transcript)
        if (cache) {
          state.cache = cache
          if (cache.ttl) state.lastTtl = cache.ttl
        }
        state.transcriptSize = size
      }
    } catch {}
  }
  saveState(file, state)

  if (input.rate_limits) saveClaudeLimits(input.rate_limits, now)

  // Left: "title · model (effort)" over the workspace; right: the quota table,
  // as in the Codex footer. The left parts are padded to one width so the
  // rules and the table line up.
  const titlePlain = state.title ? endCut(state.title, TITLE_MAX) : null
  const model = modelText(input)
  const headPlain = [titlePlain, model?.plain].filter(Boolean).join(' · ')
  const headColored = [titlePlain ? BOLD + fg(TONE.title) + titlePlain + RESET : null, model?.colored]
    .filter(Boolean)
    .join(`${fg(TONE.divider)} · ${RESET}`)
  const ws = state.workspace || []
  const wsPlain = workspacePlain(ws)
  const head = { plain: headPlain, colored: headColored }
  const workspace = { plain: wsPlain, colored: workspaceText(ws) }

  // The header line, the claude row, codex's triangle line when it has one,
  // then the codex row; the session block's two lines sit beside the two rows.
  // With no Codex quota the last line keeps empty quota columns.
  const cache = cachePart(state.cache, state.lastTtl, now)
  const claude = claudeParts(input, now)
  const codex = codexParts(state.codex, now)
  const gap = gapCells(codex)
  const rows = [
    headerCells(claude),
    [...quotaCells('claude', claude), RULE_CELL, ...contextCells(input.context_window)],
    ...(gap ? [gap] : []),
    [...(codex.length ? quotaCells('codex', codex) : Array(7).fill(null)), RULE_CELL, ...cacheCells(cache)],
  ]
  const table = drawTable(rows)

  // The head beside the claude row, the workspace beside the codex row.
  // The last commit takes the free lines: over the head, and beside codex's
  // triangle line when there is one.
  const [commitTop, commitBelow] = commitLines(state.commit, now, !gap)
  const left = gap ? [commitTop, head, commitBelow, workspace] : [commitTop, head, workspace]
  // Every left line counts, the commit lines too: a line wider than the
  // column would leave a negative padding count, which repeat() rejects.
  const leftWidth = Math.max(...left.map(l => (l ? columns(l.plain) : 0)))
  const rule = `${fg(TONE.divider)}│${RESET}`
  // Claude Code trims the spaces a line starts with, so a line with nothing on
  // the left is padded with braille blanks (U+2800), which no trim removes, to
  // keep its rule in column.
  const lines = table.map((line, i) => {
    const l = left[i] ?? { plain: '', colored: '' }
    const padChar = l.plain ? ' ' : '⠀'
    return `${l.colored}${padChar.repeat(leftWidth - columns(l.plain) + 1)}${rule} ${line}`
  })
  process.stdout.write(lines.join('\n'))
}

let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  raw += chunk
})
process.stdin.on('end', () => {
  try {
    main(raw)
  } catch {
    process.stdout.write('status line error')
  }
})
