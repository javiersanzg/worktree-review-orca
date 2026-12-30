import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RowData } from './protocol'
import { evidence, parseReceipt, verdict } from './review'
import * as worker from './worker'

const head = 'a'.repeat(40)
const receipt = { schema: 1, workspace: '/repo', head,
  command: 'python -m unittest', checkedAt: '2025-01-15T12:00:00Z', exitCode: 0, stable: true } as const
const clean: Omit<RowData, 'verdict' | 'blockers'> = {
  path: '/repo', name: 'Review', branch: 'review', head, primary: false,
  stale: false, locked: false, snapshotChanged: false, dirty: false, activity: 'inactive',
  commitsAhead: 0, workspaceId: 'w1', receipt,
}

test('only integrated, idle and verified worktrees are close candidates', () => {
  assert.equal(verdict(clean).verdict, 'ready')
  assert.equal(verdict({ ...clean, receipt: null }).verdict, 'review')
  assert.equal(verdict({ ...clean, commitsAhead: 1 }).verdict, 'review')
  assert.equal(verdict({ ...clean, dirty: true }).verdict, 'attention')
  assert.equal(verdict({ ...clean, ignored: true }).verdict, 'attention')
  assert.equal(verdict({ ...clean, inProgress: true }).verdict, 'attention')
  assert.equal(verdict({ ...clean, inProgress: null }).verdict, 'attention')
  assert.equal(verdict({ ...clean, activity: 'unregistered' }).verdict, 'attention')
  assert.equal(verdict({ ...clean, activity: 'unknown' }).verdict, 'attention')
  assert.equal(verdict({ ...clean, activity: 'active' }).verdict, 'attention')
  assert.equal(verdict({ ...clean, receipt: { ...receipt, exitCode: 1 } }).verdict, 'attention')
  assert.equal(verdict({ ...clean, primary: true }).verdict, 'protected')
  assert.equal(verdict({ ...clean, baseCheckout: true }).verdict, 'protected')
})

test('receipts stale on a new commit, dirty state or concurrent change', () => {
  assert.deepEqual(parseReceipt(receipt), receipt)
  assert.equal(evidence({ ...clean, head: 'b'.repeat(40) }), 'Test receipt is stale')
  assert.equal(evidence({ ...clean, dirty: true }), 'Test receipt is stale')
  assert.equal(evidence({ ...clean, snapshotChanged: true }), 'Test receipt is stale')
  assert.throws(() => parseReceipt({ ...receipt, head: 'short' }))
  assert.throws(() => parseReceipt({ ...receipt, checkedAt: '2099-01-01T00:00:00Z' }))
})

test('Git status preserves ignored and dirty distinctions without exporting paths', () => {
  assert.deepEqual(worker.workingStatus(null), { ignored: null, dirty: null })
  assert.deepEqual(worker.workingStatus(''), { ignored: false, dirty: false })
  assert.deepEqual(worker.workingStatus('!! ignored-folder/\0'), { ignored: true, dirty: false })
  assert.deepEqual(worker.workingStatus('?? draft.txt\0!! archive.zip\0'), { ignored: true, dirty: true })
})

test('worker does not scan an unselected repo or accept an unrelated receipt', async () => {
  const host = mockHost({ results: { 'workspace.readContext': null, 'workspace.list': { workspaces: [], truncated: false } } })
  const view = await mountWorker(worker, { host })
  const scan = await view.request('review.scan')
  assert.deepEqual(scan.rows, [])
  await assert.rejects(() => view.request('review.receipt', { raw: JSON.stringify(receipt) }))
  await view.deactivate()
})

test('real linked worktree blocks on ignored files, Git operation and invalid base', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-review-proof-')))
  const path = join(tmp, 'linked')
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  git(tmp, 'init', '-q', '-b', 'main')
  writeFileSync(join(tmp, '.gitignore'), 'linked/\ncache.bin\n')
  git(tmp, 'add', '.gitignore')
  git(tmp, '-c', 'user.name=Worktree Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Fixture')
  git(tmp, 'worktree', 'add', '-q', '-b', 'feature', path)
  const sha = git(path, 'rev-parse', 'HEAD')
  const inventory = { truncated: false, workspaces: [{
    id: 'linked', kind: 'worktree', name: 'Feature', path, branch: 'feature', hostId: 'local',
    status: { state: 'inactive', terminalCount: 0, unread: false, lastActivityAt: null },
  }] }
  let simulateNewTerminal = false
  let inventoryReads = 0
  const host = mockHost({ results: {
    'workspace.readContext': { workspaceId: 'linked', branch: 'feature', displayName: 'Feature', terminals: [] },
    'workspace.list': () => {
      if (!simulateNewTerminal || ++inventoryReads !== 2) return inventory
      const workspace = inventory.workspaces[0]
      return { ...inventory, workspaces: [{ ...workspace, status: { ...workspace.status, terminalCount: 1 } }] }
    },
  } })
  const view = await mountWorker(worker, { host })
  const inspect = async () => {
    const scan = await view.request('review.scan')
    const row = scan.rows.find((item: RowData) => item.workspaceId === 'linked')
    assert.ok(row)
    return row
  }
  try {
    assert.equal((await inspect()).verdict, 'review')
    await view.request('review.receipt', { raw: JSON.stringify({ ...receipt, workspace: path, head: sha }) })
    assert.equal((await inspect()).verdict, 'ready')
    git(path, 'update-index', '--assume-unchanged', '.gitignore')
    writeFileSync(join(path, '.gitignore'), 'local edits\n')
    assert.equal((await inspect()).verdict, 'attention')
    git(path, 'update-index', '--no-assume-unchanged', '.gitignore')
    git(path, 'restore', '.gitignore')
    simulateNewTerminal = true
    const newTerminal = await inspect()
    assert.equal(newTerminal.activity, 'active')
    assert.equal(newTerminal.verdict, 'attention')
    simulateNewTerminal = false

    const ignored = join(path, 'cache.bin')
    writeFileSync(ignored, 'keep')
    const withIgnored = await inspect()
    assert.equal(withIgnored.ignored, true)
    assert.equal(withIgnored.dirty, false)
    assert.equal(withIgnored.verdict, 'attention')
    rmSync(ignored)

    const operation = join(git(path, 'rev-parse', '--absolute-git-dir'), 'CHERRY_PICK_HEAD')
    writeFileSync(operation, sha + '\n')
    assert.equal((await inspect()).inProgress, true)
    assert.equal((await inspect()).verdict, 'attention')
    rmSync(operation)

    git(tmp, 'config', 'worktree-review.base', 'HEAD~0')
    assert.equal((await inspect()).commitsAhead, null)
    assert.equal((await inspect()).verdict, 'review')
    git(tmp, 'config', 'worktree-review.base', 'refs/heads/feature')
    assert.equal((await inspect()).verdict, 'protected')
  } finally {
    await view.deactivate()
    rmSync(tmp, { recursive: true, force: true })
  }
})
