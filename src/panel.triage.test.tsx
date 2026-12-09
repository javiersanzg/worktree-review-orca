import { assert, mockHost, mount, test } from 'orca/testing'
import type { Review, RowData } from './protocol'
import * as panel from './panel'

const head = 'b'.repeat(40)
const base: Omit<RowData, 'path' | 'name' | 'branch' | 'verdict' | 'blockers'> = {
  head, primary: false, locked: false, stale: false, snapshotChanged: false, dirty: false, ignored: false,
  inProgress: false, commitsAhead: 0, activity: 'inactive', workspaceId: 'w', receipt: null,
}
const hold: RowData = { ...base, path: '/x/hold', name: 'Busy checkout', branch: 'feat/busy', workspaceId: 'w1',
  dirty: true, activity: 'active', verdict: 'attention', blockers: ['Local changes', 'Orca session or terminal present'] }
const pending: RowData = { ...base, path: '/x/pending', name: 'Search filters', branch: 'feat/search', workspaceId: 'w2',
  verdict: 'review', blockers: ['No test receipt'] }
const ready: RowData = { ...base, path: '/x/ready', name: 'Docs refresh', branch: 'docs/refresh', workspaceId: 'w3',
  verdict: 'ready', blockers: ['Integrated, idle in Orca and tested'] }
const outside: RowData = { ...base, path: '/x/outside', name: 'Old spike', branch: 'spike/old', workspaceId: null,
  activity: 'unregistered', verdict: 'attention', blockers: ['Outside Orca · activity unverified'] }
const primary: RowData = { ...base, path: '/x/repo', name: 'repo', branch: 'main', primary: true, verdict: 'protected',
  blockers: ['Primary checkout'] }

function review(rows: RowData[], scannedAt = new Date().toISOString()): Review {
  return { rows, base: 'refs/remotes/origin/main', baseHead: head, scannedAt, message: '' }
}
const text = (view: { tree(): unknown }) => JSON.stringify(view.tree())

