import { assert, mockHost, mount, test } from 'orca/testing'
import type { Review, RowData, SuggestionLaunch } from './protocol'
import * as panel from './panel'
import { defaultPrompt } from './suggestions'

const head = 'c'.repeat(40)
const row: RowData = {
  path: '/x/feature', name: 'Feature', branch: 'feature', head, primary: false, locked: false, stale: false,
  snapshotChanged: false, dirty: false, ignored: false, inProgress: false, commitsAhead: 2, activity: 'inactive',
  workspaceId: 'w1', receipt: null, verdict: 'review', blockers: ['No test receipt'],
}
const review = (): Review => ({ rows: [row], base: 'refs/heads/main', baseHead: head, scannedAt: new Date().toISOString(), message: '' })
const text = (view: { tree(): unknown }) => JSON.stringify(view.tree())

function launchOf(agent: string, defaultUsed: boolean): SuggestionLaunch {
  return { agent, workspaceId: 'w1', workspaceName: 'Feature', terminalId: 'term-1',
    launchedAt: new Date().toISOString(), worktrees: 1, defaultPrompt: defaultUsed }
}

test('Suggestions opens with Claude and the default prompt, and one press starts it', async () => {
  let asked = 0
  const host = mockHost({ requests: {
    'review.scan': review,
    'suggest.launch': () => { asked += 1; return launchOf('claude', true) },
    'suggest.show': () => ({ focused: true }),
  } })
  const view = await mount(panel, { host })
  await view.select({ label: 'Review view' }, 'suggestions')
  const tree = text(view)
  assert.match(tree, /Ask an agent for suggestions/)
  assert.ok(tree.includes(JSON.stringify(defaultPrompt).slice(1, 60)), 'the default prompt is shown')
  assert.match(tree, /Default prompt: it only suggests and changes nothing/)
  await view.press({ text: 'Ask Claude Code' })
  assert.equal(asked, 1)
  assert.match(text(view), /Claude Code started in Feature/)
  assert.match(text(view), /with the default prompt/)
  await view.press({ text: 'Show agent' })
  const requested = host.calls.filter(call => call.method === 'plugin.request').map(call => (call.params as { name: string }).name)
  assert.ok(requested.includes('suggest.show'))
  assert.equal(host.data().settings.suggestionPrompt ?? '', '', 'the default prompt is stored as empty')
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('each user’s agent and prompt are saved as the plugin’s settings before the launch', async () => {
  const order: string[] = []
  const host = mockHost({ requests: {
    'review.scan': review,
    'suggest.launch': () => { order.push('launch:' + String(host.data().settings.suggestionPrompt)); return launchOf('codex', false) },
  } })
  const view = await mount(panel, { host })
  await view.select({ label: 'Review view' }, 'suggestions')
  await view.select({ label: 'Agent' }, 'codex')
  assert.equal(host.data().settings.suggestionAgent, 'codex')
  await view.type({ label: 'Prompt' }, 'Only list the risky worktrees.', { replace: true })
  assert.match(text(view), /Unsaved: asking saves it first/)
  await view.press({ text: 'Ask Codex' })
  assert.deepEqual(order, ['launch:Only list the risky worktrees.'])
  assert.match(text(view), /Codex started in Feature/)
  assert.match(text(view), /with your prompt/)
  await view.type({ label: 'Prompt' }, '', { replace: true })
  assert.match(text(view), /Default prompt: it only suggests and changes nothing/, 'an empty prompt means the default')
  await view.type({ label: 'Prompt' }, 'Something else.', { replace: true })
  await view.press({ text: 'Reset to default' })
  await view.press({ text: 'Save prompt' })
  assert.equal(host.data().settings.suggestionPrompt, '')
  assert.match(text(view), /Default prompt: it only suggests and changes nothing/)
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('values chosen in Orca Settings show in the tab, and a refused launch says why', async () => {
  const host = mockHost({
    settings: { suggestionAgent: 'gemini', suggestionPrompt: 'Mine, in Spanish.' },
    requests: {
      'review.scan': review,
      'suggest.launch': () => { throw new Error('This scan was partial. Refresh once Git and Orca settle, then ask again.') },
    },
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Review view' }, 'suggestions')
  assert.match(text(view), /Mine, in Spanish\./)
  assert.match(text(view), /Your prompt\. The review brief is added after it/)
  await view.press({ text: 'Ask Gemini CLI' })
  assert.match(text(view), /Could not complete the action/)
  assert.match(text(view), /This scan was partial/)
  await view.unmount()
})

test('an unsaved prompt survives leaving the tab, and a choice Orca could not save is not shown', async () => {
  const host = mockHost({
    requests: { 'review.scan': review },
    results: { 'settings.set': () => { throw new Error('Settings are read-only right now.') } },
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Review view' }, 'suggestions')
  await view.type({ label: 'Prompt' }, 'A draft I have not saved yet.', { replace: true })
  await view.select({ label: 'Review view' }, 'inventory')
  await view.select({ label: 'Review view' }, 'suggestions')
  assert.match(text(view), /A draft I have not saved yet\./)
  assert.match(text(view), /Unsaved: asking saves it first/)
  await view.select({ label: 'Agent' }, 'codex')
  assert.match(text(view), /Settings are read-only right now/)
  assert.match(text(view), /Ask Claude Code/, 'the button still names the agent that would start')
  assert.equal(text(view).includes('Ask Codex'), false)
  await view.unmount()
})
