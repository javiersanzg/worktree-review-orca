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
}

declare module 'orca' {
  interface PluginRequests {
    'review.scan': { output: Review }
    'review.receipt': { input: { raw: string }; output: { saved: true } }
    'review.open': { input: { workspaceId: string }; output: { opened: true } }
  }
}
