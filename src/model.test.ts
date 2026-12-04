import { assert, test } from 'orca/testing'
import { botAsks, buildSnapshot, chatText, flatten, sortAsks, readable, screenText, mergeSnapshots, workspacesFromCli, type ApiWorkspace, type CliWorktree } from './model'

const NOW = 1_000_000_000

const api: ApiWorkspace[] = [
  {
    id: 'identity:wt2:local:aaa',
    kind: 'worktree',
    name: 'menu-top',
    project: 'storefront',
    branch: 'feature/menu-top',
    status: { state: 'active', lastActivityAt: NOW - 60_000 },
    agents: [
      { terminalId: 'term_1', title: 'Claude Code', agent: 'claude', state: 'waiting', stateStartedAt: NOW - 5_000 },
      { terminalId: 'term_2', title: 'Refactor', agent: 'claude', state: 'working', stateStartedAt: NOW - 1_000 }
    ]
  },
  {
    id: 'proj::/path/web',
    kind: 'folder',
    name: 'drafts',
    project: 'web',
    branch: null,
    status: { state: 'inactive', lastActivityAt: NOW - 3_600_000 },
    agents: [
      // The API lost this pane's terminal; the CLI still has it, stamped 1 ms apart.
      { terminalId: null, title: null, agent: 'claude', state: 'done', stateStartedAt: NOW - 90_000 },
      // Closed session: no terminal anywhere.
      { terminalId: null, title: null, agent: 'claude', state: 'done', stateStartedAt: NOW - 999_999 }
    ]
  },
  {
    id: 'proj::/path/web',
    kind: 'folder',
    name: 'Blog',
    project: 'web',
    branch: null,
    status: null,
    agents: []
  }
]

const cli: CliWorktree[] = [
  {
    worktreeId: 'x::/whatever',
    displayName: 'menu-top',
    identity: { key: 'wt2:local:aaa' },
    linkedPR: {
      number: 143,
      state: 'draft',
      title: 'feat: top',
      url: 'https://github.com/acme/menu/pull/143',
      checksStatus: 'success',
      checksSummary: { passed: 6, total: 6 }
    },
    agents: [
      { address: 'term_1', state: 'waiting', conversationName: 'Categoría TOP', lastAssistantMessage: '**¿Sigo** con `iOS`?\n\n| a | b |\n|---|---|' },
      { address: 'term_2', state: 'working', conversationName: 'Refactor', toolName: 'Bash', toolInput: 'npm test' }
    ]
  },
  { worktreeId: 'proj::/path/web', displayName: 'Blog', agents: [] },
  {
    worktreeId: 'proj::/path/web',
    displayName: 'drafts',
    agents: [{ address: 'term_9', state: 'done', stateStartedAt: NOW - 90_001, conversationName: 'Update drafts', lastAssistantMessage: 'Hecho.' }]
  }
]

test('sorts agents into waiting and working, enriched from the CLI', () => {
  const snap = buildSnapshot(api, cli, NOW)
  assert.deepEqual(
    snap.waiting.map((a) => [a.title, a.state, a.terminalId, a.lastMessage]),
    [
      ['Update drafts', 'done', 'term_9', 'Hecho.'], // waited longest: first
      ['Categoría TOP', 'waiting', 'term_1', '¿Sigo con iOS?']
    ]
  )
  assert.deepEqual(
    snap.working.map((a) => [a.title, a.activity]),
    [['Refactor', 'Bash · npm test']]
  )
  assert.equal(snap.enrichmentError, null)
})

test('lists every worktree with branch, PR and counts, latest activity first', () => {
  const snap = buildSnapshot(api, cli, NOW)
  assert.deepEqual(
    snap.worktrees.map((w) => [w.name, w.branch, w.pr?.number ?? null, w.pr?.checks ?? null, w.agentsWaiting, w.agentsWorking]),
    [
      ['menu-top', 'feature/menu-top', 143, 'success', 1, 1],
      ['drafts', null, null, null, 1, 0],
      ['Blog', null, null, null, 0, 0]
    ]
  )
  assert.equal(snap.worktrees[0].pr?.url, 'https://github.com/acme/menu/pull/143')
})

test('keeps only http(s) PR links', () => {
  const odd = [{ ...cli[0], linkedPR: { ...cli[0].linkedPR!, url: 'javascript:alert(1)' } }]
  assert.equal(buildSnapshot(api, odd, NOW).worktrees.find((w) => w.pr)?.pr?.url, null)
})

