// Pit Wall's visual panel: an org chart of what you launched (you → projects → open sessions),
// who is waiting on you, and every worktree. It reads everything from the plugin's worker.
import '../src/protocol'
import type { FrameEvents } from 'orca/frame'
import type { AgentRow, BotAsk, PrInfo, RowState, Snapshot, WorktreeRow } from '../src/protocol'
import { short } from '../src/time'
import {
  buildView,
  canBeSeen,
  isSeenNow,
  groupWorktrees,
  kpiList,
  onHost,
  pruneSeen,
  searchSessions,
  searchTerms,
  seenKey,
  type HostCount,
  type KpiKey,
  type ProjectWorktrees,
  type PrRow,
  type Seen,
  type View
} from '../src/view'

const REFRESH_MS = 5000
/** How often to ask Orca which workspace is focused, in case `workspace.changed` did not arrive. */
const FOCUS_POLL_MS = 1000
const EVENT_DEBOUNCE_MS = 400
const SEEN_KEY = 'seen'
/** Longest animation period in index.html; every other period divides it. */
const ANIM_MS = 3200
type Tab = 'overview' | 'sessions' | 'worktrees' | 'prs'

const STATE: Record<RowState, { tag: string; color: string; legend: string }> = {
  blocked: { tag: 'PERMISSION', color: 'var(--c-blocked)', legend: 'needs permission' },
  waiting: { tag: 'QUESTION', color: 'var(--c-waiting)', legend: 'question' },
  idle: { tag: 'IDLE', color: 'var(--c-idle)', legend: 'idle' },
  done: { tag: 'DONE', color: 'var(--c-done)', legend: 'done' },
  working: { tag: 'WORKING', color: 'var(--c-working)', legend: 'working' }
}

const app = document.getElementById('app') as HTMLElement
/** Header and tabs; the search box sits between them and the body and is never redrawn. */
const top = document.getElementById('top') as HTMLElement
const searchbar = document.getElementById('searchbar') as HTMLElement
const q = document.getElementById('q') as HTMLInputElement
/** What the search box holds; while it has words, the body is the sessions that match. */
let query = ''
let snap: Snapshot | null = null
let seen: Seen = {}
/**
 * Sessions opened from the panel since the last tab change. They are saved as seen, but stay where
 * they were (dimmed, marked opened) so a click does not make the row vanish; a tab change moves them.
 */
let opened: Seen = {}
/** Rows whose terminal screen is shown under them (▾), by row key. */
const expanded = new Set<string>()
/** The last screen read for an expanded row; `loading` until its first read answers. */
const peeks = new Map<string, { text: string | null; loading: boolean }>()
const peeking = new Set<string>()

/** Reads what the session's terminal shows now, for its expanded row. */
function peek(a: AgentRow): void {
  if (peeking.has(a.key)) return
  peeking.add(a.key)
  if (!peeks.has(a.key)) peeks.set(a.key, { text: null, loading: true })
  orca.plugin
    .request('peek', { workspaceId: a.workspaceId, terminalId: a.terminalId })
    .then(({ text }) => peeks.set(a.key, { text, loading: false }))
    .catch(() => peeks.set(a.key, { text: peeks.get(a.key)?.text ?? null, loading: false }))
    .finally(() => {
      peeking.delete(a.key)
      if (expanded.has(a.key)) render()
    })
}

/** An expanded row can show its screen, or at least Orca's saved last message. */
const canExpand = (a: AgentRow): boolean =>
  !!a.terminalId?.startsWith('term_') || !!a.terminalId?.startsWith('orca_session_id:') || !!a.message
let tab: Tab = 'overview'
/** The counter whose list is open under the counters, if any. */
let openKpi: KpiKey | null = null
/** The machine the org chart shows (null: this one); undefined shows every machine. */
let pickedHost: string | null | undefined = undefined
/** Worktrees listed under the Worktrees counter before "see all". */
const KPI_WORKTREES_SHOWN = 30
let error: string | null = null
/** What a click on a bot's item did and where to answer it; cleared by the next tab change. */
let notice: string | null = null
let lastOk = 0
/** What Orca says is focused now (`workspace.changed`); null when nothing is. */
type Focus = FrameEvents['workspace.changed']['context']
let focus: Focus = null
/** The snapshot id of the focused workspace, worked out once per draw. */
let here: string | null = null
/**
 * The terminal of the session last opened from this panel. Orca says which workspace is focused
 * but not which of its tabs, so when that workspace has several sessions this one is marked.
 */
let lastOpened: string | null = null
/** How many sessions the focused workspace has, worked out once per draw. */
let hereSessions = 0
/** Rows by id, for clicks: the DOM only carries the id. */
let rows = new Map<string, AgentRow>()
/** Bot items by key, for clicks, like `rows`. */
let askRows = new Map<string, BotAsk>()
/** Each worktree's PR, so a session can show the one where it works. Rebuilt on every draw. */
let prByWorkspace = new Map<string, PrInfo>()

// ---------- data ----------

let inFlight = false
async function refresh(): Promise<void> {
  if (inFlight) return
  inFlight = true
  try {
    snap = await orca.plugin.request('snapshot', undefined, { timeoutMs: 20000 })
    lastOk = Date.now()
    error = null
    const pruned = pruneSeen(snap, seen)
    if (pruned) await saveSeen(pruned)
    // Expanded rows follow their terminal while they stay open.
    for (const a of [...snap.waiting, ...snap.working]) if (expanded.has(a.key)) peek(a)
  } catch (e) {
    error = explain(e instanceof Error ? e.message : String(e))
  } finally {
    inFlight = false
    render()
  }
}

async function loadSeen(): Promise<void> {
  try {
    const value = await orca.storage.get(SEEN_KEY)
    seen = value && typeof value === 'object' && !Array.isArray(value) ? (value as Seen) : {}
  } catch {
    seen = {}
  }
}

