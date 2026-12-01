#!/usr/bin/env node
// Terminal status line with the same three groups as the desktop band
// (workspace │ Claude │ Codex), plus the session title on its own row.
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
const BAR_CELLS = 5
const FOLDER_MAX = 22
const BRANCH_MAX = 20
const TITLE_MAX = 80
const TRANSCRIPT_TAIL_BYTES = 512 * 1024
const CODEX_TAIL_BYTES = 512 * 1024
const CODEX_LOOKBACK_DAYS = 7
const STATE_DIR = path.join(os.tmpdir(), 'cache-statusline-cli')

// Dracula palette, the same tones as the desktop band.
const TONE = {
  title: '#f8f8f2',
  folder: '#bd93f9',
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
}

// ---------- formatting ----------

function pad2(n) {
  return String(n).padStart(2, '0')
}

function minutesLeft(ms) {
  const mins = Math.max(0, Math.ceil(ms / 60_000))
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return h ? `${h}g${pad2(m)}p` : `${m}p`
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
  const minutes = d.getMinutes() ? pad2(d.getMinutes()) : ''
  return `reset ${DAYS[d.getDay()]} ${d.getHours()}h${minutes}`
}

function usageTone(percent) {
  return percent >= 80 ? 'bad' : percent >= 50 ? 'warn' : 'ok'
}

