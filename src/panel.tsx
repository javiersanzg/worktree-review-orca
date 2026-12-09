import { atom, Badge, Box, Button, Callout, Code, Collapsible, EmptyState, Heading, host, IconButton, Input,
  KeyValue, Link, List, ListItem, on, plugin, read, RelativeTime, Row, Select, set, Skeleton,
  Stack, Switch, Tab, Tabs, Text, Textarea, type PanelContext } from 'orca'
import type { Review, RowData, Verdict } from './protocol'
import { evidence } from './review'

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
const scope = atom('orca')
const filter = atom('all')
const query = atom('')
const page = atom(pageSize)
const selection = atom('')
const receipt = atom('')
const autoRefresh = atom('auto-refresh', false, { persist: 'plugin' })
const revision = atom(0)
const scannedRevision = atom(-1)
const canAutoRefresh = atom<() => boolean>(() => false)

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
    set(scannedRevision, started)
    if (read(selection) && !next.rows.some(row => row.path === read(selection))) set(selection, '')
    return next
  } catch (error) {
    set(snapshot, null)
    set(message, errorText(error))
    return null
  } finally {
    set(busy, false)
    if (read(autoRefresh) && read(revision) !== started && read(canAutoRefresh)()) void scan()
  }
}

export function setup(ctx: PanelContext) {
  let contextKey: string | undefined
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
    if (read(autoRefresh) && read(canAutoRefresh)()) void scan()
  }))
  if (read(canAutoRefresh)()) void scan()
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

function savePlan(review: Review, format: 'markdown' | 'json') {
  const age = Date.now() - Date.parse(review.scannedAt)
  if (read(scannedRevision) !== read(revision) || !Number.isFinite(age) || age < 0 || age > 5 * 60 * 1000) {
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

export default function Panel() {
  const review = read(snapshot)
  const isBusy = read(busy)
  const outdated = read(revision) !== read(scannedRevision)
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
    {review && rows.length > 0 && <Tabs label="Review view" value={read(tab)} onChange={value => set(tab, value)}>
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
                    { value: 'orca', label: 'In Orca · ' + inOrca.length }, { value: 'all', label: 'All Git · ' + rows.length },
                  ]} onChange={value => { set(scope, value); set(page, pageSize) }} />
                </Box>
              </Row>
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
              <Button icon="download" disabled={isBusy || outdated} onPress={() => savePlan(review, 'markdown')}>Save cleanup plan</Button>
              <Button variant="outline" disabled={isBusy || outdated} onPress={() => savePlan(review, 'json')}>Export JSON</Button>
            </Row>
            {outdated && <Text muted size="xs">Refresh the scan to enable export.</Text>}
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
    </Tabs>}
    {review && rows.length > 0 && <Collapsible title="Import test receipt" description="Record a passing check for a clean worktree">
      <Stack gap="sm">
        <Text muted size="sm">Paste the JSON receipt that verify.mjs printed in a clean worktree.</Text>
        <Textarea label="Receipt JSON" value={read(receipt)} rows={4} maxLength={12000} onChange={value => set(receipt, value)} />
        <Row><Button disabled={isBusy || outdated || !read(receipt).trim()} onPress={importReceipt}>Import receipt</Button></Row>
      </Stack>
    </Collapsible>}
    <Collapsible title="Automation" description={read(autoRefresh) ? 'On · refreshes on Orca changes' : 'Off · refresh by hand'}>
      <Stack gap="sm">
        <Switch label="Refresh on Orca workspace changes" checked={read(autoRefresh)}
          onChange={value => {
            set(autoRefresh, value)
            if (value && outdated && !isBusy) void scan()
          }} />
        <Text muted size="sm">Refreshes while this panel is visible when the focused workspace or its terminals change. Git-only changes still need Refresh.</Text>
        <Text muted size="sm">Export JSON from Cleanup plan, then recheck Git read-only from a script:</Text>
        <Code block>node check-plan.mjs worktree-cleanup-plan.json</Code>
      </Stack>
    </Collapsible>
  </Stack>
}
