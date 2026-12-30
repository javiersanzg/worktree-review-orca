import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { basename, isAbsolute, join, normalize } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Receipt, Review, ReviewStatus, RowData, SuggestionLaunch } from './protocol'
import { parseReceipt, verdict } from './review'
import { composePrompt, resolveAgent, settingKeys, usesDefaultPrompt } from './suggestions'

const gitEnvironment: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE']) delete gitEnvironment[key]

/** The only Git subcommands the scanner may run. None of them writes to a repository. */
export const readOnlyGit: Readonly<Record<string, (args: string[]) => boolean>> = {
  'worktree': args => args[1] === 'list',
  'ls-files': args => args.join(' ') === 'ls-files -v -z',
  'status': () => true,
  'rev-parse': () => true,
  'rev-list': () => true,
  'symbolic-ref': args => args.includes('-q') && args.length === 3,
  'config': args => args[1] === '--get',
  'check-ref-format': () => true,
  'show-ref': args => args[1] === '--verify',
}

export function isReadOnlyGit(args: string[]): boolean {
  const allowed = readOnlyGit[args[0] ?? '']
  return Boolean(allowed && allowed(args))
}

let audit: ((args: string[]) => void) | null = null
/** Tests observe every Git argv the worker attempts, allowed or not. */
export function auditGit(listener: ((args: string[]) => void) | null): void {
  audit = listener
}