test('works without the CLI: API data only', () => {
  const snap = buildSnapshot(api, null, NOW, 'spawn orca ENOENT')
  assert.equal(snap.enrichmentError, 'spawn orca ENOENT')
  // The folder agent had no terminal in the API and none to borrow: it is left out.
  assert.deepEqual(
    snap.waiting.map((a) => [a.title, a.lastMessage]),
    [['Claude Code', null]]
  )
  assert.equal(snap.worktrees[0].pr, null)
})

test('readable keeps the whole answer with its line breaks, squeezing blank runs and cutting the very long', () => {
  assert.equal(readable('Hecho.\r\n\n\n\n- uno  \n- dos\n'), 'Hecho.\n\n- uno\n- dos')
  assert.equal(readable('  \n '), null)
  assert.equal(readable(null), null)
  const long = readable('a'.repeat(5000))
  assert.equal(long?.length, 4000)
  assert.ok(long?.endsWith('…'))
  // A row carries both: one line for the list, the whole answer for when it is expanded.
  const row = buildSnapshot(api, cli, NOW).waiting[0]
  assert.equal(row.message, 'Hecho.')
})

test('screenText keeps what the agent said and cuts its input box and status lines', () => {
  const rule = '─'.repeat(60)
  assert.equal(
    screenText(['', '⏺ Hecho. Los 6 checks pasan.  ', '', '✻ Worked for 3s', rule, '❯ ', rule, '  [Opus] 37%', '  ⏵⏵ bypass on', '']),
    '⏺ Hecho. Los 6 checks pasan.\n\n✻ Worked for 3s'
  )
  // A rule high up in the answer (a table, a divider) is the agent's text, not its footer.
  const long = [rule, ...Array.from({ length: 20 }, (_, i) => `línea ${i}`)]
  assert.equal(screenText(long), long.join('\n'))
  assert.equal(screenText(['', '  ', rule, '❯']), null)
  // Codex: no rule, an input line a few rows from the bottom.
  assert.equal(
    screenText(['› Revisa el PR', '• Listo, sin cambios.', '  Worked for 18s', '› Ask Codex to do anything', '  GPT default · ~/app', '  ? for shortcuts', '']),
    '› Revisa el PR\n• Listo, sin cambios.\n  Worked for 18s'
  )
})

test('flatten keeps one readable line and cuts it', () => {
  assert.equal(flatten('# Hecho\n\n- uno\n- [dos](http://x)'), 'Hecho uno dos')
  assert.equal(flatten(''), null)
  const long = flatten('a'.repeat(500))
  assert.equal(long?.length, 140)
  assert.ok(long?.endsWith('…'))
})

test('an agent the API still calls working, but the CLI does not, is idle and waits on you', () => {
  const stuck: ApiWorkspace[] = [
    {
      id: 'identity:wt2:local:bbb',
      kind: 'worktree',
      name: 'voice-to-order',
      project: 'storefront',
      branch: 'feature/voice-to-order',
      status: null,
      agents: [{ terminalId: 'term_5', title: 'Voz', agent: 'claude', state: 'working', stateStartedAt: NOW - 86_400_000 }]
    }
  ]
  const seen: CliWorktree[] = [{ worktreeId: 'x', identity: { key: 'wt2:local:bbb' }, agents: [] }]
  const snap = buildSnapshot(stuck, seen, NOW)
  assert.deepEqual(snap.working, [])
  assert.deepEqual(snap.waiting.map((a) => [a.title, a.state]), [['Voz', 'idle']])
  // Without the CLI there is nothing to contradict the API: it stays working.
  assert.equal(buildSnapshot(stuck, null, NOW).working.length, 1)
})

test('an agent whose own turn is over shows that turn, though Orca still watches a background task', () => {
  const watched: ApiWorkspace[] = [
    {
      id: 'identity:wt2:local:ccc',
      kind: 'worktree',
      name: 'menu-subcategories',
      project: 'storefront',
      branch: 'feature/menu-subcategories',
      status: null,
      agents: [{ terminalId: 'term_7', title: 'Subcategorías', agent: 'claude', state: 'working', stateStartedAt: NOW - 1_700_000 }]
    }
  ]
  const cliFor = (main: string): CliWorktree[] => [
    {
      worktreeId: 'x',
      identity: { key: 'wt2:local:ccc' },
      agents: [{ address: 'term_7', state: 'working', toolName: 'Bash', mainAgent: { state: main, stateStartedAt: NOW - 30_000 } }]
    }
  ]
  const done = buildSnapshot(watched, cliFor('done'), NOW)
  assert.deepEqual(done.working, [])
  // It answered 30 s ago: done since then, not idle since the watch began.
  assert.deepEqual(done.waiting.map((a) => [a.title, a.state, a.since]), [['Subcategorías', 'done', NOW - 30_000]])
  assert.equal(buildSnapshot(watched, cliFor('waiting'), NOW).waiting[0].state, 'waiting')
  // While the agent itself works, it stays working.
  assert.equal(buildSnapshot(watched, cliFor('working'), NOW).working.length, 1)
})

