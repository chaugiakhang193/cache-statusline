import { atom, read, update } from 'claude-code'
import type { Color, EngineInterface, Register, VcsDetectResult } from 'claude-code'

import type { Part, Piece, Tone } from '../types'

type Ttl = '5m' | '1h'

type Line = {
  // When the last main-thread request that touched the cache was sent: the
  // cache lifetime counts from the request's start, not from its response.
  cacheAt: number | null
  cacheTtl: Ttl | null
  isCacheEmpty: boolean
  // The groups as the last full refresh drew them; the cache part joins the
  // Claude group on every tick.
  workspace: Part[]
  claude: Part[]
  codexParts: Part[]
  drawnCache: string | null
  codex: CodexCache
}

type CodexWindow = { percent: number; resetsAt: number }
type CodexSnapshot = { at: number; five: CodexWindow | null; week: CodexWindow | null }
// The newest rollout file as last read: it is read again only when it changes.
type CodexCache = { file: string | null; size: number; snapshot: CodexSnapshot | null }

const partsAtom = atom({ plugin: 'cache-statusline', key: 'parts' } as const, [])

const TTL_MS: Record<Ttl, number> = { '5m': 5 * 60_000, '1h': 60 * 60_000 }
const DAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']

// Dracula palette, matching the terminal status line's theme.
const TONE_COLOR: Record<Tone, Color> = {
  folder: '#bd93f9',
  branch: '#ff79c6',
  changes: '#ffb86c',
  clean: '#6272a4',
  ahead: '#f1fa8c',
  behind: '#8be9fd',
  time: '#8be9fd',
  ok: '#f8f8f2',
  warn: '#f1fa8c',
  bad: '#ff5555',
  muted: '#6272a4',
  warm: '#ff9e64',
  cooling: '#f1fa8c',
  cold: '#7dcfff',
  track: '#44475a',
}
const LABEL_COLOR: Color = '#6272a4'
const DIVIDER_COLOR: Color = '#6272a4'

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function minutesLeft(ms: number): string {
  const mins = Math.max(0, Math.ceil(ms / 60_000))
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return h ? `${h}g${pad(m)}p` : `${m}p`
}

// "47:05", or "1:00:00" from an hour up.
function clockLeft(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

function usageTone(percent: number): Tone {
  return percent >= 80 ? 'bad' : percent >= 50 ? 'warn' : 'ok'
}

const BAR_CELLS = 5

// A short gauge before the number: filled cells in the usage tone, the rest dim.
function usagePieces(percent: number): Piece[] {
  const tone = usageTone(percent)
  const filled = Math.min(BAR_CELLS, Math.max(0, Math.round((percent / 100) * BAR_CELLS)))
  const pieces: Piece[] = []
  if (filled > 0) pieces.push({ text: '▰'.repeat(filled), tone })
  if (filled < BAR_CELLS) pieces.push({ text: '▱'.repeat(BAR_CELLS - filled), tone: 'track', tight: filled > 0 })
  pieces.push({ text: `${percent}%`, tone })
  return pieces
}

function splitPath(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean)
}

// Inside a repository: "<repo>/<sub/folder>"; elsewhere the folder's own name.
function folderLabel(cwd: string, root: string | null): string {
  const cwdParts = splitPath(cwd)
  const fallback = cwdParts[cwdParts.length - 1] ?? cwd
  if (!root) return fallback
  const rootParts = splitPath(root)
  const isInside = rootParts.every((seg, i) => cwdParts[i]?.toLowerCase() === seg.toLowerCase())
  if (!isInside) return fallback
  const repoName = rootParts[rootParts.length - 1] ?? fallback
  return [repoName, ...cwdParts.slice(rootParts.length)].join('/')
}

const FOLDER_MAX = 22
const BRANCH_MAX = 20

