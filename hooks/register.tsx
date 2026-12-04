import { atom, read, update } from 'claude-code'
import type { Color, EngineInterface, Register, RenderNode, VcsDetectResult } from 'claude-code'

import type { Band, Cell, Gauges, Part, Piece, QuotaTone, Tone, UsageRow, WindowTone } from '../types'

type Ttl = '5m' | '1h'

type Line = {
  // When the last main-thread request that touched the cache was sent: the
  // cache lifetime counts from the request's start, not from its response.
  cacheAt: number | null
  cacheTtl: Ttl | null
  isCacheEmpty: boolean
  // What the last full refresh found; the cache column is redrawn on every tick.
  workspace: Part[]
  claude: UsageRow | null
  codexRow: UsageRow | null
  context: Cell | null
  // The same three on 10-cell gauges, for a narrow band.
  narrow: { claude: UsageRow | null; codexRow: UsageRow | null; context: Cell | null }
  drawnCache: string | null
  codex: CodexCache
  // The Claude quota last written for the Codex footer, to skip unchanged writes.
  sharedUsage: string | null
  // The last Claude quota reading. `$.session.usage().rateLimits` holds only what
  // the last API response reported and comes back empty between turns, so the
  // 30 s refresh keeps this reading instead of dropping the claude row.
  claudeLimits: ClaudeLimits | null
  active: ActiveRepo
}

// A Claude quota reading and when it was taken (ms), from `$.session.usage()`
// or from claude-limits.json, which every session and the terminal line write.
type ClaudeLimits = { at: number; five: RateWindow; week: RateWindow }

// The repository the session's file tools reached into last. A session opened
// on a parent folder (a workspace holding several repositories) works in one
// of them at a time, and the band follows it. `seen` is the newest transcript
// row read; `roots` caches each folder's repository root (null: not in one).
type ActiveRepo = { root: string | null; seen: string | undefined; roots: Map<string, string | null> }

function emptyActive(): ActiveRepo {
  return { root: null, seen: undefined, roots: new Map() }
}

// Claude's quota for the Codex footer (codex/statusline-mcp.cjs): the same file
// and shape cli/statusline.cjs leaves, so the footer has it from a desktop
// session too, not only once a terminal session drew its status line.
const SHARED_USAGE_DIR = 'cache-statusline-cli'
const SHARED_USAGE_FILE = 'claude-limits.json'
// The quota the Codex footer last got from the server, beside it.
const SHARED_CODEX_FILE = 'codex-limits.json'

// A reset this close reads in yellow.
const SOON_MS = 15 * 60_000

type CodexWindow = { percent: number; resetsAt: number }
type CodexSnapshot = { at: number; five: CodexWindow | null; week: CodexWindow | null }
// The newest rollout file as last read: it is read again only when it changes.
type CodexCache = { file: string | null; size: number; snapshot: CodexSnapshot | null; limitedAt: number | null }
// What one rollout says: its last quota record, and when a turn after it was
// refused for running out of quota.
type CodexRead = { snapshot: CodexSnapshot | null; limitedAt: number | null }

const EMPTY_BAND: Band = { workspace: [], usage: [], context: null, cache: null }
const bandAtom = atom({ plugin: 'cache-statusline', key: 'band' } as const, EMPTY_BAND)

const TTL_MS: Record<Ttl, number> = { '5m': 5 * 60_000, '1h': 60 * 60_000 }
const DAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']

// Dracula palette, matching the terminal status line's theme.
const TONE_COLOR: Record<Tone, Color> = {
  folder: '#bd93f9',
  // The part of the folder before the repository: the same purple, darker.
  folderParent: '#8a6fc0',
  branch: '#ff79c6',
  changes: '#ffb86c',
  // Lines added and removed, in git's colours.
  added: '#50fa7b',
  removed: '#ff5555',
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
  // The cache gauge's last tenth (about to go cold); its other levels are q2..q10.
  chill: '#8be9fd',
  // The triangle pointing at where the 5h/week window's time stands, and the
  // cells that place it, drawn with zero alpha.
  paceMark: '#f8f8f2',
  hidden: 'rgba(0, 0, 0, 0)',
  // The last commit's subject.
  commit: '#f8f8f2',
  // The quota rows' names.
  claude: '#d97757',
  codex: '#8be9fd',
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
  // Twenty levels for the band's 20-cell 5h/week gauges: q1..q10 interpolated
  // evenly (w1 = q1, w20 = q10), so the colour moves with every cell.
  w1: '#ffe066',
  w2: '#ffd95f',
  w3: '#ffd358',
  w4: '#ffcc51',
  w5: '#ffc54a',
  w6: '#ffbf47',
  w7: '#ffb845',
  w8: '#ffb144',
  w9: '#ffaa43',
  w10: '#ffa243',
  w11: '#ff9842',
  w12: '#ff8e41',
  w13: '#ff8340',
  w14: '#ff793f',
  w15: '#ff6e3e',
  w16: '#ff643d',
  w17: '#ff593c',
  w18: '#ff4f3c',
  w19: '#ff453b',
  w20: '#ff3b3b',
}
const LABEL_COLOR: Color = '#6272a4'
// The quota rows' names, the same in the terminal status line and the Codex footer.
const ROW_COLOR: Record<string, Color> = { claude: TONE_COLOR.claude, codex: TONE_COLOR.codex }

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function minutesLeft(ms: number): string {
  const mins = Math.max(0, Math.ceil(ms / 60_000))
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return h ? `${h}h${pad(m)}` : `${m}p`
}

