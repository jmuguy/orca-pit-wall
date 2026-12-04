import { assert, test } from 'orca/testing'
import { sampleSnapshot } from './fixtures'
import type { AgentRow } from './protocol'
import { buildView, groupPrs, groupWorktrees, KPI_KEYS, kpiList, onHost, pruneSeen, searchSessions, seenKey } from './view'

const NOW = 2_000_000_000_000

test('groups open sessions by project, the ones that need you first', () => {
  const view = buildView(sampleSnapshot(NOW), {})
  assert.deepEqual(
    view.offices.map((o) => [o.project, o.fresh, o.working]),
    [
      ['api', 1, 0],
      ['storefront', 1, 0],
      ['web', 0, 1]
    ]
  )
  assert.deepEqual(view.kpis, { fresh: 2, working: 1, idle: 0, sessions: 3, projects: 3, worktrees: 3 })
})

test('a seen finished session leaves "waiting on you"; a permission prompt never does', () => {
  const snap = sampleSnapshot(NOW)
  const [permission, done] = snap.waiting
  const view = buildView(snap, { [seenKey(permission)]: true, [seenKey(done)]: true })
  assert.deepEqual(view.fresh.map((a) => a.key), [permission.key])
  assert.deepEqual(view.looked.map((a) => a.key), [done.key])
  assert.equal(view.kpis.fresh, 1)
  const office = view.offices.find((o) => o.project === 'storefront')!
  assert.deepEqual([office.fresh, office.seen], [0, 1])
})

test('each counter opens the rows it counts', () => {
  const snap = sampleSnapshot(NOW)
  const done = snap.waiting[1]
  const view = buildView(snap, { [seenKey(done)]: true })
  const keys = (l: ReturnType<typeof kpiList>) =>
    l.kind === 'sessions' ? [l.rows.map((a) => a.key), l.seen.map((a) => a.key)] : null
  assert.deepEqual(keys(kpiList(view, snap, 'fresh')), [['a1'], []])
  assert.deepEqual(keys(kpiList(view, snap, 'working')), [['a3'], []])
  assert.deepEqual(keys(kpiList(view, snap, 'idle')), [[], []])
  assert.deepEqual(keys(kpiList(view, snap, 'sessions')), [['a1', 'a3'], ['a2']])
  for (const k of KPI_KEYS) {
    const l = kpiList(view, snap, k)
    const n = l.kind === 'sessions' ? l.rows.length + l.seen.length : l.kind === 'projects' ? l.offices.length : l.worktrees.length
    assert.equal(n, view.kpis[k], `${k} lists as many rows as it counts`)
  }
})

test('search finds open sessions holding every word, in any field, any case', () => {
  const snap = sampleSnapshot(NOW)
  const done = snap.waiting[1]
  const view = buildView(snap, { [seenKey(done)]: true })
  const keys = (q: string, more?: Parameters<typeof searchSessions>[2]) => {
    const r = searchSessions(view, q, more)
    return [r.rows.map((a) => a.key), r.seen.map((a) => a.key)]
  }
  assert.deepEqual(keys(''), [[], []])
  assert.deepEqual(keys('   '), [[], []])
  // Title, project, worktree, last message and current tool all count.
  assert.deepEqual(keys('PLATAFORMA'), [['a1'], []])
  assert.deepEqual(keys('storefront'), [[], ['a2']])
  assert.deepEqual(keys('app-banner'), [['a3'], []])
  assert.deepEqual(keys('migraciones'), [['a1'], []])
  assert.deepEqual(keys('pnpm'), [['a3'], []])
  // Every word must match, not any.
  assert.deepEqual(keys('api migraciones'), [['a1'], []])
  assert.deepEqual(keys('api pnpm'), [[], []])
  // The state and extra text from the panel (machine, PR) are searchable too.
  assert.deepEqual(keys('working'), [['a3'], []])
  // So does the agent that runs it.
  snap.working[0].agent = 'codex'
  assert.deepEqual(keys('codex'), [['a3'], []])
  assert.deepEqual(keys('mac mini', (a) => [a.key === 'a3' ? 'Mac mini' : 'This Mac']), [['a3'], []])
})

