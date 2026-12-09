import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { basename, isAbsolute, join, normalize } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Receipt, Review, RowData } from './protocol'
import { parseReceipt, verdict } from './review'

const gitEnvironment: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE']) delete gitEnvironment[key]

function git(path: string, ...args: string[]): Promise<string | null> {
  return new Promise(resolve => {
    execFile('git', ['-C', path, '-c', 'core.fsmonitor=false', ...args], {
      env: gitEnvironment, encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout) => resolve(error ? null : stdout))
  })
}

function pathKey(path: string): string {
  const local = normalize(path)
  return process.platform === 'win32' ? local.toLowerCase() : local
}

function receiptKey(path: string): string {
  return 'receipt-' + createHash('sha256').update(pathKey(path)).digest('hex')
}

function registrations(raw: string) {
  return raw.split('\0\0').filter(Boolean).flatMap(record => {
    const fields = record.split('\0')
    const path = fields[0]?.slice('worktree '.length)
    if (!fields[0]?.startsWith('worktree ') || !path) return []
    return [{
      path,
      head: fields.find(f => f.startsWith('HEAD '))?.slice(5) ?? '',
      branch: fields.find(f => f.startsWith('branch refs/heads/'))?.slice(18) ?? 'Detached HEAD',
      locked: fields.some(f => f === 'locked' || f.startsWith('locked ')),
      stale: fields.some(f => f === 'prunable' || f.startsWith('prunable ') || f === 'bare'),
    }]
  })
}

export function workingStatus(raw: string | null): { dirty: boolean | null; ignored: boolean | null } {
  if (raw === null) return { dirty: null, ignored: null }
  const entries = raw.split('\0').filter(Boolean)
  return {
    dirty: entries.some(entry => !entry.startsWith('!! ')),
    ignored: entries.some(entry => entry.startsWith('!! ')),
  }
}

function readStatus(path: string) {
  return git(path, 'status', '--porcelain=v1', '-z', '--no-renames',
    '--untracked-files=normal', '--ignored=matching', '--ignore-submodules=none')
}

const operationFiles = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START',
  'rebase-merge', 'rebase-apply', 'sequencer', 'AUTO_MERGE', 'index.lock']

async function operationState(gitDir: string): Promise<boolean | null> {
  try {
    const present = await Promise.all(operationFiles.map(async name => {
      try {
        await lstat(join(gitDir, name))
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    }))
    return present.some(Boolean)
  } catch {
    return null
  }
}

async function inspectHead(path: string) {
  const raw = await git(path, 'rev-parse', '--show-toplevel', '--absolute-git-dir', 'HEAD')
  const fields = raw?.replace(/\r?\n$/, '').split(/\r?\n/) ?? []
  if (fields.length !== 3 || !isAbsolute(fields[1]) || pathKey(fields[0]) !== pathKey(path)) return null
  return { head: fields[2], inProgress: await operationState(fields[1]) }
}

function baseBranch(base: string): string | null {
  const match = /^(?:refs\/heads\/|refs\/remotes\/origin\/)(.+)$/.exec(base)
  return match && match[1] !== 'HEAD' ? match[1] : null
}

async function readBase(path: string, upstream: string | null, configured: string | null) {
  const names = configured?.trim()
    ? [configured.trim()]
    : [upstream?.trim() || '', 'refs/remotes/origin/main', 'refs/heads/main']
  for (const name of new Set(names)) {
    const branch = baseBranch(name)
    if (!branch || await git(path, 'check-ref-format', name) === null) continue
    const sha = await git(path, 'show-ref', '--verify', '--hash', name)
    if (sha) return { name, branch, head: sha.trim() }
  }
  return null
}

type OrcaWorkspace = { status?: { terminalCount: number; state: string } }

function readActivity(workspace: OrcaWorkspace | undefined, incomplete: boolean): RowData['activity'] {
  if (!workspace) return incomplete ? 'unknown' : 'unregistered'
  const status = workspace.status
  if (!status || !Number.isInteger(status.terminalCount) || status.terminalCount < 0) return 'unknown'
  if (status.terminalCount > 0 || ['working', 'permission', 'active'].includes(status.state)) return 'active'
  return ['done', 'inactive'].includes(status.state) ? 'inactive' : 'unknown'
}

function workspaceByPath<T extends OrcaWorkspace & { hostId: string | null; path: string }>(workspaces: T[]) {
  const local = new Map<string, T>()
  for (const workspace of workspaces) {
    if (workspace.hostId !== 'local') continue
    const key = pathKey(workspace.path)
    if (!local.has(key) || readActivity(workspace, false) === 'active') local.set(key, workspace)
    else if (readActivity(local.get(key), false) !== 'active') local.set(key, { ...workspace, status: undefined })
  }
  return local
}

async function mapLimited<T, R>(items: T[], read: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await read(items[index], index)
    }
  }))
  return results
}