test('an agent waiting on a working subagent stays working, though its own turn is over', () => {
  const api: ApiWorkspace[] = [
    {
      id: 'identity:wt2:local:ddd',
      kind: 'worktree',
      name: 'floorplan',
      project: 'waiter',
      branch: 'feature/floorplan',
      status: null,
      agents: [{ terminalId: 'term_8', title: 'Floorplan', agent: 'claude', state: 'working', stateStartedAt: NOW - 60_000 }]
    }
  ]
  const cliWith = (sub: string): CliWorktree[] => [
    {
      worktreeId: 'x',
      identity: { key: 'wt2:local:ddd' },
      agents: [
        {
          address: 'term_8',
          state: 'working',
          mainAgent: { state: 'done', stateStartedAt: NOW - 20_000 },
          subagents: [{ state: sub, agentType: 'general-purpose', description: 'Review the plan' }]
        }
      ]
    }
  ]
  const busy = buildSnapshot(api, cliWith('working'), NOW)
  assert.deepEqual(busy.waiting, [])
  assert.deepEqual(busy.working.map((a) => [a.state, a.activity]), [['working', 'Subagent · Review the plan']])
  // Once the subagent ends, the session's own turn shows again.
  assert.equal(buildSnapshot(api, cliWith('done'), NOW).waiting[0].state, 'done')
})

test('cleanTitle drops Claude markup from session titles', async () => {
  const { cleanTitle } = await import('./model')
  assert.equal(cleanTitle('<local-command-caveat>Caveat: x</local-command-caveat> Revisar PR'), 'Revisar PR')
  assert.equal(cleanTitle('<command-name>/clear</command-name>'), null)
  assert.equal(cleanTitle('Categoría TOP'), 'Categoría TOP')
})

test('chat sessions without a terminal show by their Orca session id; ones Orca closed stay out', () => {
  const ws: ApiWorkspace[] = [
    {
      id: 'identity:wt2:local:chat',
      kind: 'worktree',
      name: 'ops-plan',
      project: 'shop',
      branch: 'ops-plan',
      status: null,
      agents: [
        { terminalId: null, title: null, agent: 'codex', state: 'working', stateStartedAt: NOW - 10_000, task: { title: 'Check prod' } },
        { terminalId: null, title: null, agent: 'codex', state: 'done', stateStartedAt: NOW - 50_000 },
        { terminalId: null, title: null, agent: 'claude', state: 'done', stateStartedAt: NOW - 70_000 }
      ]
    }
  ]
  const c: CliWorktree[] = [
    {
      worktreeId: 'r::/p',
      identity: { key: 'wt2:local:chat' },
      agents: [
        { address: 'orca_session_id:w', state: 'working', stateStartedAt: NOW - 10_000, toolName: 'Bash', toolInput: 'ls', activity: { listed: true, status: 'working', unread: true } },
        { address: 'orca_session_id:d', state: 'done', stateStartedAt: NOW - 50_000, activity: { listed: true, status: 'done', unread: false } },
        { address: 'orca_session_id:x', state: 'done', stateStartedAt: NOW - 70_000, activity: { listed: false } }
      ]
    }
  ]
  const snap = buildSnapshot(ws, c, NOW)
  assert.deepEqual(
    snap.working.map((a) => [a.title, a.terminalId, a.activity]),
    [['Check prod', 'orca_session_id:w', 'Bash · ls']]
  )
  assert.deepEqual(
    snap.waiting.map((a) => [a.terminalId, a.state, a.read]),
    [['orca_session_id:d', 'done', true]]
  )
})