// Cuts the middle so both the start (repo name) and the end (current folder,
// branch suffix) stay readable: "fastapi-a…app/routers".
function middleCut(text: string, max: number): string {
  const chars = [...text]
  if (chars.length <= max) return text
  const head = Math.ceil((max - 1) / 2)
  const tail = max - 1 - head
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`
}

function fiveHourReset(iso: string | undefined, now: number): string | undefined {
  if (!iso) return undefined
  const at = Date.parse(iso)
  if (!isFinite(at)) return undefined
  return `còn ${minutesLeft(at - now)}`
}

function weekReset(iso: string | undefined): string | undefined {
  if (!iso) return undefined
  const at = Date.parse(iso)
  if (!isFinite(at)) return undefined
  const d = new Date(at)
  const minutes = d.getMinutes() ? pad(d.getMinutes()) : ''
  return `reset ${DAYS[d.getDay()]} ${d.getHours()}h${minutes}`
}

const CODEX_LOOKBACK_DAYS = 7
// The last rate-limit record sits near the end of a rollout file.
const CODEX_TAIL_BYTES = 512 * 1024

function codexWindow(raw: unknown): CodexWindow | null {
  const w = raw as { used_percent?: unknown; resets_at?: unknown } | null
  if (!w || typeof w.used_percent !== 'number' || typeof w.resets_at !== 'number') return null
  return { percent: w.used_percent, resetsAt: w.resets_at * 1000 }
}

// The latest Codex rate-limit record in one rollout's text, or null.
function lastCodexSnapshot(text: string): CodexSnapshot | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i] ?? ''
    if (!raw.includes('"token_count"') || !raw.includes('rate_limits')) continue
    try {
      const event = JSON.parse(raw)
      const limits = event?.payload?.rate_limits
      if (event?.payload?.type !== 'token_count' || !limits) continue
      // Other quota buckets can appear beside the regular Codex one.
      if (limits.limit_id && limits.limit_id !== 'codex') continue
      const at = Date.parse(event.timestamp)
      return { at: isFinite(at) ? at : 0, five: codexWindow(limits.primary), week: codexWindow(limits.secondary) }
    } catch {
      // A record still being written; the next refresh reads it whole.
    }
  }
  return null
}

// Codex keeps rollouts under sessions/YYYY/MM/DD; the newest file holds the
// latest quota the server reported to it.
async function newestCodexRollout($: EngineInterface, root: string, now: number) {
  for (let offset = 0; offset < CODEX_LOOKBACK_DAYS; offset++) {
    const day = new Date(now - offset * 86_400_000)
    const dir = `${root}/${day.getFullYear()}/${pad(day.getMonth() + 1)}/${pad(day.getDate())}`
    let entries
    try {
      entries = await $.fs.list(dir)
    } catch {
      continue
    }
    const rollouts = entries.filter(e => e.kind === 'file' && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl'))
    if (rollouts.length === 0) continue
    const newest = rollouts.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a))
    return { path: `${dir}/${newest.name}`, size: newest.size }
  }
  return null
}

async function readCodex($: EngineInterface, cache: CodexCache, now: number): Promise<CodexSnapshot | null> {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (!home) return null
  const file = await newestCodexRollout($, `${home.replace(/\\/g, '/')}/.codex/sessions`, now)
  if (!file) return null
  if (file.path === cache.file && file.size === cache.size) return cache.snapshot

  const offset = Math.max(0, file.size - CODEX_TAIL_BYTES)
  const text = await $.fs.read(file.path, { offset, length: file.size - offset })
  const snapshot = typeof text === 'string' ? lastCodexSnapshot(text) : null
  cache.file = file.path
  cache.size = file.size
  // A newer rollout without a quota record yet keeps the older snapshot.
  if (snapshot) cache.snapshot = snapshot
  return cache.snapshot
}

// Two columns shaped like Claude's 5h and week ones. A window whose reset has
// passed since Codex last ran has started over, so it reads as 0%.
function codexParts(snapshot: CodexSnapshot, now: number): Part[] {
  const parts: Part[] = []
  const { five, week } = snapshot
  if (five) {
    const isLive = five.resetsAt > now
    parts.push({
      label: 'codex 5h',
      meta: isLive ? `còn ${minutesLeft(five.resetsAt - now)}` : 'đã reset',
      pieces: usagePieces(isLive ? Math.round(five.percent) : 0),
    })
  }
  if (week) {
    const isLive = week.resetsAt > now
    parts.push({
      label: 'codex week',
      meta: isLive ? weekReset(new Date(week.resetsAt).toISOString()) : 'đã reset',
      pieces: usagePieces(isLive ? Math.round(week.percent) : 0),
    })
  }
  return parts
}

function cachePart(line: Line, now: number): Part {
  if (line.cacheAt === null) return { label: 'cache', pieces: [{ text: '--', tone: 'muted' }] }
  if (line.isCacheEmpty) return { label: 'cache', meta: 'không ghi', pieces: [{ text: 'cold', tone: 'cold' }] }
  // Lifetime unknown (provider did not report it): assume the shorter one and
  // mark it as approximate.
  const ttl = line.cacheTtl ?? '5m'
  const meta = line.cacheTtl ? ttl : `~${ttl}`
  const left = line.cacheAt + TTL_MS[ttl] - now
  if (left <= 0) return { label: 'cache', meta, pieces: [{ text: 'cold', tone: 'cold' }] }
  const tone: Tone = left < TTL_MS[ttl] / 6 ? 'cooling' : 'warm'
  return { label: 'cache', meta, pieces: [{ text: 'warm', tone }, { text: clockLeft(left), tone: 'ok' }] }
}

// Commits not yet pushed (↑) and not yet pulled (↓), against the branch's
// upstream as of the last fetch. No upstream: the branch exists only locally.
async function syncPieces($: EngineInterface, root: string): Promise<Piece[]> {
  try {
    const { exitCode, stdout } = await $.process.run(
      ['git', 'rev-list', '--left-right', '--count', '@{upstream}...HEAD'],
      { cwd: root, timeoutMs: 5_000 },
    )
    if (exitCode !== 0) return [{ text: 'chưa có upstream', tone: 'muted' }]
    const [behind = 0, ahead = 0] = stdout.trim().split(/\s+/).map(Number)
    if (ahead === 0 && behind === 0) return [{ text: '= remote', tone: 'clean' }]
    const pieces: Piece[] = []
    if (ahead > 0) pieces.push({ text: `↑${ahead} chưa push`, tone: 'ahead' })
    if (behind > 0) pieces.push({ text: `↓${behind}`, tone: 'behind' })
    return pieces
  } catch {
    return []
  }
}

async function workspaceParts($: EngineInterface): Promise<Part[]> {
  const cwd = await $.session.cwd()
  let copy: VcsDetectResult = null
  try {
    copy = await $.vcs.detect({ path: cwd })
  } catch {}

  const folder = middleCut(folderLabel(cwd, copy?.root ?? null), FOLDER_MAX)
  const parts: Part[] = [{ label: 'folder', pieces: [{ text: folder, tone: 'folder' }] }]
  if (!copy) return parts

  const branch = middleCut(copy.branch ?? copy.revision?.slice(0, 7) ?? '?', BRANCH_MAX)
  const branchPieces: Piece[] = [{ text: branch, tone: 'branch' }]
  try {
    const diff = await $.vcs.diff({ path: copy.root, vcs: copy.vcs, base: 'head', isStatOnly: true })
    if (diff.files) {
      const count = diff.files.length
      branchPieces.push(count > 0 ? { text: `±${count} file`, tone: 'changes' } : { text: 'sạch', tone: 'clean' })
    }
  } catch {}
  if (copy.vcs === 'git') branchPieces.push(...(await syncPieces($, copy.root)))
  parts.push({ label: 'branch', pieces: branchPieces })
  return parts
}

async function refresh($: EngineInterface, line: Line): Promise<void> {
  const now = await $.clock.now()
  let workspace: Part[] = []
  const parts: Part[] = []

  try {
    workspace = await workspaceParts($)
  } catch {}

  try {
    const { rateLimits } = await $.session.usage()
    const five = rateLimits.find(r => r.kind === 'five_hour')
    const week = rateLimits.find(r => r.kind === 'seven_day')
    if (five) {
      const pct = Math.round(five.percentUsed)
      parts.push({ label: '5h', meta: fiveHourReset(five.resetsAt, now), pieces: usagePieces(pct) })
    }
    if (week) {
      const pct = Math.round(week.percentUsed)
      parts.push({ label: 'week', meta: weekReset(week.resetsAt), pieces: usagePieces(pct) })
    }
  } catch {}

  let codex: Part[] = []
  try {
    const snapshot = await readCodex($, line.codex, now)
    if (snapshot) codex = codexParts(snapshot, now)
  } catch {}

  line.workspace = workspace
  line.claude = parts
  line.codexParts = codex
  line.drawnCache = null
  await drawCache($, line)
}

// Each group after the first opens with a vertical rule.
function joinGroups(groups: Part[][]): Part[] {
  const out: Part[] = []
  for (const group of groups) {
    if (group.length === 0) continue
    group.forEach((part, i) => out.push({ ...part, divider: i === 0 && out.length > 0 }))
  }
  return out
}

// The cache countdown moves every second while the rest of the band refreshes
// every 30 s; it redraws only when its own text changes.
async function drawCache($: EngineInterface, line: Line): Promise<void> {
  const cache = cachePart(line, await $.clock.now())
  const key = JSON.stringify(cache)
  if (key === line.drawnCache) return
  line.drawnCache = key
  await update($, partsAtom, () => joinGroups([line.workspace, [...line.claude, cache], line.codexParts]))
}

export const register: Register = on => {
  const line: Line = {
    cacheAt: null,
    cacheTtl: null,
    isCacheEmpty: false,
    workspace: [],
    claude: [],
    codexParts: [],
    drawnCache: null,
    codex: { file: null, size: 0, snapshot: null },
  }
  let cancelTicks: (() => void) | null = null

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    // Clears the bottom-bar line an earlier version of this mod pinned.
    $.ui.status(undefined)
    cancelTicks?.()
    const full = $.clock.every(30_000, () => {
      void refresh($, line)
    })
    const cache = $.clock.every(1_000, () => {
      void drawCache($, line)
    })
    cancelTicks = () => {
      full.cancel()
      cache.cancel()
    }
    await refresh($, line)
    return result
  })

  on('turn.step', async function* ($, e, next) {
    const sentAt = await $.clock.now()
    const result = yield* next(e)

    const usage = result.usage
    // Subagents keep caches of their own; only the main thread's drives the timer.
    if (e.agentId !== undefined) return result

    if (usage) {
      const hasCache = usage.cache_creation_input_tokens > 0 || usage.cache_read_input_tokens > 0
      line.cacheAt = sentAt
      line.isCacheEmpty = !hasCache
      if ((usage.ephemeral_1h_input_tokens ?? 0) > 0) line.cacheTtl = '1h'
      else if ((usage.ephemeral_5m_input_tokens ?? 0) > 0) line.cacheTtl = '5m'
      // A read-only request keeps the lifetime the last write was given.
    }

    await refresh($, line)
    return result
  })

  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    await refresh($, line)
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // A terminal session draws the same groups in its status line
    // (cli/statusline.cjs), together with the title and model.
    if (e.surface === 'terminal') return next(e)
    // An earlier version stored parts in another shape; skip those until refreshed.
    const parts = (await read($, partsAtom)).filter(p => Array.isArray(p?.pieces))
    if (e.props.hasSurvey || parts.length === 0) return next(e)

    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="row" flexWrap="wrap" columnGap="lg" rowGap="xs">
        {parts.flatMap((part, i) => {
          const column = (
            <Box key={`p${i}`} flexDirection="column">
              <Text size="caption" color={LABEL_COLOR}>
                {[part.label, part.meta].filter(Boolean).join(' · ') || ' '}
              </Text>
              <Text size="footnote" tabular>
                {part.pieces.map((piece, j) => (
                  <Text
                    key={`q${j}`}
                    color={TONE_COLOR[piece.tone]}
                    weight={j === 0 ? 'semibold' : 'regular'}
                  >
                    {j > 0 && !piece.tight ? ' ' : ''}
                    {piece.text}
                  </Text>
                ))}
              </Text>
            </Box>
          )
          if (!part.divider) return [column]
          // One rule glyph per row, sized like the row beside it, so the two
          // read as a single vertical line.
          const rule = (
            <Box key={`d${i}`} flexDirection="column">
              <Text size="caption" color={DIVIDER_COLOR}>│</Text>
              <Text size="footnote" color={DIVIDER_COLOR}>│</Text>
            </Box>
          )
          return [rule, column]
        })}
      </Box>
    )
  })
}