async function saveSeen(next: Seen): Promise<void> {
  seen = next
  try {
    await orca.storage.set(SEEN_KEY, next)
  } catch (e) {
    console.error('[pit-wall] could not save seen sessions', e)
  }
}

/**
 * Errors that only mean Pit Wall+ itself must be switched on again, said as what to do. After its
 * files change Orca can ask to approve it again, and until then every click does nothing.
 */
function explain(message: string): string {
  if (/current consent|not enabled/i.test(message))
    return 'Pit Wall+ needs your approval again (its files changed): run `orca plugin enable local.pit-wall --approve`, then reopen this panel.'
  if (/panel session is no longer available/i.test(message))
    return 'This panel lost its link to Orca: close Pit Wall+ and open it again.'
  return message
}

function openRow(row: AgentRow): void {
  if (canBeSeen(row)) opened = { ...opened, [seenKey(row)]: true }
  if (canBeSeen(row) && !seen[seenKey(row)]) {
    void saveSeen({ ...seen, [seenKey(row)]: true }).then(render)
  }
  lastOpened = row.terminalId ?? null
  open(row.workspaceId, row.terminalId, row.chat)
  render()
}

function open(workspaceId: string, terminalId?: string | null, chat?: AgentRow['chat']): void {
  const input = terminalId ? { workspaceId, terminalId, ...(chat ? { chat } : {}) } : { workspaceId }
  orca.plugin
    .request('open', input)
    .then(({ ok, fallback }) => {
      if (ok && !fallback) return
      error = !ok
        ? 'Could not open it in this window: see Pit Wall+ in `orca plugin logs`.'
        : 'Opened its workspace, but Orca would not bring this chat to the front: pick its tab there to answer it.'
      render()
    })
    .catch((e: unknown) => {
      error = explain(`Could not open: ${e instanceof Error ? e.message : String(e)}`)
      render()
    })
}

/**
 * Opens the bot an item belongs to, at the item's chat. Orca takes the answer only in its own
 * window or phone app, so the panel says where it is.
 */
function openAsk(a: BotAsk): void {
  error = null
  notice = `Opening ${a.bot}…`
  render()
  orca.plugin
    .request('openBot', { bot: a.bot, chatId: a.chatId })
    .then(({ ok }) => {
      notice = ok
        ? `${a.bot} is open in Orca: answer #${a.number} in the right sidebar, Home → Needs you.`
        : `Orca would not open ${a.bot} from here: in Orca's sidebar, under Bots, open ${a.bot} and answer #${a.number} under Needs you.`
      render()
    })
    .catch((e: unknown) => {
      notice = null
      error = explain(`Could not open ${a.bot}: ${e instanceof Error ? e.message : String(e)}`)
      render()
    })
}

/**
 * Which snapshot workspace is the one open in Orca. The context's id is not always the id
 * `workspace.list` uses, so its terminals and then its name and branch settle it.
 */
