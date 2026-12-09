import { atom, Badge, Box, Button, Callout, Code, Collapsible, EmptyState, Heading, host, IconButton, Input,
  KeyValue, Link, List, ListItem, on, plugin, read, RelativeTime, Row, Select, set, Skeleton,
  Stack, Switch, Tab, Tabs, Text, Textarea, type PanelContext } from 'orca'
import type { Review, ReviewStatus, RowData, SuggestionLaunch, Verdict } from './protocol'
import { evidence } from './review'
import { agentLabel, agents, defaultAgent, defaultPrompt, promptMaxLength, resolveAgent, settingKeys } from './suggestions'

const labels = { attention: 'Hold', review: 'Review', ready: 'Candidate', protected: 'Protected' }
const tones = { attention: 'warning', review: 'accent', ready: 'success', protected: 'neutral' } as const
// Orca paints an accent badge as a solid pill, louder than a warning: badges stay quieter than the callouts.
const badgeTones = { attention: 'warning', review: 'neutral', ready: 'success', protected: 'neutral' } as const
const icons = { attention: 'warning', review: 'info', ready: 'check', protected: 'flag' } as const
const groups = { attention: 'On hold', review: 'To review', ready: 'Cleanup candidates', protected: 'Protected' }
const order: Verdict[] = ['attention', 'review', 'ready', 'protected']
const activityLabels = {
  active: 'Session or terminal open', inactive: 'Idle', unknown: 'Unavailable', unregistered: 'Not in Orca',
}
const pageSize = 30
const snapshot = atom<Review | null>(null)
const busy = atom(false)
const message = atom('')
const notice = atom('')
const tab = atom('inventory')
const scope = atom('all')
const filter = atom('all')
const query = atom('')
const page = atom(pageSize)
const selection = atom('')
const receipt = atom('')
// Shared with the worker through the plugin's own storage: the worker owns the schedule.
const autoRefresh = atom('auto', false, { persist: 'storage' })
const workerGeneration = atom(-1)
const workerScanning = atom(false)
// While the last scan failed, automatic mode waits for the worker's backoff: events do not rescan from here either.
const scanFailed = atom(false)
const revision = atom(0)
const scannedRevision = atom(-1)
const canAutoRefresh = atom<() => boolean>(() => false)
const agentChoice = atom(defaultAgent)
const savedPrompt = atom('')
const promptDraft = atom(defaultPrompt)
const suggesting = atom(false)
const launchFailed = atom('')
const lastLaunch = atom<SuggestionLaunch | null>('suggestions.last', null, { persist: 'storage' })

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function plural(count: number, one: string, many: string) {
  return count + ' ' + (count === 1 ? one : many)
}

async function scan(): Promise<Review | null> {
  if (read(busy)) return null
  const started = read(revision)
  set(busy, true)
  set(message, '')
  try {
    const next = await plugin.request('review.scan', undefined, { timeoutMs: 120000 })
    set(snapshot, next)
    set(scanFailed, false)
    set(scannedRevision, started)
    if (read(selection) && !next.rows.some(row => row.path === read(selection))) set(selection, '')
    return next
  } catch (error) {
    set(snapshot, null)
    set(message, errorText(error))
    set(scanFailed, true)
    return null
  } finally {
    set(busy, false)
    if (read(autoRefresh) && !read(scanFailed) && read(revision) !== started && read(canAutoRefresh)()) void scan()
  }
}

function applyStatus(status: ReviewStatus) {
  set(workerGeneration, status.generation)
  set(workerScanning, status.scanning)
  set(scanFailed, Boolean(status.error))
  if (!status.review) return
  set(snapshot, status.review)
  // A worker scan of the latest generation is as current as a Refresh from this panel.
  if (status.review.generation === status.generation) set(scannedRevision, read(revision))
  if (read(selection) && !status.review.rows.some(row => row.path === read(selection))) set(selection, '')
}

async function restore(ctx: PanelContext) {
  try {
    const status = await plugin.request('review.status')
    applyStatus(status)
    if (status.review) return
  } catch { /* An older worker without status: scan as before. */ }
  if (read(canAutoRefresh)()) void scan()
}