// A short gauge before the number: filled cells in the usage tone, the rest dim.
function usagePieces(percent) {
  const tone = usageTone(percent)
  const filled = Math.min(BAR_CELLS, Math.max(0, Math.round((percent / 100) * BAR_CELLS)))
  const pieces = []
  if (filled > 0) pieces.push({ text: '▰'.repeat(filled), tone })
  if (filled < BAR_CELLS) pieces.push({ text: '▱'.repeat(BAR_CELLS - filled), tone: 'track', tight: filled > 0 })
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

function workspaceParts(cwd) {
  let root = null
  try {
    root = git(['rev-parse', '--show-toplevel'], cwd)
  } catch {}

  const folder = middleCut(folderLabel(cwd, root), FOLDER_MAX)
  const parts = [{ label: 'folder', pieces: [{ text: folder, tone: 'folder' }] }]
  if (!root) return parts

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

function cachePart(cache, lastTtl, now) {
  if (!cache) return { label: 'cache', pieces: [{ text: '--', tone: 'muted' }] }
  if (cache.isEmpty) return { label: 'cache', meta: 'không ghi', pieces: [{ text: 'cold', tone: 'cold' }] }
  // A read-only request keeps the lifetime the last write was given; unknown
  // lifetime assumes the shorter one and marks it as approximate.
  const known = cache.ttl ?? lastTtl
  const ttl = known ?? '5m'
  const meta = known ? ttl : `~${ttl}`
  const left = cache.sentAt + TTL_MS[ttl] - now
  if (left <= 0) return { label: 'cache', meta, pieces: [{ text: 'cold', tone: 'cold' }] }
  const tone = left < TTL_MS[ttl] / 6 ? 'cooling' : 'warm'
  return { label: 'cache', meta, pieces: [{ text: 'warm', tone }, { text: clockLeft(left), tone: 'ok' }] }
}

// ---------- Claude quota ----------

function claudeParts(input, now) {
  const parts = []
  const rl = input.rate_limits || {}
  const five = rl.five_hour
  const week = rl.seven_day
  if (five && typeof five.used_percentage === 'number') {
    const meta = five.resets_at ? `còn ${minutesLeft(five.resets_at * 1000 - now)}` : undefined
    parts.push({ label: '5h', meta, pieces: usagePieces(Math.round(five.used_percentage)) })
  }
  if (week && typeof week.used_percentage === 'number') {
    const meta = week.resets_at ? weekReset(week.resets_at * 1000) : undefined
    parts.push({ label: 'week', meta, pieces: usagePieces(Math.round(week.used_percentage)) })
  }
  return parts
}

// ---------- Codex quota ----------

function codexWindow(raw) {
  if (!raw || typeof raw.used_percent !== 'number' || typeof raw.resets_at !== 'number') return null
  return { percent: raw.used_percent, resetsAt: raw.resets_at * 1000 }
}

// The latest Codex rate-limit record in one rollout's text, or null.
function lastCodexSnapshot(text) {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]
    if (!raw.includes('"token_count"') || !raw.includes('rate_limits')) continue
    try {
      const event = JSON.parse(raw)
      const limits = event?.payload?.rate_limits
      if (event?.payload?.type !== 'token_count' || !limits) continue
      // Other quota buckets can appear beside the regular Codex one.
      if (limits.limit_id && limits.limit_id !== 'codex') continue
      return { five: codexWindow(limits.primary), week: codexWindow(limits.secondary) }
    } catch {}
  }
  return null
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

function readCodex(previous, now) {
  const rollout = newestCodexRollout(now)
  if (!rollout) return previous ?? null
  const snapshot = lastCodexSnapshot(readTail(rollout.file, rollout.size, CODEX_TAIL_BYTES))
  // A newer rollout without a quota record yet keeps the older snapshot.
  return snapshot ?? previous ?? null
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
      pieces: usagePieces(isLive ? Math.round(snapshot.five.percent) : 0),
    })
  }
  if (snapshot.week) {
    const isLive = snapshot.week.resetsAt > now
    parts.push({
      label: 'week',
      meta: isLive ? weekReset(snapshot.week.resetsAt) : 'đã reset',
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

function width(text) {
  return [...text].length
}

function piecesPlain(pieces) {
  return pieces.map((p, i) => (i > 0 && !p.tight ? ' ' : '') + p.text).join('')
}

function piecesColored(pieces) {
  return pieces
    .map((p, i) => (i > 0 && !p.tight ? ' ' : '') + (i === 0 ? BOLD : '') + fg(TONE[p.tone]) + p.text + RESET)
    .join('')
}

// "5h ▰▰▱▱▱ 38% còn 2g10p": label and meta dim around the pieces.
function partPlain(part) {
  return [part.label, piecesPlain(part.pieces), part.meta].filter(Boolean).join(' ')
}

function partColored(part) {
  const label = part.label ? `${fg(TONE.label)}${part.label}${RESET} ` : ''
  const meta = part.meta ? ` ${fg(TONE.label)}${part.meta}${RESET}` : ''
  return label + piecesColored(part.pieces) + meta
}

const PART_GAP = '   '

// One line per quota group, its name first. The n-th parts of all lines share
// a column width, so 5h sits over 5h and week over week.
function drawGroupLines(rows) {
  const live = rows.filter(row => row.parts.length > 0)
  const nameWidth = Math.max(0, ...live.map(row => width(row.name)))
  const columnWidths = []
  for (const row of live) {
    row.parts.forEach((part, i) => {
      columnWidths[i] = Math.max(columnWidths[i] ?? 0, width(partPlain(part)))
    })
  }
  return live.map(row => {
    const name = fg(TONE.label) + row.name + RESET + ' '.repeat(nameWidth - width(row.name))
    const parts = row.parts.map((part, i) => {
      const isLast = i === row.parts.length - 1
      const padding = isLast ? '' : ' '.repeat(columnWidths[i] - width(partPlain(part))) + PART_GAP
      return partColored(part) + padding
    })
    return `${name}  ${parts.join('')}`
  })
}

// Folder and branch without their labels, for the head line.
function workspaceText(parts) {
  return parts.map(part => piecesColored(part.pieces)).join('  ')
}

// "Opus 5.5 (high)": the session's model and its reasoning effort.
function modelText(input) {
  const model = input.model?.display_name || String(input.model?.id || '').replace(/^claude-/, '')
  if (!model) return null
  const level = typeof input.effort === 'string' ? input.effort : input.effort?.level
  const effort = level ? ` ${fg(TONE.muted)}(${level})${RESET}` : ''
  return `${fg(TONE.branch)}${model}${RESET}${effort}`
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

  const isStale = !state.slowAt || now - state.slowAt > SLOW_MS || state.cwd !== cwd
  if (isStale) {
    try {
      state.workspace = workspaceParts(cwd)
    } catch {
      state.workspace = []
    }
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

  if (transcript) {
    try {
      const size = fs.statSync(transcript).size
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

  const head = [
    state.title ? BOLD + fg(TONE.title) + endCut(state.title, TITLE_MAX) + RESET : null,
    modelText(input),
    workspaceText(state.workspace || []),
  ]
  const headLine = head.filter(Boolean).join(`${fg(TONE.divider)} · ${RESET}`)
  const claude = [...claudeParts(input, now), cachePart(state.cache, state.lastTtl, now)]
  const groupLines = drawGroupLines([
    { name: 'claude', parts: claude },
    { name: 'codex', parts: codexParts(state.codex, now) },
  ])
  process.stdout.write([headLine, ...groupLines].filter(Boolean).join('\n'))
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