// "47:05", or "1:00:00" from an hour up.
function clockLeft(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

// Cells of the gauges. Every band gauge (5h, week, context, cache) has 20, so
// the grid's gauges share one width; the CLI and Codex keep 10.
const QUOTA_CELLS = 10
const WINDOW_CELLS = 20
const BAR_CELLS = 20
// A band narrower than this (viewport columns) draws the 10-cell gauges by the
// terminal line's rules: the 20-cell grid beside the workspace takes ~130.
const WIDE_MIN_COLUMNS = 130
const LEVEL_TONES: QuotaTone[] = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10']
const WINDOW_TONES: WindowTone[] = [
  'w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9', 'w10',
  'w11', 'w12', 'w13', 'w14', 'w15', 'w16', 'w17', 'w18', 'w19', 'w20',
]

// 10 cells (10% each): cell n lights once the percent passes 10n − 5, so 66%
// lights 7, 95% still 9, only 96–100% fills, up to 5% none.
// 20 cells (5% each, the band's 5h/week): cell n lights once the percent
// reaches 5n (floor), so 65–69% light 13, 70% 14, under 5% none, 100% full.
function filledCells(percent: number, cells = QUOTA_CELLS): number {
  if (cells === QUOTA_CELLS) return Math.min(cells, Math.max(0, Math.ceil((percent - 5) / 10)))
  const step = 100 / cells
  return Math.min(cells, Math.max(0, Math.floor(percent / step)))
}

// The lit cells and the percent take the colour of the current level; 0% none.
function usageTone(percent: number): Tone {
  const filled = filledCells(percent)
  return (filled && LEVEL_TONES[filled - 1]) || 'ok'
}

// "74K", "1M": a token count in thousands, or millions from a million up.
function tokensText(n: number): string {
  if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`
  return `${Math.round(n / 1000)}K`
}

function isResetSoon(at: number | null | undefined, now: number): boolean {
  return typeof at === 'number' && isFinite(at) && at > now && at - now < SOON_MS
}

function parseTime(iso: string | undefined): number | null {
  const at = iso ? Date.parse(iso) : NaN
  return isFinite(at) ? at : null
}

// A short gauge (filled cells in the usage tone, the rest dim), the percent
// and when the window resets, in yellow once the reset is near.
// 10 cells: the colour of the 10-level scale. 20 cells: the colour of the last
// lit cell (w1..w20), so the colour and the cells change at the same 5% steps.
// No cell lit: the percent in white.
// With `elapsed` (how far through its window the quota is, 0..1), `mark` is
// the gauge cell where the window's time stands: what an even pace would
// have used by now. The band points a triangle at it; lit cells past it are
// use ahead of that pace.
function usageCell(percent: number, meta?: string, isSoon = false, cells = QUOTA_CELLS, elapsed: number | null = null): Cell {
  const filled = filledCells(percent, cells)
  const tone: Tone =
    cells === WINDOW_CELLS ? ((filled > 0 && WINDOW_TONES[filled - 1]) || 'ok') : usageTone(percent)
  const gauge: Piece[] = []
  if (filled > 0) gauge.push({ text: '▰'.repeat(filled), tone })
  if (filled < cells) gauge.push({ text: '▱'.repeat(cells - filled), tone: 'track', tight: filled > 0 })
  const mark = elapsed === null ? undefined : Math.min(cells - 1, Math.floor(elapsed * cells))
  return { gauge, percent: { text: `${percent}%`, tone }, meta, isSoon, mark }
}

// Gauge cells a window's name covers on a triangle line, with room to spare:
// the caption text is smaller than the gauge cells. A triangle short of that
// takes the name's place, and the name moves before it.
const NAME_CELLS: Record<string, number> = { '5h': 2, week: 4 }

// A triangle line for a gauge: `mark` gauge cells drawn fully transparent, so
// they take the cells' exact width, then the triangle over cell `mark`.
function markPieces(mark: number, glyph: string): Piece[] {
  const pieces: Piece[] = []
  if (mark > 0) pieces.push({ text: '▰'.repeat(mark), tone: 'hidden' })
  pieces.push({ text: glyph, tone: 'paceMark', tight: mark > 0 })
  return pieces
}

const FIVE_HOUR_MS = 5 * 3_600_000
const WEEK_MS = 7 * 86_400_000

// How far through its window a quota is, 0..1, from when the window resets;
// null when that is unknown or already passed.
function elapsedShare(resetsAt: number | null, windowMs: number, now: number): number | null {
  if (resetsAt === null || resetsAt <= now) return null
  const left = resetsAt - now
  return left > windowMs ? 0 : 1 - left / windowMs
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

// A part's first piece is bold, except in the folder column, where only the
// repository's name is (its darker prefix stays regular).
function isBoldPiece(pieces: Piece[], index: number): boolean {
  const piece = pieces[index]
  if (pieces.some(p => p.tone === 'folder')) return piece?.tone === 'folder'
  return index === 0
}

function fiveHourReset(iso: string | undefined, now: number): string | undefined {
  if (!iso) return undefined
  const at = Date.parse(iso)
  if (!isFinite(at)) return undefined
  return `còn ${minutesLeft(at - now)}`
}

// "T4 09/12 13h05", "CN 13/12 15h00": weekday, date and a two-digit minute.
// The week column's header already says what resets.
function weekLabel(at: number): string {
  const d = new Date(at)
  const date = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`
  return `${DAYS[d.getDay()]} ${date} ${d.getHours()}h${pad(d.getMinutes())}`
}

function weekReset(iso: string | undefined): string | undefined {
  if (!iso) return undefined
  const at = Date.parse(iso)
  return isFinite(at) ? weekLabel(at) : undefined
}

const CODEX_LOOKBACK_DAYS = 7
// The last rate-limit record sits near the end of a rollout file.
const CODEX_TAIL_BYTES = 512 * 1024

function codexWindow(raw: unknown): CodexWindow | null {
  const w = raw as { used_percent?: unknown; resets_at?: unknown } | null
  if (!w || typeof w.used_percent !== 'number' || typeof w.resets_at !== 'number') return null
  return { percent: w.used_percent, resetsAt: w.resets_at * 1000 }
}

// Codex refuses a turn with this message once a window runs out; the refusal
// carries no quota record, so the last record still shows the window short of full.
const CODEX_LIMIT_MESSAGE = /usage limit/i

// A turn Codex ended because the quota ran out, as its time, or null.
function codexLimitAt(event: any): number | null {
  const message = event?.payload?.error?.message
  if (event?.payload?.type !== 'task_complete' || typeof message !== 'string') return null
  if (!CODEX_LIMIT_MESSAGE.test(message)) return null
  const at = Date.parse(event.timestamp)
  return isFinite(at) ? at : null
}

// The latest Codex rate-limit record in one rollout's text, and the latest
// refusal for quota after it.
function lastCodexSnapshot(text: string): CodexRead {
  const lines = text.split('\n')
  let limitedAt: number | null = null
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i] ?? ''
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
    } catch {
      // A record still being written; the next refresh reads it whole.
    }
  }
  return { snapshot: null, limitedAt }
}