function focusedWorkspace(s: Snapshot, f: Focus): string | null {
  if (!f) return null
  if (f.workspaceId && s.worktrees.some((w) => w.workspaceId === f.workspaceId)) return f.workspaceId
  const terminals = new Set(f.terminals.map((t) => t.id))
  const byTerminal = [...s.waiting, ...s.working].find((a) => a.terminalId && terminals.has(a.terminalId))
  if (byTerminal) return byTerminal.workspaceId
  const branch = f.branch.replace(/^refs\/heads\//, '')
  const byName = s.worktrees.filter((w) => w.name === f.displayName && (!branch || w.branch === branch))
  return byName.length === 1 ? byName[0].workspaceId : null
}

/** Opens a PR in the browser. Orca asks the first time for a host the plugin has not opened before. */
function openPr(url: string): void {
  if (!orca.shell) {
    error = 'Opening links needs the Orca desktop app.'
    render()
    return
  }
  orca.shell.openExternal(url).catch((e: unknown) => {
    error = `Could not open the PR: ${e instanceof Error ? e.message : String(e)}`
    render()
  })
}

const isHere = (workspaceId: string): string => (workspaceId === here ? ' here' : '')
/** A session is open now when its workspace is and, if that workspace has several, it was the last opened here. */
const sessionIsHere = (a: AgentRow): boolean =>
  a.workspaceId === here && (hereSessions <= 1 || (!!a.terminalId && a.terminalId === lastOpened))
const HERE_TITLE = ' · open now'

// ---------- html helpers ----------

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const ago = (at: number | null): string => (at ? short(at, Date.now()) : '')

const where = (a: { project: string; workspace: string }): string =>
  a.project === a.workspace ? a.project : `${a.project} › ${a.workspace}`

const initial = (s: string): string => esc((s.trim()[0] ?? '?').toUpperCase())

const HOST_COLORS = 6
/** The machine's colour, by its place in the snapshot's host list (this machine first). */
function hostColor(hostId: string | null | undefined): string {
  const i = (snap?.hosts ?? []).findIndex((h) => h.id === (hostId ?? null))
  return `var(--h-${(i < 0 ? 0 : i) % HOST_COLORS})`
}
/** Only worth colouring when there is more than one machine. */
const manyHosts = (): boolean => (snap?.hosts?.length ?? 0) > 1
const hostStyle = (hostId: string | null | undefined): string => (manyHosts() ? ` style="--hc:${hostColor(hostId)}"` : '')
function hostName(hostId: string | null | undefined): string {
  return snap?.hosts?.find((h) => h.id === (hostId ?? null))?.name ?? ''
}
const hostOrder = (id: string | null): number => (snap?.hosts ?? []).findIndex((h) => h.id === id)
/** A group on one machine wears its colour; one spread over several stays neutral and lists them. */
const groupStyle = (hosts: HostCount[]): string => (hosts.length === 1 ? hostStyle(hosts[0].id) : '')
/** "● This Mac 12 · ● Mac mini 3" under a group's name, machines in the legend's order. */
function hostCounts(hosts: HostCount[], noun: string): string {
  if (!manyHosts()) return ''
  return `<div class="host-counts">${[...hosts]
    .sort((a, b) => hostOrder(a.id) - hostOrder(b.id))
    .map((h) => `<span title="${esc(`${h.count} ${noun} on ${hostName(h.id)}`)}">${hostDot(h.id)}${esc(hostName(h.id))} ${h.count}</span>`)
    .join('')}</div>`
}
const hostDot = (hostId: string | null | undefined): string =>
  manyHosts() ? `<span class="host-dot" style="--hc:${hostColor(hostId)}" title="${esc(hostName(hostId))}"></span>` : ''
/** Sessions on a paired server open in this window too; the tooltip says which machine runs them. */
const remoteTitle = (hostId: string | null | undefined): string => (hostId ? ` · on ${hostName(hostId)}` : '')
/** `data-host` of the All button; a machine's is its id, this one's is empty. */
const ALL_HOSTS = '*'

/** The machines over the org chart, as a filter: All, then each machine with its open sessions. */
function hostLegend(): string {
  if (!manyHosts() || !snap) return ''
  const all = [...snap.waiting, ...snap.working]
  const count = (id: string | null): number => all.filter((a) => (a.hostId ?? null) === id).length
  const chip = (key: string, label: string, n: number, on: boolean, title: string, style = ''): string =>
    `<button class="host-pick${on ? ' on' : ''}" data-host="${esc(key)}" aria-pressed="${on}" title="${esc(title)}"${style}>${label}<span class="n">${n}</span></button>`
  return `<div class="hosts" role="group" aria-label="Machines">${chip(
    ALL_HOSTS,
    'All',
    all.length,
    pickedHost === undefined,
    'Sessions on every machine'
  )}${(snap.hosts ?? [])
    .map((h) =>
      chip(
        h.id ?? '',
        hostDot(h.id) + esc(h.name),
        count(h.id),
        pickedHost === h.id,
        pickedHost === h.id ? 'Back to every machine' : `Only the sessions open on ${h.name}`,
        hostStyle(h.id)
      )
    )
    .join('')}</div>`
}
function rowId(a: AgentRow): string {
  rows.set(a.key, a)
  return esc(a.key)
}

// ---------- pieces ----------

/** Classes for a row by its state; a session you've already seen stays still. */
function live(state: RowState, isSeen: boolean): string {
  return isSeen ? ' seen' : ` s-${state}`
}

const LOCK =
  '<svg viewBox="0 0 24 26" fill="currentColor"><path d="M6 10V7a6 6 0 0 1 12 0v3h1a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V12a2 2 0 0 1 2-2h1zm3 0h6V7a3 3 0 0 0-6 0v3z"/></svg>'
const CHECK =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3L13 4.5"/></svg>'

/** The state's shape: what it is reads from the shape, motion only where something is happening. */
function icon(state: RowState): string {
  const inner =
    state === 'working'
      ? '<i></i><i></i><i></i>'
      : state === 'waiting'
        ? '?'
        : state === 'blocked'
          ? LOCK
          : state === 'done'
            ? CHECK
            : '<span class="dot"></span>'
  return `<span class="ic ic-${state}" style="--c:${STATE[state].color}">${inner}</span>`
}

/** A finished session you haven't opened yet. Only the org chart says so: the lists already split new from seen. */
const isNew = (a: AgentRow, isSeen: boolean): boolean => a.state === 'done' && !isSeen
const NEW = '<span class="new">NEW</span>'

const PR_GLYPH =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M6 9v12"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/></svg>'

/** The session's PR on its own line, a link to GitHub; nothing when its worktree has none. */
function prLine(a: AgentRow): string {
  const pr = prByWorkspace.get(a.workspaceId)
  if (!pr) return ''
  const label = `${PR_GLYPH}<b>#${pr.number}</b>`
  return pr.url
    ? `<span class="pr-line" data-pr="${esc(pr.url)}" title="${esc(`Open #${pr.number} on GitHub · ${pr.title}`)}">${label}<span class="arrow">↗</span></span>`
    : `<span class="pr-line" title="${esc(pr.title)}">${label}</span>`
}

function kpi(key: KpiKey, label: string, value: number, color: string): string {
  const on = openKpi === key
  return `<button class="kpi${value ? '' : ' zero'}${on ? ' on' : ''}" style="--c:${color}" data-kpi="${key}" aria-expanded="${on}"
      title="${esc(on ? 'Hide the list' : `Show ${label.toLowerCase()} here`)}">
    <div class="label">${label}<span class="caret">${on ? '▴' : '▾'}</span></div><div class="value">${value}</div></button>`
}

/** One project in the Projects counter's list: a click scrolls to its box in the org chart. */
function projectRow(o: View['offices'][number]): string {
  const color = o.fresh ? 'var(--c-waiting)' : o.working ? 'var(--c-working)' : 'var(--c-done)'
  const parts = [
    o.fresh ? `${o.fresh} waiting` : '',
    o.working ? `${o.working} working` : '',
    o.seen ? `${o.seen} seen` : ''
  ].filter(Boolean)
  return `<button class="item" style="--c:${color}" data-project="${esc(o.project)}" title="Show it in the org chart">
    <div class="top"><span class="office-icon" style="--c:${color}">${initial(o.project)}</span><span class="title trunc">${esc(o.project)}</span><span class="ago">${o.sessions.length}</span></div>
    <div class="sub trunc">${parts.join(' · ')}</div>
    ${hostCounts(o.hosts, 'sessions')}
  </button>`
}

/** The open counter's rows, in place under the counters. */
function kpiDrawer(view: View, s: Snapshot): string {
  if (!openKpi) return ''
  const list = kpiList(view, s, openKpi)
  let body: string
  if (list.kind === 'sessions') {
    body =
      list.rows.length || list.seen.length
        ? list.rows.map((a) => item(a)).join('') + list.seen.map((a) => item(a, true)).join('')
        : `<div class="empty">None right now.</div>`
  } else if (list.kind === 'projects') {
    body = list.offices.length ? list.offices.map(projectRow).join('') : `<div class="empty">No open sessions.</div>`
  } else {
    const shown = list.worktrees.slice(0, KPI_WORKTREES_SHOWN)
    body =
      shown.map(worktree).join('') +
      (list.worktrees.length > shown.length
        ? `<button class="hint" data-tab="worktrees">See all ${list.worktrees.length} by project →</button>`
        : '')
  }
  return `<div class="kpi-drawer">${body}</div>`
}

function node(a: AgentRow, isSeen: boolean): string {
  const s = STATE[a.state]
  const atHere = sessionIsHere(a)
  return `<button class="node${live(a.state, isSeen)}${atHere ? ' here' : ''}" data-row="${rowId(a)}"${hostStyle(a.hostId)}
      title="${esc(`${s.tag} · ${a.title} · ${where(a)}${atHere ? HERE_TITLE : ''}${remoteTitle(a.hostId)}`)}">
    ${icon(a.state)}
    <span class="body"><span class="title trunc">${esc(a.title)}</span>${
      a.workspace !== a.project ? `<span class="wt-name trunc">${esc(a.workspace)}</span>` : ''
    }${prLine(a)}</span>
    ${isNew(a, isSeen) ? NEW : ''}<span class="ago">${ago(a.since)}</span>
  </button>`
}

function office(o: View['offices'][number]): string {
  const color = o.fresh ? 'var(--c-waiting)' : o.working ? 'var(--c-working)' : 'var(--c-done)'
  const parts = [
    o.fresh ? `${o.fresh} waiting` : '',
    o.working ? `${o.working} working` : '',
    o.seen ? `${o.seen} seen` : ''
  ].filter(Boolean)
  return `<div class="office${o.fresh ? ' hot' : ''}" data-office="${esc(o.project)}"${groupStyle(o.hosts)}>
    <div class="office-head">
      <span class="office-icon" style="--c:${color}">${initial(o.project)}</span>
      <div class="trunc"><b class="trunc">${esc(o.project)}</b><small>${parts.join(' · ')}</small></div>
    </div>
    ${hostCounts(o.hosts, 'sessions')}
    ${o.sessions.map((a) => node(a, isSeenNow(a, seen, opened))).join('')}
  </div>`
}

/** Escapes text and marks the search words in it. */
function hl(text: string): string {
  const terms = searchTerms(query)
  const lower = text.toLowerCase()
  if (!terms.length || lower.length !== text.length) return esc(text)
  const on = new Array<boolean>(text.length).fill(false)
  for (const t of terms) {
    for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + 1)) on.fill(true, i, i + t.length)
  }
  let out = ''
  for (let i = 0; i < text.length; ) {
    let j = i
    while (j < text.length && on[j] === on[i]) j++
    out += on[i] ? `<mark>${esc(text.slice(i, j))}</mark>` : esc(text.slice(i, j))
    i = j
  }
  return out
}

