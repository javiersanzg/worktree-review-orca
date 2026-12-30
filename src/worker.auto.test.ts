import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReviewStatus } from './protocol'
import * as worker from './worker'

const defaults = { ...worker.timing }

function fixture() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-review-auto-')))
  const path = join(tmp, 'linked')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  git(tmp, 'init', '-q', '-b', 'main')
  writeFileSync(join(tmp, '.gitignore'), 'linked/\n')
  git(tmp, 'add', '.gitignore')
  git(tmp, '-c', 'user.name=Worktree Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Fixture')
  git(tmp, 'worktree', 'add', '-q', '-b', 'feature', path)
  const inventory = { truncated: false, workspaces: [{
    id: 'linked', kind: 'worktree', name: 'Feature', path, branch: 'feature', hostId: 'local',
    status: { state: 'inactive', terminalCount: 0, unread: false, lastActivityAt: null },
  }] }
  return { tmp, path, inventory }
}

let debug: () => string = () => ''
async function until(check: () => boolean, ms = 15000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not reached in ' + ms + ' ms: ' + debug())
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function statusTexts(host: { callsOf(method: string): unknown[] }) {
  return host.callsOf('statusBar.update').map(call => (call as { text?: string }).text)
}

function lastStatus(host: { callsOf(method: string): unknown[] }) {
  return statusTexts(host).at(-1)
}

const context = (workspaceId: string, terminals: string[] = []) => ({ context: {
  workspaceId, branch: 'feature', displayName: 'Feature', terminals: terminals.map(id => ({ id })) } })

test('the scanner only ever runs read-only Git subcommands', async () => {
  for (const argv of [['branch', '-D', 'feature'], ['worktree', 'remove', 'x'], ['worktree', 'prune'],
    ['config', '--unset', 'worktree-review.base'], ['reset', '--hard'], ['gc'], ['fetch'], ['symbolic-ref', 'HEAD', 'x']]) {
    assert.equal(worker.isReadOnlyGit(argv), false, argv.join(' '))
  }
  const { tmp, path, inventory } = fixture()
  const seen: string[][] = []
  worker.auditGit(args => seen.push(args))
  const host = mockHost({ results: {
    'workspace.readContext': { workspaceId: 'linked', branch: 'feature', displayName: 'Feature', terminals: [] },
    'workspace.list': inventory,
  } })
  const view = await mountWorker(worker, { host })
  try {
    const scan = await view.request('review.scan')
    assert.equal(scan.rows.length, 2)
    assert.ok(seen.length > 5)
    for (const argv of seen) assert.ok(worker.isReadOnlyGit(argv), 'not read-only: git ' + argv.join(' '))
  } finally {
    worker.auditGit(null)
    await view.deactivate()
    rmSync(tmp, { recursive: true, force: true })
    void path
  }
})

test('automatic mode off: events mark the snapshot stale and nothing scans by itself', async () => {
  Object.assign(worker.timing, { debounceMs: 20, pollMs: 40 })
  const { tmp, inventory } = fixture()
  const host = mockHost({ results: {
    'workspace.readContext': { workspaceId: 'linked', branch: 'feature', displayName: 'Feature', terminals: [] },
    'workspace.list': inventory,
  } })
  const view = await mountWorker(worker, { host })
  try {
    await until(() => statusTexts(host).length > 0)
    assert.equal(lastStatus(host), 'Review: auto off')
    await view.request('review.scan')
    assert.match(String(lastStatus(host)), /^Review: (1 hold · 0 to review|0 hold · 1 to review)$/)
    await view.emit('workspace.changed', context('linked'))
    await view.emit('workspace.changed', context('linked', ['t1']))
    await until(() => lastStatus(host) === 'Review: stale')
    const scansBefore = host.callsOf('workspace.readContext').length
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(host.callsOf('workspace.readContext').length, scansBefore, 'no scan without automatic mode')
    const status = await view.request('review.status') as ReviewStatus
    assert.ok(status.review && status.generation > status.review.generation!)
  } finally {
    Object.assign(worker.timing, defaults)
    await view.deactivate()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('automatic mode on: a workspace event rescans once after the debounce, with the panel closed', async () => {
  Object.assign(worker.timing, { debounceMs: 50, pollMs: 60_000, fullScanMs: 60_000 })
  const { tmp, inventory } = fixture()
  const host = mockHost({
    storage: { auto: true },
    results: {
      'workspace.readContext': { workspaceId: 'linked', branch: 'feature', displayName: 'Feature', terminals: [] },
      'workspace.list': inventory,
    },
  })
  const view = await mountWorker(worker, { host })
  const scans = () => statusTexts(host).filter(text => text === 'Review: scanning').length
  debug = () => JSON.stringify({ scans: scans(), texts: statusTexts(host), logs: view.logs })
  try {
    // Turning on with no snapshot scans at once.
    await until(() => scans() === 1 && /^Review: \d+ hold/.test(String(lastStatus(host))))
    await view.emit('workspace.changed', context('linked'))
    await view.emit('workspace.changed', context('linked', ['t1']))
    await view.emit('workspace.changed', context('linked', ['t1', 't2']))
    await until(() => scans() === 2 && /^Review: \d+ hold/.test(String(lastStatus(host))))
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(scans(), 2, 'three events within the debounce coalesce into one scan')
    assert.ok(view.posts.some(post => post.event === 'review.updated'))
    const status = await view.request('review.status') as ReviewStatus
    assert.equal(status.auto, true)
    assert.equal(status.review?.generation, status.generation)
  } finally {
    Object.assign(worker.timing, defaults)
    await view.deactivate()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('a failed refresh invalidates the previous review', async () => {
  const { tmp, inventory } = fixture()
  let fail = false
  const host = mockHost({ results: {
    'workspace.readContext': context('linked').context,
    'workspace.list': () => {
      if (fail) throw new Error('Inventory unavailable')
      return inventory
    },
  } })
  const view = await mountWorker(worker, { host })
  try {
    const review = await view.request('review.scan')
    fail = true
    await assert.rejects(view.request('review.scan'), /Inventory unavailable/)
    assert.ok((await view.request('review.status')).generation > review.generation)
  } finally {
    await view.deactivate()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('a new Git worktree during a scan makes the inventory partial', async () => {
  const { tmp, inventory } = fixture()
  const host = mockHost({ results: {
    'workspace.readContext': context('linked').context, 'workspace.list': inventory,
  } })
  const view = await mountWorker(worker, { host })
  let lists = 0
  worker.auditGit(args => {
    if (args[0] === 'worktree' && ++lists === 2) {
      execFileSync('git', ['-C', tmp, 'worktree', 'add', '-q', '--detach', join(tmp, 'extra')])
    }
  })
  try {
    assert.equal((await view.request('review.scan')).partial, true)
  } finally {
    worker.auditGit(null)
    await view.deactivate()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('a scan that fails shows an error in the status bar, never a stale green', async () => {
  const host = mockHost({ results: {
    'workspace.readContext': { workspaceId: 'gone', branch: 'x', displayName: 'x', terminals: [] },
    'workspace.list': () => { throw new Error('Orca inventory unavailable') },
  } })
  const view = await mountWorker(worker, { host })
  try {
    await assert.rejects(view.request('review.scan'))
    await until(() => lastStatus(host) === 'Review: error')
    const status = await view.request('review.status') as ReviewStatus
    assert.match(status.error, /inventory unavailable/)
  } finally {
    await view.deactivate()
  }
})

test('with no local Git worktree in focus the status bar never says all clear', async () => {
  const host = mockHost({ results: {
    'workspace.readContext': null, 'workspace.list': { truncated: false, workspaces: [] },
  } })
  const view = await mountWorker(worker, { host })
  try {
    const review = await view.request('review.scan')
    assert.equal(review.rows.length, 0)
    await until(() => lastStatus(host) === 'Review: no worktree')
    assert.equal(statusTexts(host).includes('Review: all clear'), false)
  } finally {
    await view.deactivate()
  }
})

test('a change found by the activity poll shows as stale at once, before the debounced rescan', async () => {
  Object.assign(worker.timing, { debounceMs: 60_000, pollMs: 40, fullScanMs: 60_000 })
  const { tmp, inventory } = fixture()
  const host = mockHost({ storage: { auto: true }, results: {
    'workspace.readContext': { workspaceId: 'linked', branch: 'feature', displayName: 'Feature', terminals: [] },
    'workspace.list': inventory,
  } })
  const view = await mountWorker(worker, { host })
  debug = () => JSON.stringify(statusTexts(host))
  try {
    await until(() => /^Review: \d+ hold/.test(String(lastStatus(host))))
    host.respond('workspace.list', { ...inventory, workspaces: inventory.workspaces.map(workspace =>
      ({ ...workspace, status: { ...workspace.status, state: 'working', terminalCount: 1 } })) })
    await until(() => lastStatus(host) === 'Review: stale', 2000)
  } finally {
    Object.assign(worker.timing, defaults)
    await view.deactivate()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('after an error, workspace events wait for the backoff instead of scanning again', async () => {
  Object.assign(worker.timing, { debounceMs: 20, pollMs: 60_000, fullScanMs: 60_000, backoffMs: [60_000, 60_000, 60_000] })
  const host = mockHost({ storage: { auto: true }, results: {
    'workspace.readContext': { workspaceId: 'gone', branch: 'x', displayName: 'x', terminals: [] },
    'workspace.list': () => { throw new Error('Orca inventory unavailable') },
  } })
  const view = await mountWorker(worker, { host })
  try {
    await until(() => lastStatus(host) === 'Review: error')
    const attempts = host.callsOf('workspace.readContext').length
    await view.emit('workspace.changed', context('gone'))
    await view.emit('workspace.changed', context('gone', ['t1']))
    await view.emit('workspace.created', { workspaceId: 'w2', kind: 'worktree', path: '/x', branch: 'x' })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(host.callsOf('workspace.readContext').length, attempts, 'no scan during the backoff')
  } finally {
    Object.assign(worker.timing, defaults)
    await view.deactivate()
  }
})
