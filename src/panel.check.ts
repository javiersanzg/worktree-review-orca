import { defineCheck } from 'orca/testing'
import type { Review, RowData } from './protocol'

// Synthetic example data only: no real repository, path or person.
const head = 'c0ffee'.padEnd(40, '0')
const base: Omit<RowData, 'path' | 'name' | 'branch' | 'verdict' | 'blockers'> = {
  head, primary: false, locked: false, stale: false, snapshotChanged: false, dirty: false, ignored: false,
  inProgress: false, commitsAhead: 0, activity: 'inactive', workspaceId: 'ws-1', receipt: null,
}
const rows: RowData[] = [
  { ...base, path: '/example/repo', name: 'repo', branch: 'main', primary: true, verdict: 'protected', blockers: ['Primary checkout'] },
  { ...base, path: '/example/payments', name: 'payments-retry-with-idempotency-keys-and-a-very-long-name',
    branch: 'feature/payments/retry-with-idempotency-keys-for-every-provider-and-region', workspaceId: 'ws-2',
    dirty: true, activity: 'active', verdict: 'attention', blockers: ['Local changes', 'Orca session or terminal present'] },
  { ...base, path: '/example/search', name: 'search-filters', branch: 'feat/search-filters', workspaceId: 'ws-3',
    verdict: 'review', blockers: ['No test receipt'] },
  { ...base, path: '/example/docs', name: 'docs-refresh', branch: 'docs/refresh', workspaceId: 'ws-4',
    receipt: { schema: 1, head, workspace: '/example/docs', checkedAt: '2026-12-09T12:00:00.000Z', command: 'npm', exitCode: 0, stable: true },
    verdict: 'ready', blockers: ['Integrated, idle in Orca and tested'] },
  { ...base, path: '/example/spike', name: 'old-spike', branch: 'spike/old', workspaceId: null,
    activity: 'unregistered', verdict: 'attention', blockers: ['Outside Orca · activity unverified'] },
]
const review = (list: RowData[], message = ''): Review => ({
  rows: list, base: 'refs/remotes/origin/main', baseHead: head, scannedAt: new Date().toISOString(), message,
})

export default defineCheck({
  fresh: { results: { 'workspace.readContext': null, 'workspace.list': { workspaces: [], truncated: false } } },
  triage: { requests: { 'review.scan': () => review(rows) } },
  clear: { requests: { 'review.scan': () => review([rows[0], rows[3]]) } },
  empty: { requests: { 'review.scan': () => review([]) } },
  suggested: {
    settings: { suggestionAgent: 'codex', suggestionPrompt: 'List the risky worktrees first.' },
    storage: { 'suggestions.last': { agent: 'codex', workspaceId: 'ws-3', workspaceName: 'search-filters',
      terminalId: 'term-1', launchedAt: new Date().toISOString(), worktrees: rows.length, defaultPrompt: false } },
    requests: { 'review.scan': () => review(rows) },
  },
  error: { requests: { 'review.scan': () => { throw new Error('Git inventory could not be read.') } } },
  stale: {
    requests: { 'review.scan': () => review(rows) },
    events: [
      { event: 'workspace.changed', payload: { context: { workspaceId: 'ws-2', branch: 'main', displayName: 'repo', terminals: [] } } },
      { event: 'workspace.changed', payload: { context: { workspaceId: 'ws-3', branch: 'main', displayName: 'repo', terminals: [] } } },
    ],
  },
})