function git(path: string, ...args: string[]): Promise<string | null> {
  audit?.(args)
  if (!isReadOnlyGit(args)) return Promise.resolve(null)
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

async function readStatus(path: string) {
  const status = await git(path, 'status', '--porcelain=v1', '-z', '--no-renames',
    '--untracked-files=normal', '--ignored=matching', '--ignore-submodules=none')
  if (status !== '') return status
  // Lowercase tags mean assume-unchanged, S means skip-worktree.
  const files = await git(path, 'ls-files', '-v', '-z')
  return files === null || /(?:^|\0)[a-zS] /.test(files) ? null : status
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
type ListedWorkspace = OrcaWorkspace & { id: string; kind: string; name: string; path: string; hostId: string | null }

function readActivity(workspace: OrcaWorkspace | undefined, incomplete: boolean): RowData['activity'] {
  if (!workspace) return incomplete ? 'unknown' : 'unregistered'
  const status = workspace.status
  if (!status || !Number.isInteger(status.terminalCount) || status.terminalCount < 0) return 'unknown'
  if (status.terminalCount > 0 || ['working', 'permission', 'active'].includes(status.state)) return 'active'
  return ['done', 'inactive'].includes(status.state) ? 'inactive' : 'unknown'
}

function workspaceByPath<T extends ListedWorkspace>(workspaces: T[]) {
  const local = new Map<string, T>()
  for (const workspace of workspaces) {
    if (workspace.hostId !== 'local') continue
    const key = pathKey(workspace.path)
    if (!local.has(key) || readActivity(workspace, false) === 'active') local.set(key, workspace)
    else if (readActivity(local.get(key), false) !== 'active') local.set(key, { ...workspace, status: undefined })
  }
  return local
}

/** What Orca activity looks like now; a change between polls means a rescan is due. */
function activityFingerprint(workspaces: ListedWorkspace[]): string {
  return workspaces.filter(w => w.hostId === 'local')
    .map(w => [w.id, w.status?.state ?? '', w.status?.terminalCount ?? ''].join(':')).sort().join('|')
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

/** Scheduler budgets from the P0645 design dossier. Tests shorten them. */
export const timing = {
  debounceMs: 2000,
  pollMs: 60_000,
  fullScanMs: 5 * 60_000,
  maxAgeMs: 5 * 60_000,
  backoffMs: [5 * 60_000, 15 * 60_000, 30 * 60_000],
}

const statusItem = 'review-status'
let stopWorker: (() => Promise<unknown> | null) | null = null

/** Orca awaits this for up to 2 seconds: stop the timers, then let a running scan's Git calls finish. */
export async function deactivate(): Promise<void> {
  const running = stopWorker?.()
  stopWorker = null
  await running?.catch(() => { /* Its error was already recorded. */ })
}

export default function activate(orca: OrcaWorkerApi): void {
  let allowed = new Set<string>()
  let target: string | null = null
  let targetWorkspace: { id: string; name: string } | null = null
  let launching = false
  const launched = new Set<string>()
  let generation = 0
  let snapshot: Review | null = null
  let lastError = ''
  let auto = false
  let failures = 0
  let fingerprint = ''
  let inFlight: Promise<Review> | null = null
  let stopped = false
  const timers = { debounce: null as ReturnType<typeof setTimeout> | null,
    poll: null as ReturnType<typeof setTimeout> | null, full: null as ReturnType<typeof setTimeout> | null,
    expiry: null as ReturnType<typeof setTimeout> | null }

  function clear(name: keyof typeof timers) {
    const timer = timers[name]
    if (timer) clearTimeout(timer)
    timers[name] = null
  }

  function later(name: keyof typeof timers, ms: number, run: () => void) {
    clear(name)
    if (stopped) return
    timers[name] = setTimeout(() => { timers[name] = null; if (!stopped) run() }, ms)
  }

  function fresh(review: Review | null): review is Review {
    if (!review || review.generation !== generation || review.partial) return false
    const age = Date.now() - Date.parse(review.scannedAt)
    return Number.isFinite(age) && age >= 0 && age <= timing.maxAgeMs
  }

  function status(): ReviewStatus {
    return { review: snapshot, generation, scanning: inFlight !== null, auto, error: lastError }
  }

  async function publish() {
    const view = status()
    // A closed panel has nothing to update; the next status request reads the same state.
    void Promise.resolve().then(() => orca.panels.post('review.updated', view)).catch(() => { /* No panel open. */ })
    const rows = snapshot?.rows ?? []
    const holds = rows.filter(row => row.verdict === 'attention').length
    const reviews = rows.filter(row => row.verdict === 'review').length
    const ready = rows.filter(row => row.verdict === 'ready').length
    const item = inFlight ? { text: 'Review: scanning', tone: 'neutral' as const, icon: 'refresh' as const }
      : lastError ? { text: 'Review: error', tone: 'danger' as const, icon: 'error' as const }
      : !snapshot ? { text: auto ? 'Review: waiting' : 'Review: auto off', tone: 'neutral' as const, icon: 'branch' as const }
      // Nothing was scanned (no local Git worktree in focus): never a green "all clear".
      : !snapshot.rows.length ? { text: snapshot.partial ? 'Review: incomplete' : 'Review: no worktree',
        tone: snapshot.partial ? 'warning' as const : 'neutral' as const, icon: 'branch' as const }
      : !fresh(snapshot) ? { text: 'Review: stale', tone: 'warning' as const, icon: 'warning' as const }
      : holds + reviews > 0 ? { text: `Review: ${holds} hold · ${reviews} to review`, tone: 'warning' as const, icon: 'branch' as const }
      : { text: ready ? `Review: ${ready} ${ready === 1 ? 'candidate' : 'candidates'}` : 'Review: all clear',
        tone: 'success' as const, icon: 'check' as const }
    const tooltip = (auto ? 'Automatic mode on' : 'Automatic mode off') + ' · press to rescan. Worktree Review never removes anything.'
    try {
      await orca.host.call('statusBar.update', { id: statusItem, ...item, tooltip })
    } catch { /* The status bar is desktop-only; the panel still shows the state. */ }
    if (snapshot && fresh(snapshot)) {
      const age = Date.now() - Date.parse(snapshot.scannedAt)
      later('expiry', Math.max(0, timing.maxAgeMs - age) + 1, () => { void publish() })
    }
  }

  async function resolveTarget(): Promise<string | null> {
    const [context, inventory] = await Promise.all([
      orca.host.call('workspace.readContext'), orca.host.call('workspace.list', { includeStatus: true })])
    const selected = inventory.workspaces.find(w => w.id === context?.workspaceId)
    if (selected && selected.hostId === 'local' && selected.kind === 'worktree') {
      target = selected.path
      targetWorkspace = { id: selected.id, name: selected.name }
    }
    return target
  }

  async function scanTarget(path: string | null, startedAt: number): Promise<Review> {
    const scannedAt = new Date().toISOString()
    const empty = { rows: [], base: null, baseHead: null, scannedAt, generation: startedAt }
    if (!path) return { ...empty, message: 'Open a local Git workspace and refresh.' }
    const inventory = await orca.host.call('workspace.list', { includeStatus: true })
    const [raw, upstream, configuredBase] = await Promise.all([
      git(path, 'worktree', 'list', '--porcelain', '-z'),
      git(path, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD'),
      git(path, 'config', '--get', 'worktree-review.base'),
    ])
    if (raw === null) return { ...empty, partial: true, message: 'Git inventory could not be read.' }
    const base = await readBase(path, upstream, configuredBase)
    const baseHead = base?.head ?? null
    const local = workspaceByPath(inventory.workspaces)
    const items = registrations(raw)
    const initialRows = await mapLimited(items, async (entry, index): Promise<Omit<RowData, 'verdict' | 'blockers'>> => {
      const workspace = local.get(pathKey(entry.path))
      const [status, count, stored, actual] = await Promise.all([
        entry.stale ? null : readStatus(entry.path),
        baseHead && entry.head && !entry.stale ? git(path, 'rev-list', '--count', baseHead + '..' + entry.head) : null,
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
    const [finalInventory, finalRaw, finalBase] = await Promise.all([
      orca.host.call('workspace.list', { includeStatus: true }),
      git(path, 'worktree', 'list', '--porcelain', '-z'),
      base ? git(path, 'show-ref', '--verify', '--hash', base.name) : null,
    ])
    const incomplete = Boolean(inventory.truncated || inventory.statusTruncated ||
      finalInventory.truncated || finalInventory.statusTruncated)
    const finalLocal = workspaceByPath(finalInventory.workspaces)
    const finalEntries = new Map(registrations(finalRaw ?? '').map(item => [pathKey(item.path), item]))
    const baseChanged = base !== null && finalBase?.trim() !== baseHead
    const inventoryChanged = raw !== finalRaw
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
    fingerprint = activityFingerprint(finalInventory.workspaces)
    const messages = [
      incomplete && 'Orca inventory was partial. Unknown activity stays unverified.',
      (baseChanged || inventoryChanged) && 'Git changed during the scan. Refresh before deciding.',
      !base && 'Base branch unavailable. Use an exact branch ref such as refs/remotes/origin/main.',
    ].filter(Boolean)
    return { rows, base: base?.name ?? null, baseHead, scannedAt, generation: startedAt,
      partial: incomplete || baseChanged || inventoryChanged, message: messages.join(' ') }
  }

  /** One scan at a time: a second caller waits for the scan already running. */
  function scan(): Promise<Review> {
    if (inFlight) return inFlight
    const startedAt = generation
    inFlight = (async () => {
      try {
        const review = await scanTarget(await resolveTarget(), startedAt)
        snapshot = review
        lastError = ''
        failures = 0
        return review
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        generation += 1
        failures += 1
        throw error
      } finally {
        inFlight = null
        void publish()
        if (auto) {
          if (lastError) {
            const wait = timing.backoffMs[Math.min(failures, timing.backoffMs.length) - 1]
            later('full', wait, runFull)
          } else if (generation !== startedAt) later('debounce', timing.debounceMs, runScheduled)
        }
      }
    })()
    void publish()
    return inFlight
  }

  function runScheduled() {
    // After an error only the backoff timer (or a manual rescan) scans again.
    if (!auto || lastError || fresh(snapshot)) return
    scan().catch(() => { /* Recorded in lastError and the status bar. */ })
  }

  function runFull() {
    if (!auto) return
    later('full', timing.fullScanMs, runFull)
    scan().catch(() => { /* Recorded in lastError and the status bar. */ })
  }

  async function poll() {
    if (!auto) return
    later('poll', timing.pollMs, () => { void poll() })
    if (inFlight || lastError) return
    try {
      const inventory = await orca.host.call('workspace.list', { includeStatus: true })
      if (activityFingerprint(inventory.workspaces) !== fingerprint) invalidate()
    } catch { /* The next full scan reports the failure. */ }
  }

  function setAuto(next: boolean) {
    if (next === auto) return
    auto = next
    if (auto) {
      later('poll', timing.pollMs, () => { void poll() })
      later('full', timing.fullScanMs, runFull)
      if (!fresh(snapshot)) later('debounce', 0, runScheduled)
    } else {
      clear('debounce'); clear('poll'); clear('full')
    }
    void publish()
  }

  function invalidate() {
    generation += 1
    void publish()
    if (auto && !lastError) later('debounce', timing.debounceMs, runScheduled)
  }

  let contextKey: string | undefined
  orca.events.on('workspace.created', invalidate)
  orca.events.on('workspace.removed', invalidate)
  orca.events.on('workspace.changed', ({ context }) => {
    const next = JSON.stringify([context?.workspaceId, context?.branch,
      ...(context?.terminals.map(terminal => terminal.id).sort() ?? [])])
    const first = contextKey === undefined
    if (next === contextKey) return
    contextKey = next
    if (!first) invalidate()
  })
  orca.storage.onDidChange(({ key }) => {
    if (key !== 'auto') return
    void orca.storage.get('auto').then(value => setAuto(value === true), () => { /* Keep the current mode. */ })
  })
  orca.commands.register('rescan', async () => {
    const review = await scan()
    const holds = review.rows.filter(row => row.verdict === 'attention').length
    return `Worktree Review: ${review.rows.length} worktrees · ${holds} on hold.`
  })

  orca.panels.handle('review.status', async () => status())
  orca.panels.handle('review.scan', async () => scan())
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

  /** Only a press in the Suggestions tab reaches here: no event, timer or command launches an agent. */
  orca.panels.handle('suggest.launch', async (): Promise<SuggestionLaunch> => {
    if (launching) throw new Error('An agent is already starting.')
    launching = true
    try {
      // A scan already running may predate the latest change: scan again until the review is current.
      let review = snapshot
      for (let attempt = 0; attempt < 3 && !fresh(review); attempt += 1) {
        review = await scan()
        if (review.partial) break
      }
      if (!review) throw new Error('No review yet. Refresh, then ask again.')
      if (review.partial) throw new Error('This scan was partial. Refresh once Git and Orca settle, then ask again.')
      if (!fresh(review)) throw new Error('The worktrees kept changing during the scan. Ask again in a moment.')
      if (!review.rows.length) throw new Error(review.message || 'No worktrees to review yet.')
      const workspace = targetWorkspace
      if (!workspace) throw new Error('Focus a local Git worktree in Orca, then ask again.')
      const settings = await orca.settings.get()
      const agent = resolveAgent(settings[settingKeys.agent])
      const prompt = composePrompt(settings[settingKeys.prompt], review)
      const { terminalId } = await orca.host.call('agent.launch', { workspaceId: workspace.id, agent, prompt })
      launched.add(terminalId)
      const launch: SuggestionLaunch = {
        agent, workspaceId: workspace.id, workspaceName: workspace.name, terminalId,
        launchedAt: new Date().toISOString(), worktrees: review.rows.length,
        defaultPrompt: usesDefaultPrompt(settings[settingKeys.prompt]),
      }
      // The agent is running: a storage failure must not turn this into an error that invites a second press.
      await orca.storage.set('suggestions.last', launch).catch(() => { /* Show agent still knows this terminal. */ })
      // A panel whose request timed out while the scan ran still learns that the agent started.
      void Promise.resolve().then(() => orca.panels.post('suggest.launched', launch)).catch(() => { /* No panel open. */ })
      return launch
    } finally {
      launching = false
    }
  })
  orca.panels.handle('suggest.show', async ({ terminalId }) => {
    const stored = await orca.storage.get('suggestions.last') as SuggestionLaunch | null
    if (!launched.has(terminalId) && stored?.terminalId !== terminalId) {
      throw new Error('That terminal was not started from Suggestions.')
    }
    return orca.host.call('terminal.focus', { terminalId })
  })

  stopWorker = () => {
    stopped = true
    auto = false
    for (const name of Object.keys(timers) as (keyof typeof timers)[]) clear(name)
    return inFlight
  }
  void orca.storage.get('auto').then(value => setAuto(value === true), () => setAuto(false))
  void publish()
}