test('first view says what needs attention, why, and what to do next', async () => {
  const host = mockHost({ requests: { 'review.scan': () => review([primary, ready, pending, hold, outside]) } })
  const view = await mount(panel, { host })
  const tree = text(view)
  assert.match(tree, /3 worktrees need attention/)
  assert.match(tree, /2 on hold · 1 to review · 1 candidate/)
  assert.ok(view.find({ text: 'Start here' }))
  assert.match(tree, /Local changes · \+1 more/)
  assert.match(tree, /Review the local files with the checkout owner/)
  assert.match(tree, /4 open in Orca · 1 only in Git/)
  assert.match(tree, /"title":"Old spike"/)
  assert.ok(tree.indexOf('On hold') < tree.indexOf('To review'))
  assert.ok(tree.indexOf('To review') < tree.indexOf('Cleanup candidates'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('details read blocker, then evidence, then next step, and step through the queue', async () => {
  const host = mockHost({ requests: { 'review.scan': () => review([primary, pending, hold]) } })
  const view = await mount(panel, { host })
  await view.press({ text: 'Inspect' })
  const tree = text(view)
  assert.match(tree, /"title":"2 blockers"/)
  const blocker = tree.indexOf('Orca session or terminal present')
  const proof = tree.indexOf('Evidence')
  const action = tree.indexOf('Next step')
  assert.ok(blocker > 0 && blocker < proof && proof < action, 'blocker, evidence and action are in order')
  assert.match(tree, /Session or terminal open/)
  assert.ok(view.find({ text: '1 of 3' }))
  await view.press({ label: 'Next worktree' })
  assert.ok(view.find({ text: 'Search filters' }))
  assert.ok(view.find({ text: '2 of 3' }))
  await view.press({ text: 'Back to worktrees' })
  assert.ok(view.find({ text: 'Start here' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('status, search and scope filters narrow the list and clear together', async () => {
  const host = mockHost({ requests: { 'review.scan': () => review([primary, ready, pending, hold, outside]) } })
  const view = await mount(panel, { host })
  await view.select({ label: 'Show' }, 'open')
  assert.equal(view.findAll({ type: 'ListItem' }).length, 3)
  assert.equal(view.find({ text: 'Start here' }), null)
  await view.select({ label: 'Show' }, 'ready')
  assert.equal(view.findAll({ type: 'ListItem' }).length, 1)
  assert.match(text(view), /"title":"Docs refresh"/)
  await view.press({ text: 'Clear filters' })
  assert.equal(view.findAll({ type: 'ListItem' }).length, 5)
  await view.select({ label: 'Scope' }, 'orca')
  assert.match(text(view), /1 Git worktree outside Orca hidden/)
  assert.equal(view.findAll({ type: 'ListItem' }).length, 4)
  await view.type({ label: 'Find a worktree' }, 'search')
  assert.equal(view.findAll({ type: 'ListItem' }).length, 1)
  await view.type({ label: 'Find a worktree' }, 'nothing-like-this', { replace: true })
  assert.match(text(view), /"title":"No matching worktrees"/)
  assert.equal(view.findAll({ type: 'ListItem' }).length, 0)
  await view.press({ text: 'Clear filters' })
  await view.press({ text: 'Show all' })
  assert.equal(view.findAll({ type: 'ListItem' }).length, 5)
  assert.match(text(view), /"title":"Old spike"/)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a stale scan blocks export and receipt import until Refresh now', async () => {
  let scans = 0
  const host = mockHost({
    requests: { 'review.scan': () => { scans++; return review([primary, ready, pending]) } },
    results: { 'events.subscribe': { ok: true }, 'files.saveAs': { status: 'saved' } },
  })
  const view = await mount(panel, { host })
  const context = (workspaceId: string) => ({ context: { workspaceId, branch: 'main', displayName: 'repo', terminals: [] } })
  await view.emit('workspace.changed', context('a'))
  await view.emit('workspace.changed', context('b'))
  assert.match(text(view), /"title":"Scan out of date"/)
  await view.select({ label: 'Review view' }, 'cleanup')
  assert.ok(view.find({ text: 'Refresh the scan to enable export.' }))
  await assert.rejects(view.press({ text: 'Save cleanup plan' }), /disabled/)
  await assert.rejects(view.press({ text: 'Export JSON' }), /disabled/)
  assert.equal(host.callsOf('files.saveAs').length, 0)
  await view.toggle({ label: 'Import test receipt' })
  await view.type({ label: 'Receipt JSON' }, '{}')
  await assert.rejects(view.press({ text: 'Import receipt' }), /disabled/)
  assert.equal(host.calls.some(call => JSON.stringify(call).includes('review.receipt')), false)
  await view.press({ text: 'Refresh now' })
  assert.equal(scans, 2)
  assert.equal(/Scan out of date/.test(text(view)), false)
  await view.press({ text: 'Export JSON' })
  assert.equal(host.callsOf('files.saveAs').length, 1)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a plan older than five minutes is refused even without Orca changes', async () => {
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString()
  const host = mockHost({
    requests: { 'review.scan': () => review([primary, ready], old) },
    results: { 'files.saveAs': { status: 'saved' } },
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Review view' }, 'cleanup')
  await view.press({ text: 'Save cleanup plan' })
  assert.equal(host.callsOf('files.saveAs').length, 0)
  assert.match(text(view), /Refresh the scan before saving the plan/)
  await view.unmount()
})

test('without candidates the cleanup plan explains what keeps worktrees out', async () => {
  const host = mockHost({ requests: { 'review.scan': () => review([primary, pending, hold]) } })
  const view = await mount(panel, { host })
  await view.select({ label: 'Review view' }, 'cleanup')
  assert.match(text(view), /Across all 3 Git worktrees, 1 on hold and 1 to review stay out of the plan/)
  assert.equal(view.find({ text: 'Save cleanup plan' }), null)
  await view.press({ text: 'Review worktrees' })
  assert.ok(view.find({ text: 'Start here' }))
  await view.unmount()
})

test('a failed scan explains the error and offers a retry', async () => {
  let fail = true
  const host = mockHost({ requests: { 'review.scan': () => {
    if (fail) throw new Error('Git inventory could not be read.')
    return review([primary])
  } } })
  const view = await mount(panel, { host })
  assert.match(text(view), /Could not complete the action/)
  assert.match(text(view), /Git inventory could not be read/)
  fail = false
  await view.press({ text: 'Try again' })
  assert.equal(/Could not complete the action/.test(text(view)), false)
  assert.match(text(view), /Nothing needs attention/)
  await view.unmount()
})

test('the panel only reads, opens or saves: it never asks the worker to change Git', async () => {
  const host = mockHost({
    requests: {
      'review.scan': () => review([primary, ready, hold]),
      'review.open': () => ({ opened: true as const }),
    },
    results: { 'files.saveAs': { status: 'saved' } },
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Inspect' })
  await view.press({ text: 'Open worktree' })
  await view.press({ text: 'Save review' })
  await view.press({ text: 'Back to worktrees' })
  await view.select({ label: 'Review view' }, 'cleanup')
  await view.press({ text: 'Save cleanup plan' })
  await view.press({ text: 'Export JSON' })
  const methods = new Set(host.calls.map(call => call.method))
  for (const method of methods) {
    assert.ok(['plugin.request', 'files.saveAs', 'events.subscribe', 'storage.get', 'storage.set', 'settings.get'].includes(method) || method.startsWith('plugin.'),
      'unexpected host call ' + method)
  }
  const requested = host.calls.filter(call => call.method === 'plugin.request')
    .map(call => (call.params as { name?: string })?.name).filter(Boolean)
  for (const name of requested) assert.ok(['review.status', 'review.scan', 'review.open', 'review.receipt'].includes(name!), String(name))
  assert.equal(host.callsOf('files.saveAs').length, 3)
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
