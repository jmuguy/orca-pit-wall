import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

// Keep the test away from the real `orca` CLI: enrichment fails and the API data still shows.
;(globalThis as unknown as { process: { env: Record<string, string> } }).process.env.PIT_WALL_ORCA_BIN =
  '/nonexistent/orca'
// …and away from Orca's own node, which would reveal a paired server's terminal for real.
;(globalThis as unknown as { process: { env: Record<string, string> } }).process.env.PIT_WALL_ORCA_APP =
  '/nonexistent/Orca.app'

const workspaces = {
  workspaces: [
    {
      id: 'identity:wt2:local:aaa',
      kind: 'worktree',
      name: 'menu-top',
      project: 'storefront',
      projectId: 'p1',
      path: '/w/menu-top',
      branch: 'feature/menu-top',
      hostId: 'local',
      status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: 5 }
    }
  ],
  truncated: false
}

const agents = {
  agents: [
    { terminalId: 'term_1', title: 'Tarea', agent: 'claude', state: 'blocked', stateStartedAt: 1 }
  ]
}

test('snapshot reads workspaces and their agents through the API', async () => {
  const host = mockHost({ results: { 'workspace.list': workspaces, 'agents.list': agents } })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('snapshot')
  assert.deepEqual(
    snap.waiting.map((a) => [a.project, a.workspace, a.title, a.state, a.terminalId]),
    [['storefront', 'menu-top', 'Tarea', 'blocked', 'term_1']]
  )
  assert.equal(snap.worktrees.length, 1)
  assert.ok(snap.enrichmentError)
  assert.deepEqual(host.callsOf('workspace.list')[0], { includeStatus: true })
  assert.deepEqual(host.callsOf('agents.list')[0], { workspaceId: 'identity:wt2:local:aaa' })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('open focuses the terminal when there is one', async () => {
  const host = mockHost({ results: { 'terminal.focus': { focused: true } } })
  const worker = await mountWorker(main, { host })
  await worker.request('open', { workspaceId: 'w1', terminalId: 'term_1' })
  assert.equal(host.callsOf('terminal.focus').length, 1)
  assert.equal(host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('open falls back to the workspace when the terminal is gone', async () => {
  const host = mockHost({
    results: { 'terminal.focus': hostError('action_failed'), 'workspace.open': { opened: true } }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('open', { workspaceId: 'w1', terminalId: 'term_x' })
  assert.deepEqual(host.callsOf('workspace.open')[0], { workspaceId: 'w1' })
  await worker.deactivate()
})

test('a chat session that cannot be brought forward opens its workspace and says so', async () => {
  const host = mockHost({ results: { 'workspace.open': { opened: true } } })
  const worker = await mountWorker(main, { host })
  // No chat target: nothing to reveal it by.
  assert.deepEqual(await worker.request('open', { workspaceId: 'w1', terminalId: 'orca_session_id:abc' }), {
    ok: true,
    fallback: true
  })
  // A target, but neither the bot's tab bar nor the reveal answer (no orca, no Orca.app here).
  const chat = { worktreeId: 'folder:b', paneKey: 'structured-agent-session-abc:leaf', bot: 'PM' }
  assert.deepEqual(await worker.request('open', { workspaceId: 'w2', terminalId: 'orca_session_id:abc', chat }), {
    ok: true,
    fallback: true
  })
  assert.equal(host.callsOf('terminal.focus').length, 0)
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'w1' }, { workspaceId: 'w2' }])
  await worker.deactivate()
})

test('a paired server\'s chat never opens another terminal of its worktree', async () => {
  const host = mockHost({ results: {} })
  const worker = await mountWorker(main, { host })
  const chat = { worktreeId: 'r::/w/a', paneKey: 'structured-agent-session-r1:leaf', bot: null }
  const answer = await worker.request('open', { workspaceId: 'env:e1|identity:wt2:local:x', terminalId: 'orca_session_id:r1', chat })
  assert.deepEqual(answer, { ok: false, fallback: true })
  assert.equal(host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('peek on a chat reads nothing when orca cannot answer', async () => {
  const host = mockHost({ results: {} })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('peek', { workspaceId: 'w1', terminalId: 'orca_session_id:abc' }), { text: null })
  await worker.deactivate()
})

test('a paired server session never goes through this machine\'s API, and says when nothing could show it', async () => {
  const host = mockHost({ results: {} })
  const worker = await mountWorker(main, { host })
  const answer = await worker.request('open', { workspaceId: 'env:e1|identity:wt2:local:x', terminalId: 'term_9' })
  assert.deepEqual(answer, { ok: false })
  assert.equal(host.callsOf('terminal.focus').length, 0)
  assert.equal(host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('bot items are left out, with the reason, when orca cannot list them', async () => {
  const host = mockHost({ results: { 'workspace.list': workspaces, 'agents.list': agents } })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('snapshot', undefined)
  assert.deepEqual(snap.asks, [])
  assert.equal(typeof snap.asksError, 'string')
  await worker.deactivate()
})

test('opening a bot needs its chat, and says when Orca would not open it', async () => {
  const host = mockHost({ results: {} })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('openBot', { bot: 'PM', chatId: null }), { ok: false })
  assert.deepEqual(await worker.request('openBot', { bot: 'PM', chatId: 'c1' }), { ok: false })
  assert.equal(host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})
