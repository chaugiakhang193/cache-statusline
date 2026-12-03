export type Tone = 'folder' | 'folderParent' | 'branch' | 'changes' | 'clean' | 'ahead' | 'behind' | 'time' | 'ok' | 'warn' | 'bad' | 'muted' | 'warm' | 'cooling' | 'cold' | 'track' | 'chill' | 'paceMark' | 'hidden' | 'commit' | 'claude' | 'codex' | 'added' | 'removed' | QuotaTone | WindowTone

// The gauges' ten levels, one per cell, yellow to red.
export type QuotaTone = 'q1' | 'q2' | 'q3' | 'q4' | 'q5' | 'q6' | 'q7' | 'q8' | 'q9' | 'q10'

// The band's 20-cell 5h/week gauges: twenty levels, one per cell, the ten
// above interpolated evenly.
export type WindowTone =
  | 'w1' | 'w2' | 'w3' | 'w4' | 'w5' | 'w6' | 'w7' | 'w8' | 'w9' | 'w10'
  | 'w11' | 'w12' | 'w13' | 'w14' | 'w15' | 'w16' | 'w17' | 'w18' | 'w19' | 'w20'

// `tight` draws the piece right after the previous one, with no space between.
export type Piece = { text: string; tone: Tone; tight?: boolean }

// Drawn as two rows: `label · meta` small and dim on top, `pieces` below;
// `metaPieces` follow the meta on the top row in their own colours.
export type Part = { label?: string; meta?: string; metaPieces?: Piece[]; pieces: Piece[] }

// One quota window in the usage table: gauge, percent (right-aligned), meta;
// `isSoon` draws the meta in yellow (reset within 15 minutes); `mark`, the
// gauge cell where the window's time stands (5h/week on the band).
export type Cell = { gauge: Piece[]; percent: Piece; meta?: string; isSoon?: boolean; mark?: number }

// One row of the usage table (Claude, Codex), columns 5h and week.
export type UsageRow = { label: string; five: Cell | null; week: Cell | null }

// The band: the workspace (folder, branch, last commit) on the left; this
// session's context and cache, then the usage table, on the right.
export type Band = { workspace: Part[]; usage: UsageRow[]; context: Cell | null; cache: Part | null; narrow?: Gauges }

// The same session and quota figures on 10-cell gauges, the terminal line's
// rules, for a band too narrow for 20 cells.
export type Gauges = { usage: UsageRow[]; context: Cell | null; cache: Part | null }

declare module 'claude-code' {
  interface PluginState {
    'cache-statusline': { band: Band }
  }
}
