export type Tone = 'folder' | 'branch' | 'changes' | 'clean' | 'ahead' | 'behind' | 'time' | 'ok' | 'warn' | 'bad' | 'muted' | 'warm' | 'cooling' | 'cold' | 'track'

// `tight` draws the piece right after the previous one, with no space between.
export type Piece = { text: string; tone: Tone; tight?: boolean }

// Drawn as two rows: `label · meta` small and dim on top, `pieces` below.
// `divider` draws a vertical rule before the part, opening a new group.
export type Part = { label?: string; meta?: string; pieces: Piece[]; divider?: boolean }

declare module 'claude-code' {
  interface PluginState {
    'cache-statusline': { parts: Part[] }
  }
}