test('waiting on you goes by urgency, newest first; what to do now drops day-old finished ones', () => {
  const snap = sampleSnapshot(NOW)
  const base = snap.waiting[0]
  const row = (key: string, state: AgentRow['state'], ago: number): AgentRow => ({
    ...base,
    key,
    state,
    since: NOW - ago,
    terminalId: `term_${key}`
  })
  const H = 3_600_000
  // The snapshot keeps the longest wait first, as the CLI gives it.
  snap.waiting = [
    row('old-done', 'done', 30 * H),
    row('old-question', 'waiting', 20 * H),
    row('idle', 'idle', 5 * H),
    row('done', 'done', 2 * H),
    row('new-question', 'waiting', 1 * H),
    row('permission', 'blocked', 3 * H)
  ]
  const view = buildView(snap, {})
  assert.deepEqual(view.fresh.map((a) => a.key), ['permission', 'new-question', 'old-question', 'idle', 'done', 'old-done'])
  assert.deepEqual(view.todo.map((a) => a.key), ['permission', 'new-question', 'old-question', 'idle', 'done'])
  assert.equal(view.todoHidden, 1)
  // The counter still counts every one of them.
  assert.equal(view.kpis.fresh, 6)
})

test('a session opened from the panel stays where it was until you change tabs', () => {
  const snap = sampleSnapshot(NOW)
  const done = snap.waiting[1]
  const key = seenKey(done)
  // Clicked: saved as seen, and Orca marks it read once it is on screen.
  done.read = true
  const opened = buildView(snap, { [key]: true }, { [key]: true })
  assert.deepEqual(opened.fresh.map((a) => a.key), ['a1', 'a2'])
  assert.deepEqual(opened.todo.map((a) => a.key), ['a1', 'a2'])
  assert.equal(opened.kpis.fresh, 2)
  assert.deepEqual(opened.offices.find((o) => o.project === 'storefront')!.fresh, 1)
  // After a tab change the panel forgets what it opened, and the row moves to "already seen".
  const later = buildView(snap, { [key]: true })
  assert.deepEqual(later.fresh.map((a) => a.key), ['a1'])
  assert.deepEqual(later.looked.map((a) => a.key), ['a2'])
})

test('search reads the whole last message, not just the line the list shows', () => {
  const snap = sampleSnapshot(NOW)
  snap.waiting[0].message = 'Primera línea.\n\nY al final: zanahoria.'
  const view = buildView(snap, {})
  assert.deepEqual(searchSessions(view, 'zanahoria').rows.map((a) => a.key), ['a1'])
})

test('a seen session that changes state is new again', () => {
  const snap = sampleSnapshot(NOW)
  const done = snap.waiting[1]
  const view = buildView(snap, { [`${done.terminalId}|done|${done.since - 1}`]: true })
  assert.equal(view.fresh.length, 2)
})

test('pruneSeen forgets sessions that moved or closed', () => {
  const snap = sampleSnapshot(NOW)
  const live = seenKey(snap.waiting[1])
  assert.deepEqual(pruneSeen(snap, { [live]: true, 'term_gone|done|1': true }), { [live]: true })
  assert.equal(pruneSeen(snap, { [live]: true }), null)
})

test('groups worktrees by project, the most recently active project first', () => {
  const snap = sampleSnapshot(NOW)
  const extra = { ...snap.worktrees[0], key: 'w9', name: 'old', lastActivityAt: NOW - 86_400_000 }
  const groups = groupWorktrees([...snap.worktrees, extra])
  assert.deepEqual(groups.map((g) => g.project), ['storefront', 'api', 'notes'])
  assert.deepEqual(groups[0].worktrees.map((w) => w.key), ['w1', 'w9'])
  assert.deepEqual([groups[0].waiting, groups[0].working], [2, 0])
})