// A refusal newer than the snapshot means a window ran out after it: the
// fuller of the windows still open at that moment is the one that did.
function exhaustCodex(snapshot: CodexSnapshot | null, limitedAt: number | null): CodexSnapshot | null {
  if (!snapshot || limitedAt === null || limitedAt <= snapshot.at) return snapshot
  const open = (w: CodexWindow | null) => (w !== null && w.resetsAt > limitedAt ? w : null)
  const five = open(snapshot.five)
  const week = open(snapshot.week)
  if (!five && !week) return snapshot
  const isWeek = week !== null && (five === null || week.percent > five.percent)
  return isWeek
    ? { ...snapshot, at: limitedAt, week: { ...week, percent: 100 } }
    : { ...snapshot, at: limitedAt, five: { ...five!, percent: 100 } }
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

// The Codex footer's shared quota, or null: fresher than the rollouts while
// Codex is open, since a rollout is written only on a turn.
async function sharedCodexSnapshot($: EngineInterface): Promise<CodexSnapshot | null> {
  const root = await tempRoot($)
  if (!root) return null
  try {
    const text = await $.fs.read(`${root}/${SHARED_USAGE_DIR}/${SHARED_CODEX_FILE}`)
    const saved = typeof text === 'string' ? JSON.parse(text) : null
    const limits = saved?.rate_limits
    if (typeof saved?.at !== 'number' || !limits) return null
    return { at: saved.at, five: codexWindow(limits.primary), week: codexWindow(limits.secondary) }
  } catch {
    return null
  }
}

// The newer of the newest rollout's last record and the footer's shared quota,
// marked full when Codex has since refused a turn for quota.
async function readCodex($: EngineInterface, cache: CodexCache, now: number): Promise<CodexSnapshot | null> {
  const fromRollout = await readRollout($, cache, now)
  const shared = await sharedCodexSnapshot($)
  const newest = !fromRollout || !shared ? fromRollout ?? shared : shared.at > fromRollout.at ? shared : fromRollout
  return exhaustCodex(newest, cache.limitedAt)
}

async function readRollout($: EngineInterface, cache: CodexCache, now: number): Promise<CodexSnapshot | null> {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (!home) return null
  const file = await newestCodexRollout($, `${home.replace(/\\/g, '/')}/.codex/sessions`, now)
  if (!file) return cache.snapshot
  if (file.path === cache.file && file.size === cache.size) return cache.snapshot

  const offset = Math.max(0, file.size - CODEX_TAIL_BYTES)
  const text = await $.fs.read(file.path, { offset, length: file.size - offset })
  const read = typeof text === 'string' ? lastCodexSnapshot(text) : { snapshot: null, limitedAt: null }
  cache.file = file.path
  cache.size = file.size
  // A newer rollout without a quota record yet keeps the older snapshot; a run
  // refused for quota writes no record, only the refusal.
  if (read.snapshot) cache.snapshot = read.snapshot
  if (read.limitedAt !== null) cache.limitedAt = Math.max(cache.limitedAt ?? 0, read.limitedAt)
  return cache.snapshot
}

// The Codex row of the usage table. A window whose reset has passed since
// Codex last ran has started over, so it reads as 0%.
function codexRow(snapshot: CodexSnapshot, now: number, cells = WINDOW_CELLS): UsageRow | null {
  const { five, week } = snapshot
  if (!five && !week) return null
  const fiveLive = five !== null && five.resetsAt > now
  const weekLive = week !== null && week.resetsAt > now
  return {
    label: 'codex',
    five: five
      ? usageCell(
          fiveLive ? Math.round(five.percent) : 0,
          fiveLive ? `còn ${minutesLeft(five.resetsAt - now)}` : 'đã reset',
          isResetSoon(five.resetsAt, now),
          cells,
          fiveLive ? elapsedShare(five.resetsAt, FIVE_HOUR_MS, now) : null,
        )
      : null,
    week: week
      ? usageCell(
          weekLive ? Math.round(week.percent) : 0,
          weekLive ? weekLabel(week.resetsAt) : 'đã reset',
          isResetSoon(week.resetsAt, now),
          cells,
          weekLive ? elapsedShare(week.resetsAt, WEEK_MS, now) : null,
        )
      : null,
  }
}

// The cache drains like the quota gauge fills: twenty cells, one per
// twentieth of the lifetime left (3 minutes of 1h, 15 seconds of 5m), red
// right after a send, stepping through the band's quota colours down to cyan
// in the last tenth; the clock takes the same colour. Cold: an empty gauge and
// "cold".
const CACHE_TONES: Tone[] = ['chill', 'chill', ...WINDOW_TONES.slice(2)]
// 10 cells, as on the terminal line: one per tenth, q10 down to q2, the last chill.
const CACHE_TONES_10: Tone[] = ['chill', ...LEVEL_TONES.slice(1)]

function cacheGauge(left: number, ttlMs: number, cells = BAR_CELLS): Piece[] {
  const filled = Math.min(cells, Math.max(1, Math.ceil((left / ttlMs) * cells)))
  const tone = (cells === BAR_CELLS ? CACHE_TONES : CACHE_TONES_10)[filled - 1] ?? 'chill'
  const pieces: Piece[] = [{ text: '▰'.repeat(filled), tone }]
  if (filled < cells) pieces.push({ text: '▱'.repeat(cells - filled), tone: 'track', tight: true })
  pieces.push({ text: clockLeft(left), tone })
  return pieces
}

function coldPieces(cells: number): Piece[] {
  return [{ text: '▱'.repeat(cells), tone: 'track' }, { text: 'cold', tone: 'cold' }]
}

function cachePart(line: Line, now: number, cells = BAR_CELLS): Part {
  const cold = coldPieces(cells)
  if (line.cacheAt === null) return { label: 'cache', pieces: [{ text: '--', tone: 'muted' }] }
  if (line.isCacheEmpty) return { label: 'cache', meta: 'không ghi', pieces: cold }
  // Lifetime unknown (provider did not report it): assume the shorter one and
  // mark it as approximate. The usual 1h needs no mention; 5m does.
  const ttl = line.cacheTtl ?? '5m'
  const meta = line.cacheTtl === '1h' ? undefined : line.cacheTtl ? ttl : `~${ttl}`
  const left = line.cacheAt + TTL_MS[ttl] - now
  if (left <= 0) return { label: 'cache', meta, pieces: cold }
  return { label: 'cache', meta, pieces: cacheGauge(left, TTL_MS[ttl], cells) }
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

// The last commit: subject (cut), short hash and how long ago, then whether
// it is pushed (`sync`); null when the repository has none yet.
const COMMIT_MAX = 40

function ageText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}p`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)} ngày`
}