/** A long line cut so the first search word in it shows, since the row shows one line. */
function around(text: string): string {
  const lower = text.toLowerCase()
  const at = Math.min(...searchTerms(query).map((t) => lower.indexOf(t)).filter((i) => i >= 0))
  return Number.isFinite(at) && at > 40 ? `…${text.slice(at - 20)}` : text
}

function item(a: AgentRow, isSeen = false): string {
  const s = STATE[a.state]
  const detail =
    a.state === 'working'
      ? a.activity
      : a.state === 'idle'
        ? 'Idle at the prompt, waiting for you'
        : a.lastMessage
          ? `“${a.lastMessage}”`
          : null
  const wasOpened = !isSeen && opened[seenKey(a)] === true
  const full = canExpand(a) && expanded.has(a.key)
  return `<button class="item${live(a.state, isSeen)}${wasOpened ? ' opened' : ''}${full ? ' expanded' : ''}" style="--c:${
    s.color
  }" data-row="${rowId(a)}"${a.hostId ? ` title="${esc(remoteTitle(a.hostId).slice(3))}"` : ''}>
    <div class="top">${icon(a.state)}<span class="tag">${s.tag}</span><span class="title trunc">${hl(a.title)}</span>${
      wasOpened ? '<span class="opened-mark">opened</span>' : ''
    }<span class="ago">${ago(a.since)}</span>${
      canExpand(a)
        ? `<span class="expand" data-expand="${esc(a.key)}" title="${full ? 'Hide' : 'Show what its terminal shows, here'}">${
            full ? '▴' : '▾'
          }</span>`
        : ''
    }</div>
    <div class="sub trunc">${hostDot(a.hostId)}${hl(where(a))}</div>
    ${prLine(a)}
    ${detail && !full ? `<div class="msg trunc">${hl(around(detail))}</div>` : ''}
  </button>${full ? fullView(a, s.color) : ''}`
}

