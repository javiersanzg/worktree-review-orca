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
  await view.press({ text: 'Export JSON' })
  const json = host.callsOf('files.saveAs')[1] as { data: string; suggestedName: string }
  assert.equal(json.suggestedName, 'worktree-cleanup-plan.json')
  assert.deepEqual(JSON.parse(json.data).candidates, [{ branch: good.branch, head: good.head }])
  assert.equal(json.data.includes(good.path), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('workspace changes mark the plan stale and opt-in refresh restores it', async () => {
  let scans = 0
  const host = mockHost({
    requests: { 'review.scan': () => {
      scans++
      return {
        rows: [row], base: 'refs/remotes/origin/main', baseHead: row.head,
        scannedAt: new Date().toISOString(), message: '',
      }
    } },
    results: { 'events.subscribe': { ok: true } },
  })
  const view = await mount(panel, { host })
  const context = (workspaceId: string) => ({ context: { workspaceId, branch: row.branch, displayName: row.name, terminals: [] } })
  await view.emit('workspace.changed', context('first'))
  await view.emit('workspace.changed', context('second'))
  assert.match(JSON.stringify(view.tree()), /Orca changed since this scan/)
  assert.equal(scans, 1)
  await view.toggle({ label: 'Automation' })
  await view.toggle({ label: 'Automatic mode' })
  assert.equal(scans, 2)
  await view.emit('workspace.changed', context('third'))
  assert.equal(scans, 3)
  assert.equal(JSON.stringify(view.tree()).includes('Orca changed since this scan'), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a remounted panel reuses the worker snapshot instead of scanning again', async () => {
  let scans = 0
  const fresh = { rows: [row], base: 'refs/remotes/origin/main', baseHead: row.head,
    scannedAt: new Date().toISOString(), message: '', generation: 3 }
  const host = mockHost({ requests: {
    'review.status': () => ({ review: fresh, generation: 3, scanning: false, auto: true, error: '' }),
    'review.scan': () => { scans++; return fresh },
  } })
  const view = await mount(panel, { host })
  assert.match(JSON.stringify(view.tree()), /Checkout flow/)
  assert.equal(scans, 0)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('exports are refused for a snapshot older than the latest event or a partial scan', async () => {
  const good: RowData = { ...row, verdict: 'ready', blockers: ['Integrated, idle in Orca and tested'] }
  const review = (extra: object) => ({ rows: [good], base: 'refs/remotes/origin/main', baseHead: row.head,
    scannedAt: new Date().toISOString(), message: '', ...extra })
  for (const [status, label] of [
    [{ review: review({ generation: 3 }), generation: 5 }, 'older generation'],
    [{ review: review({ generation: 5, partial: true }), generation: 5 }, 'partial scan'],
  ] as const) {
    const host = mockHost({
      requests: { 'review.status': () => ({ ...status, scanning: false, auto: false, error: '' }) },
      results: { 'files.saveAs': { status: 'saved' } },
    })
    const view = await mount(panel, { host })
    await view.select({ label: 'Review view' }, 'cleanup')
    await assert.rejects(view.press({ text: 'Export JSON' }), /disabled/)
    assert.equal(host.callsOf('files.saveAs').length, 0, label)
    await view.unmount()
  }
})

test('a worker update with a newer scan clears the out-of-date state', async () => {
  const at = (generation: number) => ({ rows: [row], base: 'refs/remotes/origin/main', baseHead: row.head,
    scannedAt: new Date().toISOString(), message: '', generation })
  const host = mockHost({ requests: {
    'review.status': () => ({ review: at(1), generation: 2, scanning: false, auto: true, error: '' }),
  } })
  const view = await mount(panel, { host })
  assert.match(JSON.stringify(view.tree()), /Scan out of date/)
  await view.post('review.updated', { review: at(2), generation: 2, scanning: false, auto: true, error: '' })
  assert.equal(/Scan out of date/.test(JSON.stringify(view.tree())), false)
  await view.unmount()
})

test('with automatic mode on and the last scan failed, events wait for the backoff while Try again still scans', async () => {
  let scans = 0
  const host = mockHost({
    storage: { auto: true },
    requests: { 'review.scan': () => { scans++; throw new Error('Git inventory could not be read.') } },
    results: { 'events.subscribe': { ok: true } },
  })
  const view = await mount(panel, { host })
  const context = (workspaceId: string) => ({ context: { workspaceId, branch: row.branch, displayName: row.name, terminals: [] } })
  assert.equal(scans, 1)
  await view.emit('workspace.changed', context('first'))
  await view.emit('workspace.changed', context('second'))
  await view.emit('workspace.changed', context('third'))
  assert.equal(scans, 1, 'no event-driven scan during the backoff')
  await view.press({ text: 'Try again' })
  assert.equal(scans, 2, 'a manual retry always scans')
  await view.unmount()
})