export function setup(ctx: PanelContext) {
  let contextKey: string | undefined
  ctx.subscriptions.push(plugin.on('review.updated', applyStatus))
  ctx.subscriptions.push(plugin.on('suggest.launched', launch => {
    set(lastLaunch, launch)
    // A press whose request gave up (a long scan) did start the agent: its error no longer applies.
    if (read(launchFailed) === read(message)) set(message, '')
    set(launchFailed, '')
  }))
  set(canAutoRefresh, () => !ctx.signal.aborted && read(ctx.visible))
  ctx.subscriptions.push(on('workspace.changed', ({ context }) => {
    const next = JSON.stringify([context?.workspaceId, context?.branch,
      ...(context?.terminals.map(terminal => terminal.id).sort() ?? [])])
    if (contextKey === undefined) {
      contextKey = next
      return
    }
    if (next === contextKey) return
    contextKey = next
    set(revision, read(revision) + 1)
    if (read(autoRefresh) && !read(scanFailed) && read(canAutoRefresh)()) void scan()
  }))
  void restore(ctx)
  void loadSettings()
}

/** The plugin's own settings: the same values Orca Settings shows under Worktree Review. */
async function loadSettings() {
  try {
    const { settings } = await host.call('settings.get')
    const prompt = typeof settings[settingKeys.prompt] === 'string' ? String(settings[settingKeys.prompt]).trim() : ''
    // An unsaved draft survives a reload: only a draft equal to what was saved follows Orca Settings.
    const editing = storedPrompt(read(promptDraft)) !== read(savedPrompt)
    set(agentChoice, resolveAgent(settings[settingKeys.agent]))
    set(savedPrompt, prompt)
    if (!editing) set(promptDraft, prompt || defaultPrompt)
  } catch (error) {
    set(message, errorText(error))
  }
}

/** The default prompt is stored as empty, so a later release's better default reaches people who never changed it. */
function storedPrompt(draft: string) {
  const text = draft.trim()
  return text === defaultPrompt ? '' : text
}

/** The choice shows once Orca has saved it, so the Ask button always names the agent the worker will start. */
async function chooseAgent(agent: string) {
  const previous = read(agentChoice)
  set(agentChoice, agent)
  try {
    await host.call('settings.set', { key: settingKeys.agent, value: agent })
  } catch (error) {
    set(agentChoice, previous)
    set(message, errorText(error))
  }
}

async function savePrompt(draft: string) {
  const value = storedPrompt(draft)
  await host.call('settings.set', { key: settingKeys.prompt, value })
  set(savedPrompt, value)
  set(promptDraft, value || defaultPrompt)
}

async function askForSuggestions() {
  if (read(suggesting)) return
  set(suggesting, true)
  set(message, '')
  try {
    if (storedPrompt(read(promptDraft)) !== read(savedPrompt)) await savePrompt(read(promptDraft))
    set(launchFailed, '')
    set(lastLaunch, await plugin.request('suggest.launch', undefined, { timeoutMs: 120000 }))
  } catch (error) {
    set(message, errorText(error))
    set(launchFailed, errorText(error))
  } finally {
    set(suggesting, false)
  }
}

async function showAgent(launch: SuggestionLaunch) {
  try {
    const { focused } = await plugin.request('suggest.show', { terminalId: launch.terminalId })
    if (!focused) set(message, 'Orca could not show that terminal. It may have been closed.')
  } catch (error) {
    set(message, errorText(error))
  }
}

async function importReceipt() {
  set(notice, '')
  try {
    await plugin.request('review.receipt', { raw: read(receipt) })
    set(receipt, '')
    set(notice, 'Receipt saved locally.')
    await scan()
  } catch (error) {
    set(message, errorText(error))
  }
}

async function openWorkspace(row: RowData) {
  if (!row.workspaceId) return
  try {
    await plugin.request('review.open', { workspaceId: row.workspaceId })
  } catch (error) {
    set(message, errorText(error))
  }
}

