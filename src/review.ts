import type { Receipt, RowData, Verdict } from './protocol'

export function parseReceipt(raw: unknown): Receipt {
  if (!raw || typeof raw !== 'object') throw new Error('Expected a Worktree Review receipt.')
  const r = raw as Partial<Receipt>
  const timestamp = typeof r.checkedAt === 'string' ? Date.parse(r.checkedAt) : NaN
  if (r.schema !== 1 || typeof r.head !== 'string' || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(r.head)
    || typeof r.workspace !== 'string' || !r.workspace || r.workspace.includes('\0') || r.workspace.length > 4096
    || typeof r.command !== 'string' || !r.command || r.command.length > 512 || /[\r\n]/.test(r.command)
    || typeof r.checkedAt !== 'string' || !Number.isFinite(timestamp) || timestamp > Date.now()
    || new Date(timestamp).toISOString() !== r.checkedAt.replace(/(?<=:\d{2})Z$/, '.000Z')
    || !Number.isInteger(r.exitCode) || typeof r.stable !== 'boolean') {
    throw new Error('Receipt is incomplete or invalid.')
  }
  return { schema: 1, head: r.head, workspace: r.workspace, checkedAt: r.checkedAt,
    command: r.command, exitCode: r.exitCode!, stable: r.stable }
}

export function evidence(row: Pick<RowData, 'receipt' | 'head' | 'dirty' | 'snapshotChanged'>): string {
  const receipt = row.receipt
  if (!receipt) return 'No test receipt'
  if (row.dirty !== false || row.snapshotChanged || !receipt.stable || receipt.head !== row.head) {
    return 'Test receipt is stale'
  }
  return receipt.exitCode === 0 ? 'Tests passed' : 'Tests failed'
}

export function verdict(row: Omit<RowData, 'verdict' | 'blockers'>): { verdict: Verdict; blockers: string[] } {
  if (row.primary) return { verdict: 'protected', blockers: ['Primary checkout'] }
  if (row.baseCheckout) return { verdict: 'protected', blockers: ['Base branch checkout'] }
  const blockers: string[] = []
  if (row.locked) blockers.push('Git worktree is locked')
  if (row.stale) blockers.push('Git registration needs inspection')
  if (row.snapshotChanged) blockers.push('Worktree changed during the scan')
  if (row.dirty !== false) blockers.push(row.dirty ? 'Local changes' : 'Git status unavailable')
  if (row.ignored === true) blockers.push('Ignored artifacts need review')
  if (row.ignored === null && row.dirty !== null) blockers.push('Ignored artifacts could not be checked')
  if (row.inProgress === true) blockers.push('Git operation in progress')
  if (row.inProgress === null) blockers.push('Git operation state unavailable')
  if (row.activity !== 'inactive') {
    blockers.push(row.activity === 'active' ? 'Orca session or terminal present'
      : row.activity === 'unregistered' ? 'Outside Orca · activity unverified' : 'Orca activity unavailable')
  }
  if (blockers.length) return { verdict: 'attention', blockers }

  const check = evidence(row)
  if (check === 'Tests failed') return { verdict: 'attention', blockers: [check] }
  if (row.commitsAhead !== 0 || check !== 'Tests passed') {
    if (row.commitsAhead !== 0) blockers.push(row.commitsAhead === null ? 'Base comparison unavailable' : 'Commits not in base')
    if (check !== 'Tests passed') blockers.push(check)
    return { verdict: 'review', blockers }
  }
  return { verdict: 'ready', blockers: ['Integrated, idle in Orca and tested'] }
}
