#!/usr/bin/env node
// Footer provider for the Codex CLI: a stdio MCP server speaking
// newline-delimited JSON-RPC. Codex reads the advertised `ui://` resource about
// once a second, passing the displayed thread's snapshot in
// `params._meta["com.openai/codex-statusline-state"]`, and draws the returned
// UI tree as one row:
//
//   title · model (effort) │ folder branch ±n ↑k │ codex 5h … week … │ claude 5h … week …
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
const BAR_CELLS = 5
const TITLE_MAX = 60
const FOLDER_MAX = 22
const BRANCH_MAX = 20
const DAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']
const CLAUDE_LIMITS_FILE = path.join(os.tmpdir(), 'cache-statusline-cli', 'claude-limits.json')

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

function weekReset(atMs) {
  const d = new Date(atMs)
  const minutes = d.getMinutes() ? pad2(d.getMinutes()) : ''
  return `reset ${DAYS[d.getDay()]} ${d.getHours()}h${minutes}`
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
const RULE = dim(' │ ')
const DOT = dim(' · ')

function usageTone(percent) {
  return percent >= 80 ? TONE.bad : percent >= 50 ? TONE.warn : TONE.ok
}

// "5h ▰▰▱▱▱ 38% còn 2g10p"
function quota(label, percent, meta) {
  const tone = usageTone(percent)
  const filled = Math.min(BAR_CELLS, Math.max(0, Math.round((percent / 100) * BAR_CELLS)))
  return [
    dim(`${label} `),
    text('▰'.repeat(filled), tone),
    text('▱'.repeat(BAR_CELLS - filled), TONE.track),
    text(` ${percent}%`, tone),
    dim(` ${meta}`),
  ]
}

// A window whose reset has passed since its figures were taken has started
// over, so it reads as 0%.
function windowParts(label, usedPercent, resetsAtMs, now, describe) {
  if (typeof usedPercent !== 'number') return []
  const isLive = !resetsAtMs || resetsAtMs > now
  const meta = !isLive ? 'đã reset' : resetsAtMs ? describe(resetsAtMs) : ''
  return quota(label, isLive ? Math.round(usedPercent) : 0, meta)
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
  return info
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

function workspaceParts(info) {
  const parts = [text(info.folder, TONE.folder, true)]
  if (!info.branch) return parts
  parts.push(text(` ${info.branch}`, TONE.branch))
  if (typeof info.changes === 'number') {
    parts.push(info.changes > 0 ? text(` ±${info.changes} file`, TONE.changes) : text(' sạch', TONE.clean))
  }
  if (info.hasUpstream === false) parts.push(dim(' chưa có upstream'))
  if (info.hasUpstream) {
    if (!info.ahead && !info.behind) parts.push(text(' = remote', TONE.clean))
    if (info.ahead) parts.push(text(` ↑${info.ahead} chưa push`, TONE.ahead))
    if (info.behind) parts.push(text(` ↓${info.behind}`, TONE.behind))
  }
  return parts
}

// ---------- quotas ----------

function codexParts(account, now) {
  const limits = account?.rate_limits ?? []
  const own = limits.find(l => l.limit_id === 'codex') ?? limits[0]
  if (!own) return []
  const five = own.primary_limit
  const week = own.secondary_limit
  const parts = [
    ...windowParts('5h', five?.used_percent, five?.resets_at && five.resets_at * 1000, now, at => `còn ${minutesLeft(at - now)}`),
  ]
  const weekParts = windowParts('week', week?.used_percent, week?.resets_at && week.resets_at * 1000, now, weekReset)
  if (parts.length && weekParts.length) parts.push(dim('   '))
  parts.push(...weekParts)
  return parts
}

function claudeParts(now) {
  let saved
  try {
    saved = JSON.parse(fs.readFileSync(CLAUDE_LIMITS_FILE, 'utf8'))
  } catch {
    return []
  }
  const five = saved?.rate_limits?.five_hour
  const week = saved?.rate_limits?.seven_day
  const parts = [
    ...windowParts('5h', five?.used_percentage, five?.resets_at && five.resets_at * 1000, now, at => `còn ${minutesLeft(at - now)}`),
  ]
  const weekParts = windowParts('week', week?.used_percentage, week?.resets_at && week.resets_at * 1000, now, weekReset)
  if (parts.length && weekParts.length) parts.push(dim('   '))
  parts.push(...weekParts)
  return parts
}

// ---------- render ----------

function render(state) {
  const now = Date.now()
  const thread = state?.thread ?? {}
  const groups = []

  const head = []
  if (thread.name) head.push(text(cut(thread.name, TITLE_MAX, false), TONE.title, true))
  const model = thread.model?.display_name || thread.model?.id
  if (model) {
    if (head.length) head.push(DOT)
    head.push(text(model, TONE.model))
    if (thread.model.reasoning_level) head.push(dim(` (${thread.model.reasoning_level})`))
  }
  if (head.length) groups.push(head)

  const cwd = thread.workspace?.cwd
  if (cwd) groups.push(workspaceParts(gitInfo(cwd, now)))

  const codex = codexParts(state?.account, now)
  if (codex.length) groups.push([dim('codex  '), ...codex])

  const claude = claudeParts(now)
  if (claude.length) groups.push([dim('claude  '), ...claude])

  const children = []
  groups.forEach((group, i) => {
    if (i > 0) children.push(RULE)
    children.push(...group)
  })
  if (children.length === 0) return null
  return { type: 'row', props: { gap: 0, wrap: 'wrap' }, children }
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