async function commitPart($: EngineInterface, root: string, now: number, sync: Piece[]): Promise<Part | null> {
  try {
    const { exitCode, stdout } = await $.process.run(['git', 'log', '-1', '--format=%h%x00%ct%x00%s'], {
      cwd: root,
      timeoutMs: 5_000,
    })
    if (exitCode !== 0) return null
    const [hash, time, subject] = stdout.trim().split('\0')
    if (!hash || !subject) return null
    const meta = `${hash} · ${ageText(now - Number(time) * 1000)}`
    return { label: 'commit', meta, metaPieces: sync, pieces: [{ text: endCut(subject, COMMIT_MAX), tone: 'commit' }] }
  } catch {
    return null
  }
}

// Path arguments of the file tools (Read, Edit, Write, NotebookEdit, Grep,
// Glob). Shell commands are not parsed: guessing paths from them misleads.
const FILE_KEYS = ['file_path', 'notebook_path']
const DIR_KEYS = ['path']
// How far back a session's first read looks for a file tool call.
const ACTIVE_SEED_ROWS = 60
// New folders resolved per refresh, so a burst of reads never stalls the band.
const ACTIVE_LOOKUPS_MAX = 8

function isAbsolute(p: string): boolean {
  return /^[A-Za-z]:\//.test(p) || p.startsWith('/')
}

function parentDir(p: string): string {
  const cut = p.lastIndexOf('/')
  return cut > 0 ? p.slice(0, cut) : p
}

// The folders one tool call names, in forward slashes, relative paths taken
// from the session folder.
function toolDirs(input: Record<string, unknown> | undefined, cwd: string): string[] {
  if (!input) return []
  const dirs: string[] = []
  for (const key of [...FILE_KEYS, ...DIR_KEYS]) {
    const raw = input[key]
    if (typeof raw !== 'string' || !raw.trim()) continue
    let p = raw.trim().replace(/\\/g, '/')
    if (!isAbsolute(p)) p = `${cwd.replace(/\\/g, '/')}/${p}`
    dirs.push(FILE_KEYS.includes(key) ? parentDir(p) : p.replace(/\/+$/, ''))
  }
  return dirs
}

