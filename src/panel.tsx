import { atom, Badge, Box, Button, Callout, Collapsible, EmptyState, Heading, host, Input,
  Link, List, ListItem, plugin, read, RelativeTime, Row, Select, set, Skeleton,
  Stack, Tab, Tabs, Text, Textarea } from 'orca'
import type { Review, RowData, Verdict } from './protocol'
import { evidence } from './review'

const labels = { attention: 'Hold', review: 'Review', ready: 'Candidate', protected: 'Protected' }
const tones = { attention: 'warning', review: 'accent', ready: 'success', protected: 'neutral' } as const
const order: Verdict[] = ['attention', 'review', 'ready', 'protected']
const snapshot = atom<Review | null>(null)
const busy = atom(false)
const message = atom('')
const notice = atom('')
const tab = atom('inventory')
const scope = atom('orca')
const filter = atom('all')
const query = atom('')
const page = atom(30)
const selection = atom('')
const receipt = atom('')

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function scan(): Promise<Review | null> {
  if (read(busy)) return null
  set(busy, true)
  set(message, '')
  try {
    const next = await plugin.request('review.scan', undefined, { timeoutMs: 120000 })
    set(snapshot, next)
    return next
  } catch (error) {
    set(snapshot, null)
    set(message, errorText(error))
    return null
  } finally {
    set(busy, false)
  }
}

