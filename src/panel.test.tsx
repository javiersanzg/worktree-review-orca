import { assert, mockHost, mount, test } from 'orca/testing'
import type { RowData } from './protocol'
import * as panel from './panel'

const row: RowData = {
  path: '/repo/review', name: 'Checkout flow', branch: 'feat/checkout', head: 'a'.repeat(40),
  primary: false, locked: false, stale: false, snapshotChanged: false,
  dirty: false, commitsAhead: 0, activity: 'inactive', workspaceId: 'w1',
  receipt: null, verdict: 'review', blockers: ['No test receipt'],
}

test('displays an actionable reason when a clean worktree has no evidence', async () => {
  const host = mockHost({ requests: { 'review.scan': () => ({
    rows: [row], base: 'refs/remotes/origin/main', baseHead: row.head, scannedAt: '2026-12-09T12:00:00Z', message: '',
  }) } })
  const view = await mount(panel, { host })
  assert.match(JSON.stringify(view.tree()), /Checkout flow/)
  assert.match(JSON.stringify(view.tree()), /No test receipt/)
  await view.press({ type: 'ListItem' })
  assert.ok(view.find({ text: 'Back to worktrees' }))
  assert.ok(view.find({ text: 'Save review' }))
  await view.press({ text: 'Back to worktrees' })
  assert.ok(view.find({ type: 'ListItem' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('cleanup export lists candidates only and requests a Markdown save', async () => {
  const good: RowData = {
    ...row, name: 'Search filters', branch: 'feat/search', verdict: 'ready',
    blockers: ['Integrated, idle in Orca and tested'],
  }
  const host = mockHost({
    requests: { 'review.scan': () => ({
      rows: [good, { ...row, path: '/repo/blocked', name: 'Busy checkout', verdict: 'attention' }],
      base: 'refs/remotes/origin/main', baseHead: row.head, scannedAt: new Date().toISOString(), message: '',
    }) },
    results: { 'files.saveAs': { status: 'saved' } },
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Review view' }, 'cleanup')
  assert.ok(view.find({ text: '1 candidate to inspect' }))
  await view.press({ text: 'Save cleanup plan' })
  const saved = host.callsOf('files.saveAs')[0] as { data: string; suggestedName: string }
  assert.equal(saved.suggestedName, 'worktree-cleanup-plan.md')
  assert.match(saved.data, /Search filters/)
  assert.equal(saved.data.includes('Busy checkout'), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