test('a paired server\'s workspaces keep their project name and carry the machine', () => {
  const host = { id: 'env-1', name: 'Mac mini' }
  const remote: CliWorktree[] = [
    {
      worktreeId: 'r::/home/w/a',
      workspaceKind: 'git',
      repo: 'shop',
      path: '/home/w/a',
      branch: 'refs/heads/feat-a',
      displayName: 'feat-a',
      address: { worktree: 'identity:wt2:local:rem' },
      lastActivityAt: NOW - 1_000,
      agents: [
        { address: 'orca_session_id:r1', agentType: 'codex', state: 'working', stateStartedAt: NOW - 2_000, activity: { listed: true, title: 'Accept PR C' } },
        { address: 'term_9', agentType: 'claude', state: 'waiting', stateStartedAt: NOW - 9_000, activity: { listed: true, unread: true } }
      ]
    },
    { worktreeId: 'r::/home/w/old', isArchived: true, agents: [] }
  ]
  const ws = workspacesFromCli(remote, host)
  assert.equal(ws.length, 1)
  assert.equal(ws[0].id, 'env:env-1|identity:wt2:local:rem')
  const far = buildSnapshot(ws, remote, NOW)
  assert.deepEqual(
    far.working.map((a) => [a.project, a.workspace, a.title, a.workspaceId]),
    [['shop', 'feat-a', 'Accept PR C', 'env:env-1|identity:wt2:local:rem']]
  )
  assert.deepEqual(far.waiting.map((a) => [a.terminalId, a.state, a.read]), [['term_9', 'waiting', false]])
  assert.equal(far.worktrees[0].branch, 'feat-a')
  assert.deepEqual([far.working[0].hostId, far.worktrees[0].hostId], ['env-1', 'env-1'])
  assert.equal(buildSnapshot(api, cli, NOW).working[0].hostId, null)

  const near = buildSnapshot(api, cli, NOW)
  const all = mergeSnapshots([near, far], NOW, 'Mac mini: timeout')
  assert.equal(all.working.length, near.working.length + 1)
  assert.equal(all.worktrees.length, near.worktrees.length + 1)
  assert.equal(all.enrichmentError, 'Mac mini: timeout')
  // Merged rows keep the order the panel expects: most recently started first.
  assert.ok(all.working.every((a, i) => i === 0 || all.working[i - 1].since >= a.since))
})

test('a PR linked by number alone still makes a JSON-safe row', () => {
  const host = { id: 'e', name: 'NAS' }
  const remote: CliWorktree[] = [{ worktreeId: 'r::/a', repo: 'x', linkedPR: { number: 4, state: 'unknown' }, agents: [] }]
  const snap = buildSnapshot(workspacesFromCli(remote, host), remote, NOW)
  assert.deepEqual(snap.worktrees[0].pr, { number: 4, state: 'unknown', title: '#4', url: null, checks: null, passed: 0, total: 0 })
  assert.equal(JSON.stringify(snap).includes('undefined'), false)
})

test('finished chat sessions leave the board after a while; finished terminals stay', () => {
  const ws: ApiWorkspace[] = [
    {
      id: 'identity:wt2:local:bot',
      kind: 'folder',
      name: 'PM bot',
      project: 'PM bot',
      branch: null,
      status: null,
      agents: [
        { terminalId: null, title: null, agent: 'claude', state: 'done', stateStartedAt: NOW - 30 * 60_000 },
        { terminalId: null, title: null, agent: 'claude', state: 'done', stateStartedAt: NOW - 5 * 3_600_000 },
        { terminalId: 'term_old', title: 'Old', agent: 'claude', state: 'done', stateStartedAt: NOW - 6 * 3_600_000 }
      ]
    }
  ]
  const c: CliWorktree[] = [
    {
      worktreeId: 'b',
      identity: { key: 'wt2:local:bot' },
      agents: [
        { address: 'orca_session_id:recent', state: 'done', stateStartedAt: NOW - 30 * 60_000 },
        { address: 'orca_session_id:old', state: 'done', stateStartedAt: NOW - 5 * 3_600_000 },
        { address: 'term_old', state: 'done', stateStartedAt: NOW - 6 * 3_600_000 }
      ]
    }
  ]
  const snap = buildSnapshot(ws, c, NOW)
  assert.deepEqual(snap.waiting.map((a) => a.terminalId), ['term_old', 'orca_session_id:recent'])
})