export function setup() { void scan() }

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
  return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[\\`*_[\]<>|]/g, '\\$&')
}

async function save(name: string, lines: string[]) {
  try {
    await host.call('files.saveAs', { suggestedName: name, mimeType: 'text/markdown', data: lines.join('\n') + '\n' })
  } catch (error) {
    set(message, errorText(error))
  }
}

function reviewLines(review: Review, row: RowData) {
  return [
    '## ' + plain(row.name), '', '- Branch: ' + plain(row.branch), '- Commit: ' + plain(row.head),
    '- Base: ' + plain(review.base ?? 'Unknown'), '- Verdict: ' + labels[row.verdict],
    '- Recorded test: ' + plain(evidence(row)), ...row.blockers.map(reason => '- ' + plain(reason)), '',
  ]
}

function savePlan(review: Review) {
  if (Date.now() - Date.parse(review.scannedAt) > 5 * 60 * 1000) {
    set(message, 'Refresh the scan before saving the plan.')
    return
  }
  const candidates = review.rows.filter(row => row.verdict === 'ready')
  if (!candidates.length) return
  return save('worktree-cleanup-plan.md', [
    '# Worktree cleanup plan', '', 'Scanned: ' + review.scannedAt, '',
    'Before any removal, verify the current state again and confirm that the checkout owner has released it.',
    'Use the repository’s normal cleanup process and retain the branch unless its removal is separately approved.', '',
    ...candidates.flatMap(row => reviewLines(review, row)),
  ])
}

function WorktreeDetails({ row, review, disabled }: { row: RowData; review: Review; disabled: boolean }) {
  return <Box border background="card" radius="md" padding="md" gap="sm">
    <Row justify="between" align="start" wrap>
      <Stack gap="xs">
        <Heading level={2}>{row.name}</Heading>
        <Text muted size="sm">{row.branch}</Text>
      </Stack>
      <Badge tone={tones[row.verdict]}>{labels[row.verdict]}</Badge>
    </Row>
    {row.blockers.map(reason => <Text key={reason}>{reason}</Text>)}
    <Text muted size="sm">{evidence(row)} · {row.head.slice(0, 12) || 'Unknown HEAD'}</Text>
    {row.receipt && <Text muted size="sm">{row.receipt.command} · {row.receipt.checkedAt}</Text>}
    <Row gap="xs" wrap>
      {row.workspaceId && <Button variant="outline" disabled={disabled} onPress={() => openWorkspace(row)}>Open worktree</Button>}
      <Button variant="outline" disabled={disabled}
        onPress={() => save('worktree-review.md', ['# Worktree review', '', 'Scanned: ' + review.scannedAt, '', ...reviewLines(review, row)])}>
        Save review
      </Button>
    </Row>
  </Box>
}

export default function Panel() {
  const review = read(snapshot)
  const isBusy = read(busy)
  const error = read(message)
  const selected = review?.rows.find(row => row.path === read(selection))
  const state = read(filter)
  const search = read(query).trim().toLowerCase()
  const scopeFilter = read(scope)
  const rows = review?.rows ?? []
  const inOrca = rows.filter(row => row.workspaceId)
  const visible = scopeFilter === 'orca' ? inOrca : rows
  const matching = visible.filter(row =>
    (state === 'all' || row.verdict === state) && (row.branch + ' ' + row.name).toLowerCase().includes(search))
    .sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict) || a.name.localeCompare(b.name))
  const limit = read(page)
  const candidates = rows.filter(row => row.verdict === 'ready')
  const counts = order.slice(0, 3).map(key => ({ key, count: visible.filter(row => row.verdict === key).length }))

  return <Stack gap="md">
    <Box background="card" border radius="md" padding="md" gap="sm">
      <Row justify="between" align="center" wrap>
        <Stack gap="xs">
          <Heading level={1}>Worktree Review</Heading>
        </Stack>
        <Button variant="outline" onPress={scan} disabled={isBusy}>{isBusy ? 'Scanning…' : 'Refresh'}</Button>
      </Row>
      {review && rows.length > 0 && <Row justify="between" wrap gap="sm">
        <Text muted size="sm">{rows.length} in Git · {inOrca.length} in Orca</Text>
        <Text muted size="sm">Scanned <RelativeTime at={Date.parse(review.scannedAt)} /></Text>
      </Row>}
    </Box>
    {error && <Callout tone="danger" title="Could not complete the action">{error}</Callout>}
    {read(notice) && <Callout tone="success">{read(notice)}</Callout>}
    {review?.message && <Callout tone="warning">{review.message}</Callout>}
    {isBusy && !review && <Stack gap="sm"><Skeleton shape="block" /><Skeleton shape="block" /></Stack>}
    {!review && !isBusy && !error && <EmptyState title="Open a local Git worktree" description="Refresh to review the repository behind it." />}
    {review && rows.length > 0 && <Tabs label="Review view" value={read(tab)} onChange={value => set(tab, value)}>
      <Tab value="inventory" label="Worktrees">
        {selected ? <Stack gap="sm">
          <Button size="sm" variant="ghost" onPress={() => set(selection, '')}>Back to worktrees</Button>
          <WorktreeDetails row={selected} review={review} disabled={isBusy} />
        </Stack> : <Stack gap="md">
          <Row gap="xs" wrap>
            {counts.map(({ key, count }) => <Button key={key} size="sm"
              variant={state === key ? 'solid' : 'outline'} tone={tones[key]}
              onPress={() => { set(filter, state === key ? 'all' : key); set(page, 30) }}>
              {count} {labels[key].toLowerCase()}
            </Button>)}
          </Row>
          <Input type="search" label="Find a worktree" labelHidden placeholder="Find a worktree or branch" value={read(query)}
            onChange={value => { set(query, value); set(page, 30) }} />
          <Select label="Scope" value={scopeFilter} options={[
            { value: 'orca', label: 'In Orca' }, { value: 'all', label: 'All Git worktrees' },
          ]} onChange={value => { set(scope, value); set(page, 30) }} />
          {state !== 'all' && <Row justify="between" align="center" wrap>
            <Text muted size="sm">{matching.length} matching</Text>
            <Link onPress={() => { set(filter, 'all'); set(page, 30) }}>Clear status</Link>
          </Row>}
          {matching.length === 0 && <EmptyState title="No matching worktrees"
            description="Change the scope, status or search to see other worktrees." />}
          <List label="Worktrees">
            {matching.slice(0, limit).map(row => <ListItem key={row.path} title={row.name}
              description={row.blockers[0]} onPress={() => set(selection, row.path)}>
              <Badge tone={tones[row.verdict]}>{labels[row.verdict]}</Badge>
            </ListItem>)}
          </List>
          {matching.length > limit && <Link onPress={() => set(page, limit + 30)}>Show {Math.min(30, matching.length - limit)} more</Link>}
          <Collapsible title="Import test receipt">
            <Stack gap="sm">
              <Text muted size="sm">Paste a JSON receipt created by verify.mjs in a clean worktree.</Text>
              <Textarea label="Receipt JSON" value={read(receipt)} rows={4} maxLength={12000} onChange={value => set(receipt, value)} />
              <Button disabled={isBusy || !read(receipt).trim()} onPress={importReceipt}>Import receipt</Button>
            </Stack>
          </Collapsible>
        </Stack>}
      </Tab>
      <Tab value="cleanup" label="Cleanup plan">
        <Stack gap="md">
          {candidates.length > 0 ? <Box background="card" border radius="md" padding="md" gap="sm">
            <Heading level={2}>{candidates.length === 1 ? '1 candidate to inspect' : candidates.length + ' candidates to inspect'}</Heading>
            <Text muted size="sm">Base · {review.base ?? 'Unavailable'}</Text>
            <Text>The plan records what passed the scan. Verify each checkout again before removing it.</Text>
            <Button disabled={isBusy} onPress={() => savePlan(review)}>Save cleanup plan</Button>
          </Box> : <Box background="card" border radius="md" padding="md" gap="sm">
            <Heading level={2}>No cleanup candidates</Heading>
            <Text>Worktrees with unresolved checks stay out of the plan.</Text>
            <Button variant="outline" onPress={() => {
              set(selection, ''); set(filter, 'all'); set(query, ''); set(tab, 'inventory')
            }}>Review worktrees</Button>
          </Box>}
          {candidates.length > 0 && <List label="Cleanup candidates">
            {candidates.map(row => <ListItem key={row.path} title={row.name} description={row.branch}
              onPress={() => { set(selection, row.path); set(tab, 'inventory') }}>
              <Badge tone="success">Inspect</Badge>
            </ListItem>)}
          </List>}
        </Stack>
      </Tab>
    </Tabs>}
  </Stack>
}
