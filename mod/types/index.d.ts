// What the user and Claude did in one run of editor activity: consecutive
// turns started by editor notices, with no prompt typed in between.
export type Counts = {
  comments: number
  replies: number
  commentEdits: number
  thumbs: number
  userEdits: number
  asks: number
  lost: number
  claudeEdits: number
  claudeReplies: number
  claudeDone: number
  claudeResolved: number
  claudeThreads: number
  // Edit and review modes: the user's proposals sent, Claude's they turned
  // down, new modes for Claude, and what Claude did about proposals.
  proposed: number
  rejected: number
  modes: number
  claudeProposed: number
  claudeApproved: number
  claudeRejected: number
}

export type Run = {
  id: string
  // Event ids in the notice that opened the run: its row draws the line.
  lead: string[]
  files: string[]
  counts: Counts
  // The editor CLI as the run's notices named it, and the file each doc
  // name was first seen as, so only that file counts after.
  clis?: string[]
  paths?: Record<string, string>
}

export type Runs = { list: Run[]; current: string | null }

// The editor turn running now, if any. `overall` is a ⌘⇧O turn, whose
// answer goes in chat and stays visible.
export type EditorTurn = { id: string; overall: boolean } | null

declare module 'claude-code' {
  interface PluginState {
    'live-markdown-status': {
      runs: Shaped<Runs>
      turn: EditorTurn
      hidden: Shaped<string[]>
      reveal: boolean
    }
  }
}