test('a chat session carries where Orca keeps its tab; a bot\'s chat also names its bot', () => {
  const ws: ApiWorkspace[] = [
    {
      id: 'identity:wt2:local:feat',
      kind: 'worktree',
      name: 'feat',
      project: 'shop',
      branch: 'feat',
      status: null,
      agents: [
        { terminalId: null, title: null, agent: 'codex', state: 'blocked', stateStartedAt: NOW - 10_000 },
        { terminalId: 'term_1', title: 'Fix', agent: 'claude', state: 'waiting', stateStartedAt: NOW - 20_000 }
      ]
    },
    {
      id: 'folder:bot1',
      kind: 'folder',
      name: 'PM',
      project: 'PM',
      branch: null,
      status: null,
      agents: [{ terminalId: null, title: null, agent: 'codex', state: 'blocked', stateStartedAt: NOW - 30_000 }]
    }
  ]
  const c: CliWorktree[] = [
    {
      worktreeId: 'repo::/w/feat',
      identity: { key: 'wt2:local:feat' },
      agents: [
        { address: 'orca_session_id:s1', paneKey: 'structured-agent-session-s1:leaf1', state: 'blocked', stateStartedAt: NOW - 10_000 },
        { address: 'term_1', paneKey: 'tab9:leaf9', state: 'waiting', stateStartedAt: NOW - 20_000 }
      ]
    },
    {
      worktreeId: 'folder:bot1',
      displayName: 'PM',
      bot: '产品经理',
      botHome: true,
      // No pane key: the click can still try the bot's own tab bar.
      agents: [{ address: 'orca_session_id:s2', state: 'blocked', stateStartedAt: NOW - 30_000 }]
    }
  ]
  const snap = buildSnapshot(ws, c, NOW)
  assert.deepEqual(
    snap.waiting.map((a) => [a.terminalId, a.chat ?? null]),
    [
      ['orca_session_id:s2', { worktreeId: 'folder:bot1', paneKey: null, bot: '产品经理' }],
      ['term_1', null],
      ['orca_session_id:s1', { worktreeId: 'repo::/w/feat', paneKey: 'structured-agent-session-s1:leaf1', bot: null }]
    ]
  )
  // Without the CLI there is nothing to reveal the chat by.
  assert.equal(buildSnapshot(ws, null, NOW).waiting.every((a) => !a.chat), true)
})

test('chatText puts what the chat waits on first, then its last answer', () => {
  assert.equal(chatText(null), null)
  assert.equal(chatText([{ kind: 'tool', role: undefined }]), null)
  assert.equal(
    chatText([
      { kind: 'message', role: 'assistant', text: 'Old answer' },
      { kind: 'approval', text: 'Run a command?', pending: false },
      { kind: 'message', role: 'assistant', text: 'I need to run the migration.\n\n\n\nThen test.' },
      { kind: 'approval', text: 'Run a command?', pending: true },
      { kind: 'question', text: 'Which branch?', pending: true }
    ]),
    '🔒 Needs your approval: Run a command?\n? Asks you: Which branch?\nOpen the chat to answer.\n\nI need to run the migration.\n\nThen test.'
  )
  assert.equal(chatText([{ kind: 'message', role: 'assistant', text: 'Done.' }]), 'Done.')
})

test('botAsks keeps only items waiting on you, with their question and quick replies', () => {
  const asks = botAsks('产品经理', [
    {
      uid: 'u1',
      number: 128,
      title: '账号安全',
      status: 'needs_you',
      chat: { id: 'c1' },
      question: {
        text: 'Context **here**.\n\n1. Window?\n   - 07:00',
        gist: 'Context [here](https://x).',
        decisions: [
          { question: 'Window?', replies: [{ label: '07:00', recommended: true }, { label: '02:00', detail: 'night' }] },
          { question: '', replies: [] },
          { question: 'Which?', replies: [{ label: '' }, { label: 'A' }], multi: true }
        ]
      },
      lastActivityAt: 20
    },
    { uid: 'u2', number: 7, title: 'Working on it', status: 'in_progress', lastActivityAt: 1 },
    { uid: 'u3', number: 9, title: '', status: 'needs_you', chat: null, question: null, updatedAt: 5 }
  ])
  assert.deepEqual(asks, [
    {
      key: 'ask:u1',
      bot: '产品经理',
      number: 128,
      title: '账号安全',
      gist: 'Context here.',
      text: 'Context **here**.\n\n1. Window?\n   - 07:00',
      decisions: [
        {
          question: 'Window?',
          replies: [
            { label: '07:00', detail: null, recommended: true },
            { label: '02:00', detail: 'night', recommended: false }
          ],
          multi: false
        },
        { question: 'Which?', replies: [{ label: 'A', detail: null, recommended: false }], multi: true }
      ],
      chatId: 'c1',
      since: 20
    },
    { key: 'ask:u3', bot: '产品经理', number: 9, title: '#9', gist: null, text: null, decisions: [], chatId: null, since: 5 }
  ])
  assert.deepEqual(botAsks('x', null), [])
  // The one waiting longest comes first, across bots.
  assert.deepEqual(sortAsks([...asks, ...botAsks('调度员', [{ number: 174, status: 'needs_you', lastActivityAt: 1 }])]).map((a) => a.number), [174, 9, 128])
})