test('sorts PRs by what they need: failing checks, running, ready, drafts; merged apart', () => {
  const [draft, failing, folder] = sampleSnapshot(NOW).worktrees
  const pr = (key: string, project: string, number: number, state: string, checks: 'success' | 'pending' | null) => ({
    ...folder,
    key,
    project,
    pr: { number, state, title: key, url: null, checks, passed: 0, total: 0 }
  })
  const sections = groupPrs([
    draft,
    failing,
    folder,
    pr('ready', 'api', 1, 'open', 'success'),
    pr('running', 'api', 2, 'open', 'pending'),
    pr('merged', 'api', 3, 'merged', 'success'),
    pr('same-pr', 'api', 1, 'open', 'success'),
    pr('other-repo', 'web', 1, 'open', null)
  ])
  const keys = (rows: { key: string }[]) => rows.map((r) => r.key)
  assert.deepEqual(keys(sections.failing), ['w2'])
  assert.deepEqual(keys(sections.pending), ['running'])
  assert.deepEqual(keys(sections.ready), ['ready', 'other-repo'])
  assert.deepEqual(keys(sections.drafts), ['w1'])
  assert.deepEqual(keys(sections.finished), ['merged'])
  assert.equal(sections.active, 5)
})

test('a finished session Orca marks read counts as seen without opening it here', () => {
  const now = 1_000_000
  const snap = sampleSnapshot(now)
  snap.waiting[1].read = true
  const v = buildView(snap, {})
  assert.deepEqual(v.looked.map((a) => a.key), ['a2'])
  // A permission request never counts as seen, read or not.
  snap.waiting[0].read = true
  assert.deepEqual(buildView(snap, {}).fresh.map((a) => a.key), ['a1'])
})

test('one project on several machines is one box, counting sessions and worktrees per machine', () => {
  const now = 1_000_000
  const snap = sampleSnapshot(now)
  // A session of the same project, on a paired server.
  snap.working.push({ ...snap.working[0], key: 'far', project: 'api', workspaceId: 'env:m|x', terminalId: 'orca_session_id:far', hostId: 'm' })
  snap.worktrees.push({ ...snap.worktrees[1], key: 'far-wt', workspaceId: 'env:m|x', hostId: 'm' })
  const v = buildView(snap, {})
  const api = v.offices.filter((o) => o.project === 'api')
  assert.equal(api.length, 1)
  assert.deepEqual(api[0].hosts, [{ id: null, count: 1 }, { id: 'm', count: 1 }])
  const groups = groupWorktrees(snap.worktrees).filter((g) => g.project === 'api')
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].hosts, [{ id: null, count: 1 }, { id: 'm', count: 1 }])
})

test('inside a project box: working first, then waiting on you, then seen, newest first in each', () => {
  const now = 1_000_000
  const snap = sampleSnapshot(now)
  const base = snap.waiting[1]
  const row = (key: string, state: AgentRow['state'], ago: number, read = false): AgentRow => ({
    ...base, key, state, since: now - ago, terminalId: `term_${key}`, project: 'p', read
  })
  snap.waiting = [
    row('old-question', 'waiting', 50_000),
    row('new-done', 'done', 10_000),
    row('old-done', 'done', 90_000),
    row('seen-new', 'done', 5_000, true),
    row('seen-old', 'done', 80_000, true)
  ]
  snap.working = [row('work-old', 'working', 70_000), row('work-new', 'working', 1_000)]
  const box = buildView(snap, {}).offices.find((o) => o.project === 'p')!
  assert.deepEqual(box.sessions.map((a) => a.key), [
    'work-new', 'work-old', 'new-done', 'old-question', 'old-done', 'seen-new', 'seen-old'
  ])
})

test('the machine filter keeps one machine\'s sessions and worktrees; null is this machine', () => {
  const snap = sampleSnapshot(NOW)
  snap.waiting[0] = { ...snap.waiting[0], hostId: 'env-mini' }
  snap.worktrees[0] = { ...snap.worktrees[0], hostId: 'env-mini' }
  const keys = (s: typeof snap) => [...s.waiting, ...s.working].map((a) => a.key).sort()
  assert.deepEqual(keys(onHost(snap, 'env-mini')), ['a1'])
  assert.deepEqual(keys(onHost(snap, null)), ['a2', 'a3'])
  assert.deepEqual(keys(onHost(snap, 'env-gone')), [])
  assert.equal(onHost(snap, 'env-mini').worktrees.length, 1)
  assert.equal(onHost(snap, null).worktrees.length, snap.worktrees.length - 1)
  // The chart built from it counts only that machine.
  assert.equal(buildView(onHost(snap, 'env-mini'), {}).kpis.sessions, 1)
  assert.equal(snap.waiting.length + snap.working.length, 3, 'the snapshot itself is left whole')
})
