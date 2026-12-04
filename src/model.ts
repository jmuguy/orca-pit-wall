// Pure logic: joins what the plugin API reports with what `orca worktree ps --json` adds
// (PRs, session titles, last messages), and sorts it into the panel's sections.
// No Orca calls here, so src/model.test.ts can feed it fixtures.
import type { AgentRow, AgentState, AskDecision, BotAsk, ChatTarget, HostInfo, PrInfo, Snapshot, WorktreeRow } from './protocol'

/** A paired Orca server (`orca environment list`); absent for this machine. */
export type HostRef = { id: string; name: string }

/** A `workspace.list` row with its `agents.list` answer. */
export type ApiWorkspace = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  branch: string | null
  status?: { state: string; lastActivityAt: number | null } | null
  agents: ApiAgent[]
  /** Set for workspaces of a paired Orca server, which the plugin API does not list. */
  host?: HostRef | null
  /** The `orca worktree ps` row this workspace was built from, when it came from the CLI. */
  source?: CliWorktree | null
}

export type ApiAgent = {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: AgentState
  stateStartedAt: number
  sessionId?: string | null
  task?: { title: string } | null
}

/** The subset of one `orca worktree ps --json` worktree this panel reads. */
export type CliWorktree = {
  worktreeId: string
  workspaceKind?: string
  repo?: string | null
  path?: string | null
  branch?: string | null
  isArchived?: boolean
  /** `worktree` is the selector the CLI takes back with `--worktree`. */
  address?: { worktree?: string } | null
  displayName?: string
  identity?: { key?: string } | null
  linkedPR?: {
    number: number
    state?: string
    title?: string
    url?: string | null
    checksStatus?: string | null
    checksSummary?: { passed?: number; total?: number } | null
  } | null
  lastActivityAt?: number | null
  /** A bot's home folder: the bot's name. Its chats open in the bot's own tab bar. */
  bot?: string | null
  botHome?: boolean
  agents?: CliAgent[]
}

export type CliAgent = {
  /** `term_…` for a terminal pane, `orca_session_id:…` for a chat (structured) session. */
  address?: string
  /** `<tab id>:<leaf id>`, the pane Orca shows it in; a chat's tab id is `structured-agent-session-<id>`. */
  paneKey?: string | null
  agentType?: string | null
  state?: string
  stateStartedAt?: number
  conversationName?: string | null
  taskTitle?: string | null
  lastAssistantMessage?: string | null
  toolName?: string | null
  toolInput?: string | null
  /** The agent's own turn. Orca keeps `state` at "working" while it watches a background task, even one that has ended. */
  mainAgent?: { state?: string; stateStartedAt?: number } | null
  /** Subagents the session launched. While one works, the session is still working, whatever its own turn says. */
  subagents?: { state?: string; description?: string | null; agentType?: string | null }[] | null
  /** What Orca's own sidebar shows: `listed: false` means it left the list (closed or cleared). */
  activity?: { listed?: boolean; status?: string; unread?: boolean; title?: string | null } | null
}

const MESSAGE_MAX = 140
const ACTIVITY_MAX = 60
/** API and CLI stamps of the same state can differ by a few ms. */
const SAME_STATE_MS = 2000