async function repoRoot($: EngineInterface, active: ActiveRepo, dir: string, budget: { left: number }) {
  const key = dir.toLowerCase()
  if (active.roots.has(key)) return active.roots.get(key) ?? null
  if (budget.left <= 0) return null
  budget.left--
  let root: string | null = null
  try {
    const copy = await $.vcs.detect({ path: dir })
    root = copy?.root ?? null
  } catch {}
  active.roots.set(key, root)
  return root
}

// Reads the transcript rows added since the last refresh and moves the active
// repository to the last one a file tool touched. Paths outside any
// repository (downloads, temp files) leave it where it was.
async function trackActiveRepo($: EngineInterface, active: ActiveRepo, cwd: string): Promise<void> {
  const rows = await $.session.messages(active.seen === undefined ? { last: ACTIVE_SEED_ROWS } : { after: active.seen })
  if ('deny' in rows) {
    active.seen = undefined
    return
  }
  const budget = { left: ACTIVE_LOOKUPS_MAX }
  for (const row of rows) {
    if (row.role !== 'assistant') continue
    for (const use of row.toolUses ?? []) {
      for (const dir of toolDirs(use.input, cwd)) {
        const root = await repoRoot($, active, dir, budget)
        if (root) active.root = root
      }
    }
  }
  active.seen = rows.at(-1)?.uuid ?? active.seen
}

function startsWithPath(parts: string[], prefix: string[]): boolean {
  return prefix.length <= parts.length && prefix.every((seg, i) => parts[i]?.toLowerCase() === seg.toLowerCase())
}