function plain(value: string) {
  return value.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ')
    .replace(/[\\`*_[\]<>|]/g, '\\$&')
}

async function saveFile(name: string, data: string, mimeType: string) {
  try {
    await host.call('files.saveAs', { suggestedName: name, mimeType, data })
  } catch (error) {
    set(message, errorText(error))
  }
}

function saveMarkdown(name: string, lines: string[]) {
  return saveFile(name, lines.join('\n') + '\n', 'text/markdown')
}

function reviewLines(review: Review, row: RowData) {
  return [
    '## ' + plain(row.name), '', '- Branch: ' + plain(row.branch), '- Commit: ' + plain(row.head),
    '- Base: ' + plain(review.base ?? 'Unknown'), '- Verdict: ' + labels[row.verdict],
    '- Recorded test: ' + plain(evidence(row)), ...row.blockers.map(reason => '- ' + plain(reason)), '',
  ]
}

function behindWorker(review: Review) {
  return review.generation !== undefined && read(workerGeneration) > review.generation
}

function savePlan(review: Review, format: 'markdown' | 'json') {
  const age = Date.now() - Date.parse(review.scannedAt)
  if (read(scannedRevision) !== read(revision) || behindWorker(review) || review.partial
    || !Number.isFinite(age) || age < 0 || age > 5 * 60 * 1000) {
    set(message, 'Refresh the scan before saving the plan.')
    return
  }
  const candidates = review.rows.filter(row => row.verdict === 'ready')
  if (!candidates.length || !review.base || !review.baseHead) return
  if (format === 'json') {
    const plan = {
      schema: 1, scannedAt: review.scannedAt, base: review.base, baseHead: review.baseHead,
      candidates: candidates.map(row => ({ branch: row.branch, head: row.head })),
    }
    return saveFile('worktree-cleanup-plan.json', JSON.stringify(plan, null, 2) + '\n', 'application/json')
  }
  return saveMarkdown('worktree-cleanup-plan.md', [
    '# Worktree cleanup plan', '', 'Scanned: ' + review.scannedAt, '',
    'Before any removal, verify the current state again and confirm that the checkout owner has released it.',
    'Use the repository’s normal cleanup process and retain the branch unless its removal is separately approved.', '',
    ...candidates.flatMap(row => reviewLines(review, row)),
  ])
}

function nextStep(row: RowData) {
  if (row.verdict === 'protected') return 'Keep this checkout as the repository base.'
  if (row.stale) return 'Check that the worktree directory and its Git registration still match.'
  if (row.snapshotChanged) return 'Refresh after Git settles before using this result.'
  if (row.locked || row.inProgress) return 'Finish the Git operation or confirm why this worktree is locked.'
  if (row.dirty || row.ignored) return 'Review the local files with the checkout owner and preserve any work they need.'
  if (row.dirty === null || row.ignored === null || row.inProgress === null) return 'Check that Git can read this checkout and refresh.'
  if (row.activity === 'active') return 'Let the session finish and close its terminals when the work is saved.'
  if (row.activity !== 'inactive') return 'Confirm activity in Orca before considering this checkout for removal.'
  if (row.commitsAhead !== 0) return 'Verify the base branch and review any commits still outside it.'
  if (row.verdict === 'ready') return 'Review this candidate in the cleanup plan and recheck it before removal.'
  return 'Rerun the project checks in this worktree and import a receipt for its current commit.'
}

function reasonTitle(row: RowData) {
  if (row.verdict === 'protected') return 'Protected checkout'
  if (row.verdict === 'ready') return 'Passed every check'
  return row.blockers.length === 1 ? '1 blocker' : row.blockers.length + ' blockers'
}

function summaryLine(row: RowData) {
  const extra = row.blockers.length - 1
  return row.blockers[0] + (row.verdict !== 'ready' && row.verdict !== 'protected' && extra > 0 ? ' · +' + extra + ' more' : '')
}

function inspect(row: RowData) {
  set(selection, row.path)
  set(tab, 'inventory')
}

function WorktreeDetails({ row, review, disabled, queue }: {
  row: RowData; review: Review; disabled: boolean; queue: RowData[]
}) {
  const index = queue.findIndex(item => item.path === row.path)
  const following = index >= 0 && index < queue.length - 1 ? queue[index + 1] : undefined
  return <Stack gap="md">
    <Row justify="between" align="center" gap="xs">
      <Button size="sm" variant="ghost" onPress={() => set(selection, '')}>Back to worktrees</Button>
      {index >= 0 && queue.length > 1 && <Row gap="xs" align="center">
        <Text muted size="xs">{`${index + 1} of ${queue.length}`}</Text>
        <IconButton icon="next" label="Next worktree" tooltip="Next worktree" size="sm" variant="ghost" disabled={!following}
          onPress={() => following && set(selection, following.path)} />
      </Row>}
    </Row>
    <Stack gap="xs">
      <Row justify="between" align="start" gap="sm">
        <Heading level={2}>{row.name}</Heading>
        <Badge tone={badgeTones[row.verdict]}>{labels[row.verdict]}</Badge>
      </Row>
      <Text muted size="sm">{row.branch}</Text>
    </Stack>
    <Callout tone={tones[row.verdict]} title={reasonTitle(row)}>
      <Stack gap="xs">
        {row.blockers.map(reason => <Text key={reason} size="sm">{reason}</Text>)}
      </Stack>
    </Callout>
    <Text muted size="xs" weight="medium">Evidence</Text>
    <KeyValue label="Evidence" items={[
      { label: 'Commit', value: row.head.slice(0, 12) || 'Unknown', code: true },
      { label: 'Commits outside base', value: row.commitsAhead ?? 'Unknown',
        tone: row.commitsAhead === 0 ? undefined : 'warning' },
      { label: 'Orca activity', value: activityLabels[row.activity],
        tone: row.activity === 'inactive' ? undefined : 'warning' },
      { label: 'Recorded check', value: evidence(row),
        tone: evidence(row) === 'Tests passed' ? 'success' : evidence(row) === 'Tests failed' ? 'danger' : undefined },
      ...(row.receipt ? [{ label: 'Receipt', value: row.receipt.command + ' · ' + row.receipt.checkedAt }] : []),
      { label: 'Base', value: review.base ?? 'Unavailable', code: Boolean(review.base) },
    ]} />
    <Box border radius="md" padding="md" gap="sm">
      <Text muted size="xs" weight="medium">Next step</Text>
      <Text weight="medium">{nextStep(row)}</Text>
      <Row gap="xs" wrap>
        {row.workspaceId && <Button variant="solid" disabled={disabled} onPress={() => openWorkspace(row)}>Open worktree</Button>}
        {row.verdict === 'ready' && <Button variant="outline" onPress={() => set(tab, 'cleanup')}>Cleanup plan</Button>}
        <Button variant="outline" disabled={disabled}
          onPress={() => saveMarkdown('worktree-review.md', ['# Worktree review', '', 'Scanned: ' + review.scannedAt, '', ...reviewLines(review, row)])}>
          Save review
        </Button>
      </Row>
      {disabled && !read(busy) && <Text muted size="xs">Refresh the scan to act on this worktree.</Text>}
    </Box>
  </Stack>
}

function StatusList({ rows, limit }: { rows: RowData[]; limit: number }) {
  const shown = rows.slice(0, limit)
  return <Stack gap="md">
    {order.map(key => {
      const members = shown.filter(row => row.verdict === key)
      if (!members.length) return null
      return <Stack key={key} gap="xs">
        <Row justify="between" align="center">
          <Text size="sm" weight="semibold">{groups[key]}</Text>
          <Text muted size="xs">{rows.filter(row => row.verdict === key).length}</Text>
        </Row>
        <List label={groups[key]}>
          {members.map(row => <ListItem key={row.path} title={row.name}
            description={summaryLine(row)} icon={icons[row.verdict]} onPress={() => inspect(row)} />)}
        </List>
      </Stack>
    })}
  </Stack>
}

function Suggestions({ review, disabled }: { review: Review; disabled: boolean }) {
  const agent = read(agentChoice)
  const draft = read(promptDraft)
  const unsaved = storedPrompt(draft) !== read(savedPrompt)
  const usingDefault = storedPrompt(draft) === ''
  const launch = read(lastLaunch)
  const starting = read(suggesting)
  return <Stack gap="md">
    <Stack gap="xs">
      <Heading level={2}>Ask an agent for suggestions</Heading>
      <Text muted size="sm">{`${agentLabel(agent)} starts in your workspace with your prompt and a brief of this review (${plural(review.rows.length, 'worktree', 'worktrees')}), and suggests what to do with each one. Worktree Review itself never removes anything.`}</Text>
    </Stack>
    <Select label="Agent" value={agent} options={agents.map(item => ({ value: item.id, label: item.label }))}
      onChange={value => { void chooseAgent(value) }} />
    <Textarea label="Prompt" value={draft} rows={7} maxLength={promptMaxLength} onChange={value => set(promptDraft, value)} />
    <Row gap="xs" wrap align="center">
      <Button size="sm" variant="outline" disabled={!unsaved} onPress={() => { void savePrompt(draft).catch(error => set(message, errorText(error))) }}>Save prompt</Button>
      <Button size="sm" variant="ghost" disabled={usingDefault} onPress={() => set(promptDraft, defaultPrompt)}>Reset to default</Button>
      <Text muted size="xs">{usingDefault ? 'Default prompt: it only suggests and changes nothing.'
        : unsaved ? 'Unsaved: asking saves it first.' : 'Your prompt. The review brief is added after it.'}</Text>
    </Row>
    <Row>
      <Button variant="solid" icon="agent" disabled={disabled || starting} onPress={askForSuggestions}>
        {starting ? 'Starting ' + agentLabel(agent) + '…' : 'Ask ' + agentLabel(agent)}
      </Button>
    </Row>
    {launch && <Callout tone="success" title={`${agentLabel(launch.agent)} started in ${launch.workspaceName}`}>
      <Stack gap="sm">
        <Text size="sm">{`Sent the review of ${plural(launch.worktrees, 'worktree', 'worktrees')} with ${launch.defaultPrompt ? 'the default prompt' : 'your prompt'} · `}<RelativeTime at={Date.parse(launch.launchedAt)} /></Text>
        <Row><Button size="sm" variant="outline" onPress={() => showAgent(launch)}>Show agent</Button></Row>
      </Stack>
    </Callout>}
    <Text muted size="xs">The agent and the prompt are also in Orca Settings, under Worktree Review. The agent acts with its own permissions: the default prompt asks it only to suggest.</Text>
  </Stack>
}

export default function Panel() {
  const review = read(snapshot)
  const isBusy = read(busy) || read(workerScanning)
  const outdated = read(revision) !== read(scannedRevision) || (review !== null && behindWorker(review))
  const error = read(message)
  const selected = review?.rows.find(row => row.path === read(selection))
  const state = read(filter)
  const search = read(query).trim().toLowerCase()
  const scopeFilter = read(scope)
  const rows = review?.rows ?? []
  const inOrca = rows.filter(row => row.workspaceId)
  const visible = scopeFilter === 'orca' ? inOrca : rows
  const hidden = rows.length - visible.length
  const matching = visible.filter(row =>
    (state === 'all' || (state === 'open' ? row.verdict === 'attention' || row.verdict === 'review' : row.verdict === state))
    && (row.branch + ' ' + row.name).toLowerCase().includes(search))
    .sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict) || a.name.localeCompare(b.name))
  const limit = read(page)
  const count = (key: Verdict) => visible.filter(row => row.verdict === key).length
  const holds = count('attention')
  const reviews = count('review')
  const needs = holds + reviews
  const next = state === 'all' && !search
    ? matching.find(row => row.verdict === 'attention' || row.verdict === 'review')
    : undefined
  const candidates = rows.filter(row => row.verdict === 'ready')
  const filters = [
    { value: 'all', label: 'All · ' + visible.length },
    { value: 'open', label: 'Needs attention · ' + needs },
    ...order.map(key => ({ value: key, label: groups[key] + ' · ' + count(key) })),
  ]
  const resetList = () => { set(filter, 'all'); set(query, ''); set(page, pageSize) }

  return <Stack gap="md">
    <Row justify="between" align="center" gap="sm">
      <Heading level={1}>Worktree Review</Heading>
      <Button variant="outline" size="sm" icon="refresh" onPress={scan} disabled={isBusy}>{isBusy ? 'Scanning…' : 'Refresh'}</Button>
    </Row>
    {review && outdated && <Callout tone="warning" title="Scan out of date">
      <Stack gap="sm">
        <Text size="sm">Orca changed since this scan. Refresh before exporting or importing.</Text>
        <Row><Button size="sm" variant="outline" disabled={isBusy} onPress={scan}>Refresh now</Button></Row>
      </Stack>
    </Callout>}
    {error && <Callout tone="danger" title="Could not complete the action">
      <Stack gap="sm">
        <Text size="sm">{error}</Text>
        {!review && <Row><Button size="sm" variant="outline" disabled={isBusy} onPress={scan}>Try again</Button></Row>}
      </Stack>
    </Callout>}
    {read(notice) && <Callout tone="success">{read(notice)}</Callout>}
    {review?.message && <Callout tone="warning">{review.message}</Callout>}
    {isBusy && !review && <Stack gap="sm">
      <Text muted size="sm">Reading Git worktrees and Orca activity…</Text>
      <Skeleton shape="block" label="Loading summary" />
      <Skeleton shape="text" lines={4} label="Loading worktrees" />
    </Stack>}
    {!review && !isBusy && !error && <EmptyState icon="branch" title="Open a local Git worktree"
      description="Focus a worktree in Orca, then refresh to review every checkout of its repository." />}
    {review && rows.length === 0 && !review.message && <EmptyState icon="branch" title="No worktrees found"
      description="Git listed no checkouts for this repository. Refresh after adding one." />}
    {review && rows.length > 0 && <Tabs label="Review view" value={read(tab)} onChange={value => {
      set(tab, value)
      if (value === 'suggestions') void loadSettings()
    }}>
      <Tab value="inventory" label="Worktrees">
        {selected ? <WorktreeDetails row={selected} review={review} disabled={isBusy || outdated} queue={matching} />
          : <Stack gap="md">
            <Stack gap="xs">
              <Heading level={2}>{needs === 0 ? 'Nothing needs attention'
                : plural(needs, 'worktree needs attention', 'worktrees need attention')}</Heading>
              <Text muted size="sm">
                {`${holds} on hold · ${reviews} to review · ${plural(count('ready'), 'candidate', 'candidates')}`}
              </Text>
              <Text muted size="xs">
                {`${visible.length} shown of ${rows.length} in Git · scanned `}<RelativeTime at={Date.parse(review.scannedAt)} />
              </Text>
            </Stack>
            {next && <Box border={tones[next.verdict]} radius="md" padding="md" gap="sm">
              <Row justify="between" align="start" gap="sm">
                <Stack gap="xs">
                  <Text muted size="xs" weight="medium">Start here</Text>
                  <Text weight="semibold">{next.name}</Text>
                </Stack>
                <Badge tone={badgeTones[next.verdict]}>{labels[next.verdict]}</Badge>
              </Row>
              <KeyValue items={[
                { label: 'Why', value: summaryLine(next) },
                { label: 'Next', value: nextStep(next) },
              ]} />
              <Row><Button size="sm" variant="solid" onPress={() => inspect(next)}>Inspect</Button></Row>
            </Box>}
            {needs === 0 && candidates.length > 0 && <Callout tone="success" title="Ready for a cleanup plan">
              <Stack gap="sm">
                <Text size="sm">{plural(candidates.length, 'checkout passed', 'checkouts passed') + ' every check.'}</Text>
                <Row><Button size="sm" variant="outline" onPress={() => set(tab, 'cleanup')}>Open cleanup plan</Button></Row>
              </Stack>
            </Callout>}
            <Stack gap="sm">
              <Input type="search" label="Find a worktree" labelHidden placeholder="Find a worktree or branch" value={read(query)}
                onChange={value => { set(query, value); set(page, pageSize) }} />
              <Row gap="sm" wrap>
                <Box grow minWidth={130}>
                  <Select label="Show" value={state} options={filters}
                    onChange={value => { set(filter, value); set(page, pageSize) }} />
                </Box>
                <Box grow minWidth={130}>
                  <Select label="Scope" value={scopeFilter} options={[
                    { value: 'all', label: 'All Git · ' + rows.length }, { value: 'orca', label: 'Only in Orca · ' + inOrca.length },
                  ]} onChange={value => { set(scope, value); set(page, pageSize) }} />
                </Box>
              </Row>
              {scopeFilter === 'all' && <Text muted size="xs">
                {`${inOrca.length} open in Orca · ${rows.length - inOrca.length} only in Git`}
              </Text>}
              {scopeFilter === 'orca' && hidden > 0 && <Row gap="xs" wrap align="center">
                <Text muted size="xs">{plural(hidden, 'Git worktree', 'Git worktrees') + ' outside Orca hidden.'}</Text>
                <Link onPress={() => { set(scope, 'all'); set(page, pageSize) }}>Show all</Link>
              </Row>}
              {(state !== 'all' || search) && <Row justify="between" align="center" wrap>
                <Text muted size="sm">{matching.length + ' matching'}</Text>
                <Link onPress={resetList}>Clear filters</Link>
              </Row>}
            </Stack>
            {matching.length === 0 ? <EmptyState icon="search" title="No matching worktrees"
              description="Change the scope, status or search to see other worktrees." />
              : <StatusList rows={matching} limit={limit} />}
            {matching.length > limit && <Link onPress={() => set(page, limit + pageSize)}>{`Show ${Math.min(pageSize, matching.length - limit)} more`}</Link>}
          </Stack>}
      </Tab>
      <Tab value="cleanup" label={'Cleanup plan · ' + candidates.length}>
        <Stack gap="md">
          {candidates.length > 0 ? <Stack gap="sm">
            <Heading level={2}>{candidates.length === 1 ? '1 candidate to inspect' : candidates.length + ' candidates to inspect'}</Heading>
            <Text muted size="sm">{`Base · ${review.base ?? 'Unavailable'} · scanned `}<RelativeTime at={Date.parse(review.scannedAt)} /></Text>
            <Text size="sm">The plan records what passed this scan. It removes nothing. Verify each checkout again before anyone removes it.</Text>
            <Row gap="xs" wrap>
              <Button icon="download" disabled={isBusy || outdated || review.partial === true} onPress={() => savePlan(review, 'markdown')}>Save cleanup plan</Button>
              <Button variant="outline" disabled={isBusy || outdated || review.partial === true} onPress={() => savePlan(review, 'json')}>Export JSON</Button>
            </Row>
            {outdated && <Text muted size="xs">Refresh the scan to enable export.</Text>}
            {!outdated && review.partial && <Text muted size="xs">This scan was partial. Refresh before exporting.</Text>}
            <List label="Cleanup candidates">
              {candidates.map(row => <ListItem key={row.path} title={row.name} description={row.branch}
                icon={icons.ready} onPress={() => inspect(row)} />)}
            </List>
          </Stack> : <Stack gap="sm">
            <Heading level={2}>No cleanup candidates</Heading>
            <Text size="sm">{rows.filter(row => row.verdict === 'attention' || row.verdict === 'review').length === 0
              ? 'No worktree has passed every check yet.'
              : 'Across all ' + plural(rows.length, 'Git worktree', 'Git worktrees') + ', '
                + rows.filter(row => row.verdict === 'attention').length + ' on hold and '
                + rows.filter(row => row.verdict === 'review').length + ' to review stay out of the plan until their checks pass.'}</Text>
            <Row><Button variant="outline" onPress={() => {
              set(selection, ''); resetList(); set(tab, 'inventory')
            }}>Review worktrees</Button></Row>
          </Stack>}
        </Stack>
      </Tab>
      <Tab value="suggestions" label="Suggestions">
        <Suggestions review={review} disabled={isBusy} />
      </Tab>
    </Tabs>}
    {review && rows.length > 0 && <Collapsible title="Import test receipt" description="Record a passing check for a clean worktree">
      <Stack gap="sm">
        <Text muted size="sm">Paste the JSON receipt that verify.mjs printed in a clean worktree.</Text>
        <Textarea label="Receipt JSON" value={read(receipt)} rows={4} maxLength={12000} onChange={value => set(receipt, value)} />
        <Row><Button disabled={isBusy || outdated || !read(receipt).trim()} onPress={importReceipt}>Import receipt</Button></Row>
      </Stack>
    </Collapsible>}
    <Collapsible title="Automation" description={read(autoRefresh) ? 'On · keeps the status bar current' : 'Off · refresh by hand'}>
      <Stack gap="sm">
        <Switch label="Automatic mode" checked={read(autoRefresh)}
          onChange={value => {
            set(autoRefresh, value)
            if (value && outdated && !isBusy) void scan()
          }} />
        <Text muted size="sm">While Orca is open, even with this panel closed: rescans after workspace changes, checks Orca activity every minute and Git every 5 minutes. The status bar shows the result. It only reads and never starts an agent; nothing is ever removed.</Text>
        <Text muted size="sm">Export JSON from Cleanup plan, then recheck Git read-only from a script:</Text>
        <Code block>node check-plan.mjs worktree-cleanup-plan.json</Code>
      </Stack>
    </Collapsible>
  </Stack>
}