/** One readable line from an agent's markdown answer. */
export function flatten(text: string | null | undefined, max = MESSAGE_MAX): string | null {
  if (!text) return null
  const line = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*\|.*\|\s*$/gm, ' ') // table rows
    .replace(/^\s*#+\s*/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!line) return null
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

const FULL_MESSAGE_MAX = 4000

/** The whole answer for reading in the panel: line breaks kept, blank runs squeezed, cut when very long. */
export function readable(text: string | null | undefined, max = FULL_MESSAGE_MAX): string | null {
  if (!text) return null
  const out = text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim()
  if (!out) return null
  return out.length > max ? `${out.slice(0, max - 1).trimEnd()}…` : out
}

/** How far up from the bottom an agent's input box and status lines can reach. */
const SCREEN_FOOTER_ROWS = 12
/** Codex draws no rule: its input line (`› …`) sits a few rows above the bottom, its hints under it. */
const CODEX_FOOTER_ROWS = 4

/**
 * A terminal screen as text to read in the panel: the agent's input box and status lines at the
 * bottom are cut (Claude Code draws them between full-width rules, Codex under a `› ` input line),
 * then the blank rows around what is left.
 */
export function screenText(rows: readonly string[]): string | null {
  const lines = rows.map((r) => r.replace(/\s+$/, ''))
  const from = Math.max(0, lines.length - SCREEN_FOOTER_ROWS)
  let end = lines.length
  while (end > 0 && !lines[end - 1].trim()) end--
  const rule = lines.findIndex((l, i) => i >= from && /^[─━]{20,}$/.test(l.trim()))
  const input = lines.findIndex((l, i) => i >= end - CODEX_FOOTER_ROWS && /^\s*› /.test(l))
  const cut = [rule, input].filter((i) => i >= 0)
  const kept = cut.length ? lines.slice(0, Math.min(...cut)) : lines
  const text = kept.join('\n').replace(/^\n+|\n+$/g, '')
  return text.trim() ? text : null
}

/** One entry of `orca agent read --json`: a message, a tool call, or an approval or question. */
export type ReadEntry = { kind?: string; role?: string; text?: string; pending?: boolean }

/**
 * A chat session as text to read in the panel: what it is waiting on you for (a permission, a
 * question), then its last answer. Null when there is nothing to show.
 */
export function chatText(entries: readonly ReadEntry[] | null | undefined): string | null {
  if (!entries?.length) return null
  const asks = entries
    .filter((e) => (e.kind === 'approval' || e.kind === 'question') && e.pending === true)
    .map((e) => `${e.kind === 'approval' ? '🔒 Needs your approval' : '? Asks you'}: ${(e.text ?? '').trim() || '(no text)'}`)
  const last = [...entries].reverse().find((e) => e.kind === 'message' && e.role === 'assistant' && e.text?.trim())
  const said = readable(last?.text)
  const parts = [asks.length ? `${asks.join('\n')}\nOpen the chat to answer.` : null, said].filter((p): p is string => !!p)
  return parts.length ? parts.join('\n\n') : null
}

/** The chat's place in Orca, from its `orca worktree ps` rows; null for a terminal session. */
function chatTarget(terminalId: string, cw: CliWorktree | undefined, match: CliAgent | undefined): ChatTarget | null {
  if (!isChatSession(terminalId) || !cw?.worktreeId) return null
  return {
    worktreeId: cw.worktreeId,
    paneKey: match?.paneKey && match.paneKey.includes(':') ? match.paneKey : null,
    bot: cw.botHome && cw.bot ? cw.bot : null
  }
}

function cliWorktreeFor(ws: ApiWorkspace, cli: CliWorktree[]): CliWorktree | undefined {
  if (ws.source) return ws.source
  // Git worktrees: the API id is `identity:<identity.key>`.
  const byKey = cli.find((c) => c.identity?.key && `identity:${c.identity.key}` === ws.id)
  if (byKey) return byKey
  // Folders share `<projectId>::<path>` when several point at one path; the name tells them apart.
  const sameId = cli.filter((c) => c.worktreeId === ws.id)
  return sameId.find((c) => c.displayName === ws.name) ?? (sameId.length === 1 ? sameId[0] : undefined)
}

function matchAgent(agent: ApiAgent, pool: CliAgent[]): CliAgent | undefined {
  if (agent.terminalId) {
    const exact = pool.find((c) => c.address === agent.terminalId)
    if (exact) return exact
  }
  let best: CliAgent | undefined
  let bestDelta = SAME_STATE_MS
  for (const c of pool) {
    if (c.state !== agent.state || typeof c.stateStartedAt !== 'number') continue
    const delta = Math.abs(c.stateStartedAt - agent.stateStartedAt)
    if (delta <= bestDelta) {
      best = c
      bestDelta = delta
    }
  }
  return best
}

/** A main-agent state that means its turn is over: it finished, asks, or waits for a permission. */
function isSettled(state: string | undefined): state is 'done' | 'waiting' | 'blocked' {
  return state === 'done' || state === 'waiting' || state === 'blocked'
}

/** The first subagent still working, if any. */
function workingSubagent(cli: CliAgent | undefined) {
  return cli?.subagents?.find((s) => s.state === 'working')
}

function prInfo(pr: CliWorktree['linkedPR']): PrInfo | null {
  if (!pr || typeof pr.number !== 'number') return null
  const checks = pr.checksStatus
  // Some Orca versions link a PR by number alone (`{ number, state: "unknown" }`).
  return {
    number: pr.number,
    state: pr.state ?? 'unknown',
    title: pr.title ?? `#${pr.number}`,
    url: pr.url && /^https?:\/\//.test(pr.url) ? pr.url : null,
    checks:
      checks === 'success' || checks === 'failure' || checks === 'pending' || checks === 'neutral'
        ? checks
        : null,
    passed: pr.checksSummary?.passed ?? 0,
    total: pr.checksSummary?.total ?? 0
  }
}

function activityOf(cli: CliAgent | undefined): string | null {
  const sub = workingSubagent(cli)
  if (sub) {
    const what = flatten(sub.description ?? sub.agentType, ACTIVITY_MAX)
    return what ? `Subagent · ${what}` : 'Subagent'
  }
  if (!cli?.toolName) return null
  const input = flatten(cli.toolInput, ACTIVITY_MAX)
  return input ? `${cli.toolName} · ${input}` : cli.toolName
}

/** Session titles can carry Claude's internal markup (`<local-command-caveat>…`): drop it. */
export function cleanTitle(title: string | null | undefined): string | null {
  if (!title) return null
  const text = title
    .replace(/<([a-z-]+)>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?[a-z-]+>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text || null
}

const isTerminal = (id: string | null | undefined): id is string => !!id && id.startsWith('term_')
/** Chat agents Orca runs without a terminal (e.g. started by `orchestration worker-start`). */
const isChatSession = (id: string | null | undefined): id is string => !!id && id.startsWith('orca_session_id:')

/**
 * Finished chat sessions stay on the board this long. Orchestrated workers and bots leave one
 * behind per run; older ones are history (Orca's sidebar keeps them under Done).
 */
export const CHAT_DONE_MS = 2 * 3_600_000

const AGENT_STATES: readonly string[] = ['working', 'blocked', 'waiting', 'done']

/** Workspaces of a paired Orca server, built from its `orca worktree ps` rows (archived ones left out). */
export function workspacesFromCli(cli: CliWorktree[], host: HostRef): ApiWorkspace[] {
  return cli
    .filter((c) => !c.isArchived)
    .map((c) => {
      const selector = c.address?.worktree ?? (c.identity?.key ? `identity:${c.identity.key}` : c.worktreeId)
      const name = c.displayName || c.path?.split('/').filter(Boolean).pop() || selector
      return {
        id: `env:${host.id}|${selector}`,
        kind: c.workspaceKind === 'folder-workspace' ? ('folder' as const) : ('worktree' as const),
        name,
        project: c.repo ?? null,
        branch: c.branch || null,
        status: { state: 'unknown', lastActivityAt: c.lastActivityAt ?? null },
        host,
        source: c,
        agents: (c.agents ?? [])
          .filter((a) => typeof a.state === 'string' && AGENT_STATES.includes(a.state))
          .map((a) => ({
            terminalId: a.address ?? null,
            title: null,
            agent: a.agentType ?? null,
            state: a.state as AgentState,
            stateStartedAt: a.stateStartedAt ?? 0,
            task: a.activity?.title ? { title: a.activity.title } : null
          }))
      }
    })
}

/** Joins the snapshots of several hosts into one, sorted as one. */
export function mergeSnapshots(
  parts: Snapshot[],
  now: number,
  enrichmentError: string | null,
  hosts: HostInfo[] = []
): Snapshot {
  return sortSnapshot({
    generatedAt: now,
    hosts,
    waiting: parts.flatMap((p) => p.waiting),
    working: parts.flatMap((p) => p.working),
    worktrees: parts.flatMap((p) => p.worktrees),
    enrichmentError
  })
}

function sortSnapshot(snap: Snapshot): Snapshot {
  // Longest wait first.
  snap.waiting.sort((a, b) => a.since - b.since)
  // Most recently started first.
  snap.working.sort((a, b) => b.since - a.since)
  snap.worktrees.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  return snap
}

export function buildSnapshot(
  workspaces: ApiWorkspace[],
  cli: CliWorktree[] | null,
  now: number,
  enrichmentError: string | null = null
): Snapshot {
  const waiting: AgentRow[] = []
  const working: AgentRow[] = []
  const worktrees: WorktreeRow[] = []

  for (const ws of workspaces) {
    const cw = cli ? cliWorktreeFor(ws, cli) : undefined
    const pool = [...(cw?.agents ?? [])]
    // One project on several machines is one project: rows carry `hostId` to tell them apart.
    const project = ws.project ?? cw?.displayName ?? ws.name
    const keyPrefix = ws.host ? `${ws.host.id}|` : ''
    let agentsWaiting = 0
    let agentsWorking = 0

    ws.agents.forEach((agent, index) => {
      const match = matchAgent(agent, pool)
      if (match) pool.splice(pool.indexOf(match), 1)
      // The API sometimes loses the terminal of a pane that is still open; the CLI keeps it.
      // Chat sessions have no terminal at all: the CLI names them by their Orca session id.
      const terminalId = isTerminal(agent.terminalId)
        ? agent.terminalId
        : isTerminal(match?.address) || isChatSession(match?.address)
          ? match.address
          : isChatSession(agent.terminalId)
            ? agent.terminalId
            : null
      // An agent with no open terminal or chat is a closed session: nobody is waiting there.
      if (!terminalId) return
      // A chat session Orca took off its own list was closed or cleared.
      if (isChatSession(terminalId) && match?.activity?.listed === false) return
      const genericTitle = !agent.title || agent.title === 'Claude Code' || agent.title === agent.agent
      const title =
        agent.task?.title ??
        cleanTitle(match?.taskTitle) ??
        cleanTitle(match?.conversationName) ??
        (genericTitle ? null : agent.title) ??
        agent.title ??
        agent.agent ??
        'Agente'
      // Orca keeps "working" while it watches a background task (`workingMode: "monitoring"`), even
      // one that never ends, such as an artifact watch. The agent's own turn says what it is doing:
      // done, asking, or waiting for a permission. A subagent still working keeps it working.
      const main = match?.mainAgent
      const settled =
        agent.state === 'working' &&
        !!cw &&
        match?.state === 'working' &&
        isSettled(main?.state) &&
        !workingSubagent(match)
          ? { state: main.state, since: main.stateStartedAt }
          : null
      // The API can also keep "working" after a session is cut off (Esc, Ctrl-C, a crash). When the
      // CLI answered for this workspace and does not see it working, it is idle at its prompt.
      const stale = agent.state === 'working' && !!cw && match?.state !== 'working'
      const row: AgentRow = {
        key: `${keyPrefix}${ws.id}|${ws.name}|${terminalId}|${index}`,
        state: settled ? settled.state : stale ? 'idle' : agent.state,
        since: settled?.since ?? agent.stateStartedAt,
        project,
        workspace: ws.name,
        workspaceId: ws.id,
        title,
        lastMessage: flatten(match?.lastAssistantMessage),
        message: readable(match?.lastAssistantMessage),
        activity: agent.state === 'working' && !stale && !settled ? activityOf(match) : null,
        terminalId,
        // Orca's own unread mark: a finished session already opened in Orca counts as seen.
        read: match?.activity ? match.activity.unread === false : false,
        hostId: ws.host?.id ?? null,
        agent: agent.agent ?? match?.agentType ?? null,
        chat: chatTarget(terminalId, cw, match)
      }
      if (isChatSession(terminalId) && row.state === 'done' && now - row.since > CHAT_DONE_MS) return
      if (row.state === 'working') {
        agentsWorking++
        working.push(row)
      } else {
        agentsWaiting++
        waiting.push(row)
      }
    })

    worktrees.push({
      key: `${keyPrefix}${ws.id}|${ws.name}`,
      workspaceId: ws.id,
      project,
      name: ws.name,
      branch: ws.branch ? ws.branch.replace(/^refs\/heads\//, '') : null,
      kind: ws.kind,
      pr: prInfo(cw?.linkedPR),
      lastActivityAt: ws.status?.lastActivityAt ?? cw?.lastActivityAt ?? null,
      agentsWaiting,
      agentsWorking,
      hostId: ws.host?.id ?? null
    })
  }

  return sortSnapshot({ generatedAt: now, waiting, working, worktrees, enrichmentError })
}

/** One item of `orca bot item list --json`, as far as the panel reads it. */
export type CliItem = {
  uid?: string
  number?: number
  title?: string
  status?: string
  chat?: { id?: string | null } | null
  question?: {
    text?: string | null
    gist?: string | null
    decisions?: { question?: string; replies?: { label?: string; detail?: string | null; recommended?: boolean }[]; multi?: boolean }[] | null
  } | null
  lastActivityAt?: number
  updatedAt?: number
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

/** A bot's items that wait on you, from `orca bot item list --status needs_you`; anything else is left out. */
export function botAsks(bot: string, items: readonly CliItem[] | null | undefined): BotAsk[] {
  return (items ?? []).flatMap((it): BotAsk[] => {
    if (it?.status !== 'needs_you' || typeof it.number !== 'number') return []
    const q = it.question ?? null
    const decisions: AskDecision[] = (q?.decisions ?? []).flatMap((d) => {
      const question = str(d?.question)
      if (!question) return []
      const replies = (d.replies ?? []).flatMap((r) => {
        const label = str(r?.label)
        return label ? [{ label, detail: str(r.detail), recommended: r.recommended === true }] : []
      })
      return [{ question, replies, multi: d.multi === true }]
    })
    return [
      {
        key: `ask:${it.uid ?? `${bot}#${it.number}`}`,
        bot,
        number: it.number,
        title: str(it.title) ?? `#${it.number}`,
        gist: flatten(q?.gist ?? q?.text ?? null),
        text: readable(q?.text ?? null),
        decisions,
        chatId: str(it.chat?.id),
        since: it.lastActivityAt ?? it.updatedAt ?? 0
      }
    ]
  })
}

/** Every bot's asks in one list, the one waiting longest first. */
export const sortAsks = (asks: BotAsk[]): BotAsk[] => [...asks].sort((a, b) => a.since - b.since || a.number - b.number)