// The folder column. Inside the repository: "<repo>/<sub/folder>". A
// repository below the session folder: "<session folder>/<path to it>"; one
// elsewhere: "<its parent>/<repo>". The leading part takes a darker purple so
// the repository's name stands out.
function folderPieces(cwd: string, root: string | null): Piece[] {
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

function endCut(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

async function workspaceParts($: EngineInterface, line: Line): Promise<Part[]> {
  const cwd = await $.session.cwd()
  try {
    await trackActiveRepo($, line.active, cwd)
  } catch {}
  let copy: VcsDetectResult = null
  try {
    copy = await $.vcs.detect({ path: line.active.root ?? cwd })
  } catch {}

  const parts: Part[] = [{ label: 'folder', pieces: folderPieces(cwd, copy?.root ?? null) }]
  // Says so outright, so a missing branch never reads as the band failing.
  if (!copy) return [...parts, { label: 'branch', pieces: [{ text: 'không git', tone: 'muted' }] }]

  const branch = middleCut(copy.branch ?? copy.revision?.slice(0, 7) ?? '?', BRANCH_MAX)
  const branchPieces: Piece[] = [{ text: branch, tone: 'branch' }]
  try {
    const diff = await $.vcs.diff({ path: copy.root, vcs: copy.vcs, base: 'head', isStatOnly: true })
    if (diff.files) {
      const count = diff.files.length
      branchPieces.push(count > 0 ? { text: `±${count} file`, tone: 'changes' } : { text: 'sạch', tone: 'clean' })
      // Lines not yet committed, where the diff counts them.
      const added = diff.files.reduce((sum, f) => sum + f.added, 0)
      const removed = diff.files.reduce((sum, f) => sum + f.removed, 0)
      if (added + removed > 0) branchPieces.push({ text: `+${added}`, tone: 'added' }, { text: `−${removed}`, tone: 'removed' })
    }
  } catch {}
  // Pushed or not belongs to the commit: it follows the hash and age on the
  // commit's caption line, leaving the branch line what is not yet committed.
  // No commit yet: it stays on the branch line.
  const sync = copy.vcs === 'git' ? await syncPieces($, copy.root) : []
  const commit = copy.vcs === 'git' ? await commitPart($, copy.root, await $.clock.now(), sync) : null
  parts.push({ label: 'branch', pieces: commit ? branchPieces : [...branchPieces, ...sync] })
  if (commit) parts.push(commit)
  return parts
}

type RateWindow = { percentUsed: number; resetsAt?: string } | undefined

// Writes { at, rate_limits: { five_hour, seven_day } } (used_percentage,
// resets_at in seconds) as cli/statusline.cjs does, through a temporary file so
// a reader never meets it half written. Account-wide, so any session may write
// it; a failure only leaves the Codex footer older.
async function shareUsage($: EngineInterface, line: Line, now: number, five: RateWindow, week: RateWindow): Promise<void> {
  const toWindow = (w: RateWindow) => {
    if (!w) return undefined
    const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN
    return { used_percentage: w.percentUsed, resets_at: isFinite(at) ? Math.floor(at / 1000) : undefined }
  }
  const limits = JSON.stringify({ five_hour: toWindow(five), seven_day: toWindow(week) })
  if (limits === line.sharedUsage) return
  try {
    await writeShared($, SHARED_USAGE_FILE, `{"at":${now},"rate_limits":${limits}}`)
    line.sharedUsage = limits
  } catch {}
}

// %TEMP% with forward slashes, where cli/statusline.cjs keeps its files.
async function tempRoot($: EngineInterface): Promise<string | null> {
  const tmp = (await $.env.get('TEMP')) ?? (await $.env.get('TMP')) ?? (await $.env.get('TMPDIR'))
  return tmp ? tmp.replace(/\\/g, '/').replace(/\/+$/, '') : null
}

// claude-limits.json as shareUsage and cli/statusline.cjs write it, or null.
async function sharedClaudeLimits($: EngineInterface): Promise<ClaudeLimits | null> {
  const root = await tempRoot($)
  if (!root) return null
  try {
    const text = await $.fs.read(`${root}/${SHARED_USAGE_DIR}/${SHARED_USAGE_FILE}`)
    const saved = typeof text === 'string' ? JSON.parse(text) : null
    const limits = saved?.rate_limits
    if (typeof saved?.at !== 'number' || !limits) return null
    const toWindow = (w: { used_percentage?: unknown; resets_at?: unknown } | undefined): RateWindow => {
      if (typeof w?.used_percentage !== 'number') return undefined
      const resetsAt = typeof w.resets_at === 'number' ? new Date(w.resets_at * 1000).toISOString() : undefined
      return { percentUsed: w.used_percentage, resetsAt }
    }
    return { at: saved.at, five: toWindow(limits.five_hour), week: toWindow(limits.seven_day) }
  } catch {
    return null
  }
}

// A kept reading with the windows that have reset by now left out: their
// percent belongs to the window that ended. Null once nothing is left.
function unexpired(limits: ClaudeLimits | null, now: number): ClaudeLimits | null {
  if (!limits) return null
  const keep = (w: RateWindow): RateWindow => {
    const at = parseTime(w?.resetsAt)
    return w && at !== null && at > now ? w : undefined
  }
  const five = keep(limits.five)
  const week = keep(limits.week)
  return five || week ? { at: limits.at, five, week } : null
}

async function writeShared($: EngineInterface, name: string, body: string): Promise<void> {
  const root = await tempRoot($)
  if (!root) return
  const tmp = `${root}/${name}.cache-statusline-band`
  await $.fs.write(tmp, body)
  // rename creates the folder when no terminal session has made it yet.
  await $.fs.rename(tmp, `${root}/${SHARED_USAGE_DIR}/${name}`)
}

async function refresh($: EngineInterface, line: Line): Promise<void> {
  const now = await $.clock.now()
  let workspace: Part[] = []
  let claude: UsageRow | null = null
  let context: Cell | null = null
  let claudeNarrow: UsageRow | null = null
  let contextNarrow: Cell | null = null

  try {
    workspace = await workspaceParts($, line)
  } catch {}

  let live: ClaudeLimits | null = null
  try {
    const usage = await $.session.usage()
    const { rateLimits } = usage
    // This session's context window: the share the last request filled, and
    // its tokens over the window; none before the first response.
    const ctx = usage.context
    if (typeof ctx?.percent === 'number') {
      const meta = `${tokensText(ctx.tokens ?? 0)}/${tokensText(ctx.window)}`
      context = usageCell(Math.round(ctx.percent), meta, false, WINDOW_CELLS)
      contextNarrow = usageCell(Math.round(ctx.percent), meta, false, QUOTA_CELLS)
    }
    const five = rateLimits.find(r => r.kind === 'five_hour')
    const week = rateLimits.find(r => r.kind === 'seven_day')
    if (five || week) {
      live = { at: now, five, week }
      await shareUsage($, line, now, five, week)
    }
  } catch {}

  try {
    // No reading now (between turns, or usage() failed): the newer of this
    // session's last one and the shared file, minus the windows already reset.
    let limits = live
    if (!limits) {
      const shared = await sharedClaudeLimits($)
      const kept = line.claudeLimits
      limits = unexpired(!kept || (shared && shared.at > kept.at) ? shared : kept, now)
    }
    line.claudeLimits = limits
    if (limits) {
      const { five, week } = limits
      const claudeRow = (cells: number): UsageRow => ({
        label: 'claude',
        five: five
          ? usageCell(
              Math.round(five.percentUsed),
              fiveHourReset(five.resetsAt, now),
              isResetSoon(parseTime(five.resetsAt), now),
              cells,
              elapsedShare(parseTime(five.resetsAt), FIVE_HOUR_MS, now),
            )
          : null,
        week: week
          ? usageCell(
              Math.round(week.percentUsed),
              weekReset(week.resetsAt),
              isResetSoon(parseTime(week.resetsAt), now),
              cells,
              elapsedShare(parseTime(week.resetsAt), WEEK_MS, now),
            )
          : null,
      })
      claude = claudeRow(WINDOW_CELLS)
      claudeNarrow = claudeRow(QUOTA_CELLS)
    }
  } catch {}

  let codex: UsageRow | null = null
  let codexNarrow: UsageRow | null = null
  try {
    const snapshot = await readCodex($, line.codex, now)
    if (snapshot) {
      codex = codexRow(snapshot, now, WINDOW_CELLS)
      codexNarrow = codexRow(snapshot, now, QUOTA_CELLS)
    }
  } catch {}

  line.workspace = workspace
  line.claude = claude
  line.codexRow = codex
  line.context = context
  line.narrow = { claude: claudeNarrow, codexRow: codexNarrow, context: contextNarrow }
  line.drawnCache = null
  await drawCache($, line)
}

// The cache countdown moves every second while the rest of the band refreshes
// every 30 s; it redraws only when its own text changes.
async function drawCache($: EngineInterface, line: Line): Promise<void> {
  const now = await $.clock.now()
  const cache = cachePart(line, now, BAR_CELLS)
  const cacheNarrow = cachePart(line, now, QUOTA_CELLS)
  const key = JSON.stringify([cache, cacheNarrow])
  if (key === line.drawnCache) return
  line.drawnCache = key
  const rows = (...list: (UsageRow | null)[]) => list.filter((row): row is UsageRow => row !== null)
  const usage = rows(line.claude, line.codexRow)
  const narrow: Gauges = { usage: rows(line.narrow.claude, line.narrow.codexRow), context: line.narrow.context, cache: cacheNarrow }
  await update($, bandAtom, () => ({ workspace: line.workspace, usage, context: line.context, cache, narrow }))
}

export const register: Register = on => {
  const line: Line = {
    cacheAt: null,
    cacheTtl: null,
    isCacheEmpty: false,
    workspace: [],
    claude: null,
    codexRow: null,
    context: null,
    narrow: { claude: null, codexRow: null, context: null },
    drawnCache: null,
    codex: { file: null, size: 0, snapshot: null, limitedAt: null },
    sharedUsage: null,
    claudeLimits: null,
    active: emptyActive(),
  }
  let cancelTicks: (() => void) | null = null

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    // Clears the bottom-bar line an earlier version of this mod pinned.
    $.ui.status(undefined)
    line.active = emptyActive()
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

    const stored = await read($, bandAtom)
    // An earlier version stored another shape; skip it until refreshed.
    const band: Band = Array.isArray(stored?.usage) && Array.isArray(stored?.workspace) ? stored : EMPTY_BAND
    // Too narrow for the 20-cell grid beside the workspace (the chat column
    // has a width of its own): the 10-cell gauges, by the terminal line's rules.
    const isNarrow = band.narrow !== undefined && (e.viewport?.columns ?? Infinity) < WIDE_MIN_COLUMNS
    const gauges: Gauges = isNarrow && band.narrow ? band.narrow : band
    const { workspace } = band
    const { usage, cache } = gauges
    const context = gauges.context ?? null
    if (e.props.hasSurvey || (workspace.length === 0 && usage.length === 0 && !cache)) return next(e)

    const { Box, Text } = $.ui.resolve(e)

    const caption = (key: string, text: string) => (
      <Text key={key} size="caption" color={LABEL_COLOR}>{text || ' '}</Text>
    )
    // A part's caption line: the meta, then its pieces in their colours; one
    // row, cut at the edge like the figures under it.
    const metaLine = (key: string, part: Part) =>
      part.metaPieces?.length ? (
        <Text key={key} size="caption" color={LABEL_COLOR} wrap="truncate-end">
          {part.meta ?? ''}
          {part.metaPieces.map((piece, j) => (
            <Text key={`m${j}`} color={TONE_COLOR[piece.tone]}>{(part.meta || j > 0) && !piece.tight ? ' ' : ''}{piece.text}</Text>
          ))}
        </Text>
      ) : (
        caption(key, part.meta ?? ' ')
      )
    const pieceLine = (key: string, pieces: Piece[], isFirstBold = true, isOneLine = false) => (
      <Text key={key} size="footnote" tabular wrap={isOneLine ? 'truncate-end' : undefined}>
        {pieces.length === 0
          ? ' '
          : pieces.map((piece, j) => (
              <Text
                key={`q${j}`}
                color={TONE_COLOR[piece.tone]}
                weight={isFirstBold && isBoldPiece(pieces, j) ? 'semibold' : 'regular'}
              >
                {j > 0 && !piece.tight ? ' ' : ''}
                {piece.text}
              </Text>
            ))}
      </Text>
    )
    const plainLine = (key: string, text: string, color: Color) => (
      <Text key={key} size="footnote" tabular color={color}>{text || ' '}</Text>
    )

    // A triangle line: the window's name and a ▼ over cell `mark`, floating
    // (position absolute) over `base`, which keeps the line's height. The name
    // starts the gauge; while the ▼ stands in its cells, the name slides left
    // with it, ending one gap before it, past the gauge's start if need be:
    // a zero-width box just before the ▼ holds the name right-aligned to it,
    // so the gap stays one step whatever width the caption text takes.
    const nameMark = (key: string, name: string, mark: number | undefined, base: RenderNode) => (
      <Box key={key} position="relative">
        {base}
        {mark !== undefined ? (
          <Box position="absolute" top={0} left={0}>
            {pieceLine('m', markPieces(mark, '▼'), false)}
          </Box>
        ) : null}
        {mark === undefined || mark >= (NAME_CELLS[name] ?? 0) ? (
          <Box position="absolute" top={0} left={0}>
            {caption('c', name)}
          </Box>
        ) : (
          <Box position="absolute" top={0} left={0} flexDirection="row">
            {mark > 0 ? pieceLine('h', [{ text: '▰'.repeat(mark), tone: 'hidden' }], false) : null}
            <Box position="relative" width={0}>
              <Box position="absolute" top={0} right={0} paddingRight="xs">
                {caption('c', name)}
              </Box>
            </Box>
          </Box>
        )}
      </Box>
    )

    // This session's own figures head the grid: context (the share of the
    // context window the last request filled) over the 5h columns, the prompt
    // cache over the week columns. "--" where there is nothing yet.
    const dash: Piece = { text: '--', tone: 'muted' }
    const cacheLabel = cache ? [cache.label, cache.meta].filter(Boolean).join(' · ') : 'cache'
    const cachePieces: Piece[] = cache && cache.pieces.length > 0 ? cache.pieces : [dash]
    type Lead = { label: string; gauge: Piece[]; percent?: Piece; meta?: string }
    const contextLead: Lead = context
      ? { label: 'context', gauge: context.gauge, percent: context.percent, meta: context.meta }
      : { label: 'context', gauge: [dash] }
    // The cache's clock (or "cold") stands in the percent column, level with
    // the quota percents.
    const cacheLead: Lead =
      cachePieces.length > 1
        ? { label: cacheLabel, gauge: cachePieces.slice(0, -1), percent: cachePieces[cachePieces.length - 1] }
        : { label: cacheLabel, gauge: cachePieces }

    // One window (5h or week) as three columns: gauge, percent right-aligned,
    // the reset. Each row is two lines: a caption line, then the figures. The
    // first row is the session's (`lead`); each quota row's caption line holds
    // the window's name and a ▼ where that row's window time stands (Claude
    // and Codex reset apart). Every column takes every line, blank where it
    // has nothing, so the rows stay level.
    const windowColumns = (key: string, header: string, pick: (row: UsageRow) => Cell | null, lead: Lead) => (
      <Box key={key} flexDirection="row" columnGap="xs" flexShrink={0}>
        <Box flexDirection="column">
          {caption('lc', lead.label)}
          {pieceLine('lv', lead.gauge, false)}
          {usage.flatMap((row, k) => {
            const cell = pick(row)
            return [
              nameMark(`c${k}`, header, cell?.mark, caption('b', ' ')),
              cell ? pieceLine(`g${k}`, cell.gauge, false) : plainLine(`g${k}`, '–', TONE_COLOR.muted),
            ]
          })}
        </Box>
        <Box flexDirection="column" alignItems="flex-end">
          {caption('lc', ' ')}
          {lead.percent ? pieceLine('lv', [lead.percent]) : plainLine('lv', ' ', LABEL_COLOR)}
          {usage.flatMap((row, k) => {
            const cell = pick(row)
            return [
              caption(`c${k}`, ' '),
              cell ? pieceLine(`p${k}`, [cell.percent]) : plainLine(`p${k}`, ' ', LABEL_COLOR),
            ]
          })}
        </Box>
        <Box flexDirection="column">
          {caption('lc', ' ')}
          {plainLine('lv', lead.meta ?? ' ', LABEL_COLOR)}
          {usage.flatMap((row, k) => {
            const cell = pick(row)
            return [
              caption(`c${k}`, ' '),
              plainLine(`m${k}`, cell?.meta ?? '', cell?.isSoon ? TONE_COLOR.warn : LABEL_COLOR),
            ]
          })}
        </Box>
      </Box>
    )

    // Left, where the work is: folder, branch, last commit, each named in a
    // column of its own on the line of its figures, level with a grid row
    // (context, claude, codex), as the quota rows are named; the caption line
    // above stays blank but for a part's meta (the commit's hash and age). As
    // wide as its text; the grid follows it. Short of room it gives way, each
    // line but the folder cut with an ellipsis.
    // Right, how much is left: the session's context and cache, then one row
    // per quota (claude, codex).
    // The folder is never cut: the column keeps at least its width (in
    // cells), and only the lines under it give way.
    const folderPart = workspace.find(part => part.label === 'folder')
    const folderCells = folderPart ? folderPart.pieces.reduce((sum, p) => sum + [...p.text].length, 0) : 0
    const left = (
      <Box key="left" flexDirection="row" columnGap="md" flexShrink={1} minWidth={0}>
        <Box flexDirection="column" flexShrink={0}>
          {workspace.flatMap((part, i) => [caption(`w${i}c`, ' '), plainLine(`w${i}l`, part.label ?? '', LABEL_COLOR)])}
        </Box>
        <Box flexDirection="column" flexShrink={1} minWidth={folderCells}>
          {workspace.flatMap((part, i) => [metaLine(`w${i}c`, part), pieceLine(`w${i}v`, part.pieces, true, part.label !== 'folder')])}
        </Box>
      </Box>
    )
    const grid = (
      <Box key="grid" flexDirection="row" columnGap="md" flexShrink={0}>
        <Box flexDirection="column" flexShrink={0}>
          {caption('lc', ' ')}
          {plainLine('lv', ' ', LABEL_COLOR)}
          {usage.flatMap((row, k) => [
            caption(`c${k}`, ' '),
            plainLine(`l${k}`, row.label, ROW_COLOR[row.label] ?? LABEL_COLOR),
          ])}
        </Box>
        {windowColumns('five', '5h', row => row.five, contextLead)}
        {windowColumns('week', 'week', row => row.week, cacheLead)}
      </Box>
    )

    return (
      <Box flexDirection="row" columnGap="lg">
        {left}
        {grid}
      </Box>
    )
  })
}
