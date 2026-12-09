export type Receipt = {
  schema: 1
  head: string
  workspace: string
  checkedAt: string
  command: string
  exitCode: number
  stable: boolean
}

export type Verdict = 'attention' | 'review' | 'ready' | 'protected'
export type RowData = {
  path: string
  name: string
  branch: string
  head: string
  primary: boolean
  baseCheckout?: boolean
  locked: boolean
  stale: boolean
  snapshotChanged: boolean
  dirty: boolean | null
  ignored?: boolean | null
  inProgress?: boolean | null
  commitsAhead: number | null
  activity: 'active' | 'inactive' | 'unknown' | 'unregistered'
  workspaceId: string | null
  receipt: Receipt | null
  verdict: Verdict
  blockers: string[]
}

export type Review = {
  base: string | null
  baseHead: string | null
  scannedAt: string
  rows: RowData[]
  message: string
  /** Worker generation the scan started at; a later event makes the scan out of date. */
  generation?: number
  /** Orca's inventory was truncated or Git moved during the scan: never exportable. */
  partial?: boolean
}

/** What the worker keeps between panel runs and shows in the status bar. */
export type ReviewStatus = {
  review: Review | null
  /** Bumped by every Orca workspace event the worker hears. */
  generation: number
  scanning: boolean
  auto: boolean
  error: string
}

/** One agent started from the Suggestions tab, kept in storage so the panel can show it again. */
export type SuggestionLaunch = {
  agent: string
  workspaceId: string
  workspaceName: string
  terminalId: string
  launchedAt: string
  worktrees: number
  defaultPrompt: boolean
}

declare module 'orca' {
  interface PluginRequests {
    'review.scan': { output: Review }
    'review.status': { output: ReviewStatus }
    'review.receipt': { input: { raw: string }; output: { saved: true } }
    'review.open': { input: { workspaceId: string }; output: { opened: true } }
    'suggest.launch': { output: SuggestionLaunch }
    'suggest.show': { input: { terminalId: string }; output: { focused: boolean } }
  }
  interface PluginPanelEvents {
    'review.updated': ReviewStatus
    'suggest.launched': SuggestionLaunch
  }
}