export default function activate(orca: OrcaWorkerApi): void {
  let allowed = new Set<string>()
  orca.panels.handle('review.scan', async (): Promise<Review> => {
    allowed = new Set()
    const scannedAt = new Date().toISOString()
    const empty = { rows: [], base: null, baseHead: null, scannedAt }
    const [context, inventory] = await Promise.all([orca.host.call('workspace.readContext'), orca.host.call('workspace.list', { includeStatus: true })])
    const selected = inventory.workspaces.find(w => w.id === context?.workspaceId)
    if (!selected || selected.hostId !== 'local' || selected.kind !== 'worktree') {
      return { ...empty, message: 'Open a local Git workspace and refresh.' }
    }
    const [raw, upstream, configuredBase] = await Promise.all([
      git(selected.path, 'worktree', 'list', '--porcelain', '-z'),
      git(selected.path, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD'),
      git(selected.path, 'config', '--get', 'worktree-review.base'),
    ])
    if (raw === null) return { ...empty, message: 'Git inventory could not be read.' }
    const base = await readBase(selected.path, upstream, configuredBase)
    const baseHead = base?.head ?? null
    const local = workspaceByPath(inventory.workspaces)
    const items = registrations(raw)
    const initialRows = await mapLimited(items, async (entry, index): Promise<Omit<RowData, 'verdict' | 'blockers'>> => {
      const workspace = local.get(pathKey(entry.path))
      const [status, count, stored, actual] = await Promise.all([
        entry.stale ? null : readStatus(entry.path),
        baseHead && entry.head && !entry.stale ? git(selected.path, 'rev-list', '--count', baseHead + '..' + entry.head) : null,
        orca.storage.get(receiptKey(entry.path)),
        entry.stale ? null : inspectHead(entry.path),
      ])
      let receipt: Receipt | null = null
      if (stored) {
        try {
          const candidate = parseReceipt(stored)
          if (pathKey(candidate.workspace) === pathKey(entry.path)) receipt = candidate
        } catch { /* Older or invalid receipts remain unverified. */ }
      }
      const activity = readActivity(workspace, Boolean(inventory.truncated || inventory.statusTruncated))
      const row = {
        ...entry, name: workspace?.name ?? basename(entry.path), primary: index === 0,
        baseCheckout: base?.branch === entry.branch,
        snapshotChanged: !entry.stale && actual?.head !== entry.head,
        ...workingStatus(status),
        inProgress: actual?.inProgress ?? null,
        commitsAhead: count === null || !/^\d+$/.test(count.trim()) ? null : Number(count.trim()),
        workspaceId: workspace?.id ?? null, activity, receipt,
      } satisfies Omit<RowData, 'verdict' | 'blockers'>
      if (verdict(row).verdict !== 'ready') return row
      const [confirmed, head] = await Promise.all([readStatus(entry.path), inspectHead(entry.path)])
      return { ...row, snapshotChanged: confirmed !== status || head?.head !== entry.head || head.inProgress !== false }
    })
    const [current, finalInventory, finalRaw, finalBase] = await Promise.all([
      orca.host.call('workspace.readContext'),
      orca.host.call('workspace.list', { includeStatus: true }),
      git(selected.path, 'worktree', 'list', '--porcelain', '-z'),
      base ? git(selected.path, 'show-ref', '--verify', '--hash', base.name) : null,
    ])
    if (context?.workspaceId !== current?.workspaceId) {
      return { ...empty, message: 'Workspace changed during the scan. Refresh to review it.' }
    }
    const incomplete = Boolean(inventory.truncated || inventory.statusTruncated ||
      finalInventory.truncated || finalInventory.statusTruncated)
    const finalLocal = workspaceByPath(finalInventory.workspaces)
    const finalEntries = new Map(registrations(finalRaw ?? '').map(item => [pathKey(item.path), item]))
    const baseChanged = base !== null && finalBase?.trim() !== baseHead
    const rows = initialRows.map(initial => {
      const key = pathKey(initial.path)
      const final = finalEntries.get(key)
      const workspace = finalLocal.get(key)
      const finalActivity = readActivity(workspace, incomplete)
      const row = { ...initial,
        activity: initial.activity === 'active' || finalActivity === 'active'
          ? 'active' as const
          : (workspace?.id ?? null) === initial.workspaceId && finalActivity === initial.activity && !incomplete
            ? initial.activity : 'unknown' as const,
        workspaceId: workspace?.id ?? null,
        snapshotChanged: initial.snapshotChanged || baseChanged ||
          final?.head !== initial.head || final.branch !== initial.branch ||
          final.locked !== initial.locked || final.stale !== initial.stale,
      }
      return { ...row, ...verdict(row) }
    })
    allowed = new Set(rows.filter(row => finalEntries.has(pathKey(row.path))).map(row => pathKey(row.path)))
    const messages = [
      incomplete && 'Orca inventory was partial. Unknown activity stays unverified.',
      (baseChanged || finalRaw === null) && 'Git changed during the scan. Refresh before deciding.',
      !base && 'Base branch unavailable. Use an exact branch ref such as refs/remotes/origin/main.',
    ].filter(Boolean)
    return { rows, base: base?.name ?? null, baseHead, scannedAt, message: messages.join(' ') }
  })
  orca.panels.handle('review.receipt', async ({ raw }) => {
    if (typeof raw !== 'string' || raw.length > 12000) throw new Error('Receipt exceeds the size limit.')
    const receipt = parseReceipt(JSON.parse(raw))
    if (!allowed.has(pathKey(receipt.workspace))) throw new Error('This receipt is for a worktree outside the last scan.')
    await orca.storage.set(receiptKey(receipt.workspace), receipt)
    return { saved: true } as const
  })
  orca.panels.handle('review.open', async ({ workspaceId }) => {
    const inventory = await orca.host.call('workspace.list')
    const workspace = inventory.workspaces.find(w => w.id === workspaceId && w.hostId === 'local')
    if (!workspace || !allowed.has(pathKey(workspace.path))) throw new Error('Workspace is outside the last scan.')
    return orca.host.call('workspace.open', { workspaceId })
  })
}