/** Under an expanded row: its terminal screen, or Orca's saved last message when that cannot be read. */
function fullView(a: AgentRow, color: string): string {
  const p = peeks.get(a.key)
  const body = p?.text
    ? `<pre class="screen">${hl(p.text)}</pre>`
    : p?.loading
      ? `<div class="muted">${a.terminalId?.startsWith('orca_session_id:') ? 'Reading the chat…' : 'Reading its terminal…'}</div>`
      : a.message
        ? `<div class="muted note">${
            a.terminalId?.startsWith('term_')
              ? 'Its terminal could not be read. The start of its last answer, as Orca keeps it:'
              : 'A chat with no terminal to read: Orca keeps only the start of its last answer. Click the row to read it all.'
          }</div><div class="said">${hl(a.message)}${a.message.length >= 199 ? '…' : ''}</div>`
        : `<div class="muted">Its terminal could not be read.</div>`
  return `<div class="full" style="--c:${color}">${body}</div>`
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

/** A bot's item waiting on you: who asks, what about, the question's first line. */
function askItem(a: BotAsk): string {
  askRows.set(a.key, a)
  const full = expanded.has(a.key)
  const color = 'var(--c-waiting)'
  const n = a.decisions.length
  return `<button class="item s-waiting${full ? ' expanded' : ''}" style="--c:${color}" data-ask="${esc(a.key)}"
      title="${esc(`Open ${a.bot} in Orca to answer #${a.number}`)}">
    <div class="top">${icon('waiting')}<span class="tag">DECIDE</span><span class="title trunc">${esc(`#${a.number} ${a.title}`)}</span><span class="ago">${ago(a.since)}</span><span class="expand" data-expand="${esc(a.key)}" title="${full ? 'Hide' : 'Read the whole question here'}">${full ? '▴' : '▾'}</span></div>
    <div class="sub trunc">${esc(a.bot)}${n ? ` · ${plural(n, 'question')}` : ''}</div>
    ${a.gist && !full ? `<div class="msg trunc">${esc(a.gist)}</div>` : ''}
  </button>${full ? askView(a, color) : ''}`
}

/** Under an expanded item: the whole question, its choices when the text does not already list them, and where to answer. */
function askView(a: BotAsk, color: string): string {
  const listed = !!a.text && a.decisions.every((d) => a.text!.includes(d.question))
  const choices =
    a.decisions.length && !listed
      ? `<ol class="decisions">${a.decisions
          .map(
            (d) => `<li>${esc(d.question)}${d.multi ? ' <span class="muted">(pick any)</span>' : ''}${
              d.replies.length
                ? `<ul>${d.replies
                    .map((r) => `<li${r.recommended ? ' class="rec"' : ''}>${esc(r.label)}${r.recommended ? ' ★' : ''}${r.detail ? ` <span class="muted">· ${esc(r.detail)}</span>` : ''}</li>`)
                    .join('')}</ul>`
                : ''
            }</li>`
          )
          .join('')}</ol>`
      : ''
  const body = a.text ? `<div class="said">${esc(a.text)}</div>` : a.decisions.length ? '' : `<div class="muted">${esc(a.bot)} marked it as needing you without a question.</div>`
  return `<div class="full" style="--c:${color}">${body}${choices}
    <div class="how">Orca takes the answer only in its own window or phone app. Click the item above to open ${esc(a.bot)}, then answer #${a.number} in Orca's right sidebar, Home → Needs you.</div></div>`
}

/** Bot items waiting on you, above everything else: they wait until you answer them in Orca. */
function asksSection(s: Snapshot): string {
  const asks = s.asks ?? []
  const failed = s.asksError ? `<div class="muted note">Some bot items could not be read: ${esc(s.asksError)}</div>` : ''
  if (!asks.length) return failed
  return `<h2><span>Bots need your decision</span><span>${asks.length}</span></h2>${asks.map(askItem).join('')}${failed}`
}

function list(title: string, items: AgentRow[], empty: string, isSeen = false): string {
  return `<h2><span>${title}</span><span>${items.length}</span></h2>
    ${items.length ? items.map((a) => item(a, isSeen)).join('') : `<div class="empty">${empty}</div>`}`
}

function seenList(view: View): string {
  if (!view.looked.length) return ''
  return `<details><summary><h2><span>Opened, already seen</span><span>${view.looked.length}</span></h2></summary>
    ${view.looked.map((a) => item(a, true)).join('')}</details>`
}

const PR_STATE: Record<string, [string, string]> = {
  draft: ['draft', 'var(--muted)'],
  open: ['open', 'var(--c-working)'],
  merged: ['merged', 'var(--c-done)'],
  closed: ['closed', 'var(--muted)']
}
const CHECKS: Record<string, string> = {
  success: 'var(--c-done)',
  failure: 'var(--c-blocked)',
  pending: 'var(--c-waiting)',
  neutral: 'var(--muted)'
}

function prChips(pr: NonNullable<WorktreeRow['pr']>): string[] {
  const [text, color] = PR_STATE[pr.state.toLowerCase()] ?? [pr.state, 'var(--muted)']
  const chips = [`<span class="chip c" style="--c:${color}">PR #${pr.number} ${esc(text)}</span>`]
  if (pr.checks && pr.total)
    chips.push(`<span class="chip c" style="--c:${CHECKS[pr.checks]}">checks ${pr.passed}/${pr.total}</span>`)
  return chips
}

function agentChips(w: WorktreeRow): string[] {
  const chips: string[] = []
  if (w.agentsWaiting)
    chips.push(`<span class="chip c" style="--c:var(--c-waiting)"><span class="dot"></span>${w.agentsWaiting} waiting</span>`)
  if (w.agentsWorking)
    chips.push(`<span class="chip c" style="--c:var(--c-working)">${icon('working')}${w.agentsWorking} working</span>`)
  return chips
}

function worktree(w: WorktreeRow): string {
  // The project is the group's header, so only a branch that differs from the name is worth repeating.
  const sub = w.branch && w.branch !== w.name ? w.branch : ''
  const chips = [...(w.pr ? prChips(w.pr) : []), ...agentChips(w)]
  return `<button class="wt${isHere(w.workspaceId)}" data-ws="${esc(w.workspaceId)}"${hostStyle(w.hostId)}${
    w.workspaceId === here ? ` title="${esc(w.name + HERE_TITLE)}"` : ''
  }>
    <div class="top"><span class="name trunc">${esc(w.name)}</span><span class="ago">${ago(w.lastActivityAt)}</span></div>
    ${sub ? `<div class="muted trunc">${esc(sub)}</div>` : ''}
    ${chips.length ? `<div class="chips">${chips.join('')}</div>` : ''}
  </button>`
}

// ---------- views ----------

function overview(view: View): string {
  const k = view.kpis
  const legend = (['blocked', 'waiting', 'idle', 'done', 'working'] as RowState[])
    .map((s) => `<span>${icon(s)}${STATE[s].legend}</span>`)
    .join('')
  // A machine that left (unpaired, or the only one now) shows every machine again.
  if (pickedHost !== undefined && !(manyHosts() && snap!.hosts!.some((h) => h.id === pickedHost))) pickedHost = undefined
  const chart = pickedHost === undefined ? view : buildView(onHost(snap!, pickedHost), seen, opened)
  const n = chart.kpis.sessions
  const on = pickedHost === undefined ? '' : ` on ${hostName(pickedHost)}`
  return `
    ${asksSection(snap!)}
    <div class="kpis">
      ${kpi('fresh', 'Waiting on you', k.fresh, 'var(--c-waiting)')}
      ${kpi('working', 'Working', k.working, 'var(--c-working)')}
      ${kpi('idle', 'Idle', k.idle, 'var(--c-idle)')}
      ${kpi('sessions', 'Sessions', k.sessions, 'var(--c-done)')}
      ${kpi('projects', 'Projects', k.projects, 'var(--c-done)')}
      ${kpi('worktrees', 'Worktrees', k.worktrees, 'var(--muted)')}
    </div>
    ${kpiDrawer(view, snap!)}
    <div class="chart" id="chart">
      <svg class="wires" id="wires"></svg>
      <div class="me" id="me"><span class="badge">YOU</span>
        <div><b>You · in command</b><small>${n} open session${n === 1 ? '' : 's'}${esc(on)}</small></div></div>
      ${hostLegend()}
      ${
        chart.offices.length
          ? `<div class="offices">${chart.offices.map(office).join('')}</div>`
          : `<div class="empty">No open sessions${esc(on)}.</div>`
      }
      <div class="legend">${legend}</div>
    </div>
    ${list('What to do now', view.todo.slice(0, 6), 'Nothing new. All seen or working.')}
    ${
      view.todo.length > 6 || view.todoHidden
        ? `<button class="hint" data-tab="sessions">See all ${view.fresh.length} waiting on you${
            view.todoHidden ? `, ${view.todoHidden} finished over a day ago` : ''
          } →</button>`
        : ''
    }
    <p class="hint">Click a session → its terminal opens in the main pane. ▾ shows what its terminal shows, here.
      Finished ones you open dim in place, then move to “already seen” when you change tabs.</p>`
}

/** The body while the search box has words: every open session that matches, on every machine. */
function searchResults(view: View): string {
  const found = searchSessions(view, query, (a) => {
    const pr = prByWorkspace.get(a.workspaceId)
    return [hostName(a.hostId), pr ? `#${pr.number} ${pr.title}` : null]
  })
  const n = found.rows.length + found.seen.length
  return `<h2><span>Sessions matching “${esc(query.trim())}”</span><span>${n}</span></h2>
    ${
      n
        ? found.rows.map((a) => item(a)).join('') + found.seen.map((a) => item(a, true)).join('')
        : `<div class="empty">No open session matches. Search looks at title, project, worktree, last message, current tool, agent, machine, state and PR.</div>`
    }
    <p class="hint">Esc clears the search. Click a session → jump to it, on any machine.</p>`
}

function sessions(view: View): string {
  return `
    ${asksSection(snap!)}
    ${list('Waiting on you', view.fresh, 'Nothing new. All seen or working.')}
    ${list('Working now', view.working, 'No active agents.')}
    ${seenList(view)}`
}

function worktreeGroup(g: ProjectWorktrees): string {
  const color = g.waiting ? 'var(--c-waiting)' : g.working ? 'var(--c-working)' : 'var(--muted)'
  const parts = [
    `${g.worktrees.length} worktree${g.worktrees.length === 1 ? '' : 's'}`,
    g.waiting ? `${g.waiting} waiting` : '',
    g.working ? `${g.working} working` : ''
  ].filter(Boolean)
  return `<section class="wt-group${g.waiting ? ' hot' : ''}"${groupStyle(g.hosts)}>
    <div class="office-head wt-head">
      <span class="office-icon" style="--c:${color}">${initial(g.project)}</span>
      <div class="trunc"><b class="trunc">${esc(g.project)}</b><small>${parts.join(' · ')}</small></div>
    </div>
    ${hostCounts(g.hosts, 'worktrees')}
    ${g.worktrees.map(worktree).join('')}
  </section>`
}

function worktrees(s: Snapshot): string {
  const groups = groupWorktrees(s.worktrees)
  return `<h2><span>Worktrees by project</span><span>${s.worktrees.length}</span></h2>${groups.map(worktreeGroup).join('')}`
}

function prItem(w: PrRow, color: string, dim = false): string {
  const chips = [...prChips(w.pr), ...agentChips(w)]
  return `<button class="item${dim ? ' seen' : ''}" style="--c:${color}" data-ws="${esc(w.workspaceId)}" title="${esc(w.pr.title)}">
    <div class="top"><span class="title trunc">${esc(w.pr.title)}</span><span class="ago">${ago(w.lastActivityAt)}</span></div>
    <div class="sub trunc">${esc(where({ project: w.project, workspace: w.name }))}</div>
    <div class="chips">${chips.join('')}</div>
  </button>`
}

function prList(title: string, items: PrRow[], color: string): string {
  if (!items.length) return ''
  return `<h2><span>${title}</span><span>${items.length}</span></h2>${items.map((w) => prItem(w, color)).join('')}`
}

function prs(view: View): string {
  const p = view.prs
  const finished = p.finished.length
    ? `<details><summary><h2><span>Merged or closed</span><span>${p.finished.length}</span></h2></summary>
      ${p.finished.map((w) => prItem(w, 'var(--line)', true)).join('')}</details>`
    : ''
  if (!p.active && !finished) return `<div class="empty">No pull requests in your worktrees.</div>`
  return `
    ${prList('Checks failing', p.failing, 'var(--c-blocked)')}
    ${prList('Checks running', p.pending, 'var(--c-waiting)')}
    ${prList('Ready for review', p.ready, 'var(--c-done)')}
    ${prList('Drafts', p.drafts, 'var(--muted)')}
    ${p.active ? '' : `<div class="empty">No open pull requests.</div>`}
    ${finished}
    <p class="hint">Click a PR → open its worktree.</p>`
}

function header(): string {
  const live = liveText()
  return `<header>
    <div class="brand"><span class="logo">P</span>PIT WALL</div>
    <div class="live${live.ok ? '' : ' off'}" id="live"><span class="dot"></span>${esc(live.text)}</div>
  </header>`
}

function tabs(view: View): string {
  const asks = snap?.asks?.length ?? 0
  const t = (id: Tab, label: string, n?: number) =>
    `<button role="tab" data-tab="${id}" aria-selected="${tab === id}">${label}${n !== undefined ? `<span class="n">${n}</span>` : ''}</button>`
  return `<nav role="tablist">${t('overview', 'Overview')}${t('sessions', 'Sessions', view.kpis.fresh + asks)}${t('worktrees', 'Worktrees', view.kpis.worktrees)}${t('prs', 'PRs', view.prs.active)}</nav>`
}

/**
 * A redraw replaces the panel's HTML. One that lands between pressing and releasing the mouse removes
 * the element you pressed, so the click never fires and you have to click again. Redraws asked for
 * while the pointer is down wait until just after the click.
 */
let pressing = false
let redrawHeld = false

document.body.addEventListener('pointerdown', () => {
  pressing = true
})
for (const type of ['pointerup', 'pointercancel'] as const) {
  window.addEventListener(type, () => {
    if (!pressing) return
    pressing = false
    // The click fires after pointerup: redraw on the next task, once it has been handled.
    if (redrawHeld) setTimeout(render, 0)
    redrawHeld = false
  })
}

/** Text selected in an expanded message: a redraw would drop the selection before you copy it. */
function selecting(): boolean {
  const sel = window.getSelection()
  return !!sel && !sel.isCollapsed && !!sel.anchorNode?.parentElement?.closest('.full')
}

function render(): void {
  if (pressing || selecting()) {
    redrawHeld = true
    return
  }
  draw()
}

document.addEventListener('selectionchange', () => {
  if (redrawHeld && !pressing && !selecting()) {
    redrawHeld = false
    draw()
  }
})

function draw(): void {
  rows = new Map()
  askRows = new Map()
  prByWorkspace = new Map(snap ? snap.worktrees.flatMap((w) => (w.pr ? [[w.workspaceId, w.pr] as const] : [])) : [])
  if (!snap) {
    top.innerHTML = header()
    app.innerHTML = error
      ? `<div class="alert" style="--c:var(--c-blocked)">Could not read Orca: ${esc(error)}</div>`
      : `<p class="muted">Loading…</p>`
    return
  }
  searchbar.hidden = false
  const view = buildView(snap, seen, opened)
  here = focusedWorkspace(snap, focus)
  hereSessions = [...snap.waiting, ...snap.working].filter((a) => a.workspaceId === here).length
  const alerts = [
    error ? `<div class="alert" style="--c:var(--c-blocked)">${esc(error)}</div>` : '',
    notice ? `<div class="alert" style="--c:var(--c-waiting)">${esc(notice)}</div>` : '',
    snap.enrichmentError
      ? `<div class="alert" style="--c:var(--c-waiting)">Some details are missing: ${esc(snap.enrichmentError)}</div>`
      : ''
  ].join('')
  const body = searchTerms(query).length
    ? searchResults(view)
    : tab === 'overview'
      ? overview(view)
      : tab === 'sessions'
        ? sessions(view)
        : tab === 'worktrees'
          ? worktrees(snap)
          : prs(view)
  // Keep the reader where they were across the 5 s redraws.
  const y = window.scrollY
  const openDetails = !!app.querySelector('details[open]')
  // Every animation shares one clock, so a redraw continues them instead of restarting them.
  document.documentElement.style.setProperty('--phase', `-${Date.now() % ANIM_MS}ms`)
  top.innerHTML = header() + tabs(view)
  app.innerHTML = alerts + body
  if (openDetails) app.querySelector('details')?.setAttribute('open', '')
  window.scrollTo(0, y)
  layoutChart()
}

/** Masonry for the project boxes, then the wires to them. */
function layoutChart(): void {
  packOffices()
  drawWires()
}

const OFFICE_ROW_PX = 2
const OFFICE_GAP_PX = 12

/** Each project box spans as many grid rows as it is tall, so short ones don't stretch to a tall neighbour. */
function packOffices(): void {
  for (const el of document.querySelectorAll<HTMLElement>('[data-office]')) {
    const rows = Math.ceil((el.getBoundingClientRect().height + OFFICE_GAP_PX) / OFFICE_ROW_PX)
    el.style.gridRowEnd = `span ${rows}`
  }
}

/** Curved wires from you to each project, as on an org chart. */
function drawWires(): void {
  const chart = document.getElementById('chart')
  const svg = document.getElementById('wires')
  const me = document.getElementById('me')
  if (!chart || !svg || !me) return
  const box = chart.getBoundingClientRect()
  const m = me.getBoundingClientRect()
  const x0 = m.left + m.width / 2 - box.left
  const y0 = m.bottom - box.top
  const paths = Array.from(chart.querySelectorAll<HTMLElement>('[data-office]')).map((el) => {
    const r = el.getBoundingClientRect()
    const x1 = r.left + r.width / 2 - box.left
    const y1 = r.top - box.top
    const mid = (y0 + y1) / 2
    const hc = el.style.getPropertyValue('--hc')
    return `<path d="M${x0},${y0} C${x0},${mid} ${x1},${mid} ${x1},${y1}"${hc ? ` style="--hc:${hc}"` : ''} />`
  })
  svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`)
  svg.innerHTML = paths.join('')
}

// ---------- events ----------

document.body.addEventListener('click', (event) => {
  // The ▾ sits inside the session's button: it shows the message here, not the terminal.
  const ex = (event.target as HTMLElement).closest<HTMLElement>('[data-expand]')
  if (ex?.dataset.expand) {
    const key = ex.dataset.expand
    if (!expanded.delete(key)) {
      expanded.add(key)
      const row = rows.get(key)
      if (row) peek(row)
    }
    render()
    return
  }
  // The PR link sits inside the session's button: it opens the PR, not the terminal.
  const pr = (event.target as HTMLElement).closest<HTMLElement>('[data-pr]')
  if (pr?.dataset.pr) {
    openPr(pr.dataset.pr)
    return
  }
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-row],[data-ask],[data-ws],[data-tab],[data-kpi],[data-project],[data-host]')
  if (!target) return
  if (target.dataset.host !== undefined) {
    // A machine shows only its sessions in the org chart; All, or that machine again, shows every one.
    const id = target.dataset.host === ALL_HOSTS ? undefined : target.dataset.host || null
    pickedHost = id === pickedHost ? undefined : id
    render()
  } else if (target.dataset.ask) {
    const ask = askRows.get(target.dataset.ask)
    if (ask) openAsk(ask)
  } else if (target.dataset.kpi) {
    const key = target.dataset.kpi as KpiKey
    openKpi = openKpi === key ? null : key
    render()
  } else if (target.dataset.project !== undefined) {
    const box = Array.from(document.querySelectorAll<HTMLElement>('[data-office]')).find(
      (el) => el.dataset.office === target.dataset.project
    )
    if (box) {
      box.scrollIntoView({ behavior: 'smooth', block: 'center' })
      box.classList.add('flash')
      setTimeout(() => box.classList.remove('flash'), 1200)
    }
  } else if (target.dataset.tab) {
    // A tab shows that tab, so it ends a search that would hide it.
    setQuery('')
    opened = {}
    notice = null
    tab = target.dataset.tab as Tab
    window.scrollTo(0, 0)
    render()
  } else if (target.dataset.row) {
    const row = rows.get(target.dataset.row)
    if (row) openRow(row)
  } else if (target.dataset.ws) {
    open(target.dataset.ws)
  }
})

function setQuery(next: string): void {
  if (q.value !== next) q.value = next
  if (next === query) return
  const was = searchTerms(query).length > 0
  query = next
  // Results start at the top; leaving them puts the tab back where it starts too.
  if (was !== searchTerms(query).length > 0) window.scrollTo(0, 0)
  render()
}

// An input method composes Chinese in steps: search the word once it is chosen, not each keystroke of it.
q.addEventListener('input', (e) => {
  if ((e as InputEvent).isComposing) return
  setQuery(q.value)
})
q.addEventListener('compositionend', () => setQuery(q.value))
q.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.isComposing) return
  e.preventDefault()
  if (q.value) setQuery('')
  else q.blur()
})
// "/" or ⌘F / Ctrl+F jumps to the search box.
document.addEventListener('keydown', (e) => {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement
  if ((e.key === '/' && !typing && !e.metaKey && !e.ctrlKey) || (e.key === 'f' && (e.metaKey || e.ctrlKey))) {
    e.preventDefault()
    q.focus()
    q.select()
  }
})

new ResizeObserver(() => layoutChart()).observe(document.body)

/** "live · 13:58:02" while data is fresh; otherwise how old it is. */
function liveText(): { text: string; ok: boolean } {
  const stale = !lastOk || Date.now() - lastOk > 3 * REFRESH_MS
  if (error || stale) {
    return { text: lastOk ? `no data · last update ${short(lastOk, Date.now())} ago` : 'offline', ok: false }
  }
  return { text: `live · ${new Date().toLocaleTimeString('en-GB', { hour12: false })}`, ok: true }
}

setInterval(() => {
  const live = document.getElementById('live')
  if (!live) return
  const { text, ok } = liveText()
  live.classList.toggle('off', !ok)
  live.lastChild!.textContent = text
}, 1000)

setInterval(() => {
  if (document.visibilityState === 'visible') void refresh()
}, REFRESH_MS)

let debounce: ReturnType<typeof setTimeout> | undefined
orca.on('agent.status.changed', () => {
  clearTimeout(debounce)
  debounce = setTimeout(() => void refresh(), EVENT_DEBOUNCE_MS)
})
orca.on('workspace.changed', ({ context }) => setFocus(context))

/** Redraws only when the focused workspace or its terminals really changed. */
function setFocus(context: Focus): void {
  if (JSON.stringify(context) === JSON.stringify(focus)) return
  focus = context
  render()
}

// Switching worktree from Orca's menus does not always send `workspace.changed`, so ask too.
setInterval(() => {
  if (document.visibilityState !== 'visible') return
  orca.host.call('workspace.readContext', {}).then(setFocus, (e: unknown) => {
    console.error('[pit-wall] could not read the focused workspace', e)
  })
}, FOCUS_POLL_MS)
orca.on('theme', () => layoutChart())
orca.storage.onDidChange(({ key }) => {
  if (key === SEEN_KEY) void loadSeen().then(render)
})

render()
void loadSeen().then(refresh)
