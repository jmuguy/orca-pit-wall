// What the visual panel draws, worked out from a snapshot and the sessions already seen.
// Pure, so src/view.test.ts can check it without a browser.
import type { AgentRow, Snapshot, WorktreeRow } from './protocol'

export type Seen = Record<string, true>

/** Changes when the agent changes state, so a seen session that moves again is new again. */
export const seenKey = (a: AgentRow): string => `${a.terminalId}|${a.state}|${a.since}`

/** Only finished or idle sessions can be put aside; a question or a permission still waits. */
export const canBeSeen = (a: AgentRow): boolean => a.state === 'done' || a.state === 'idle'

/** Seen here (clicked in the panel) or marked read by Orca; questions and permissions never are. */
export const isSeenRow = (a: AgentRow, seen: Seen): boolean =>
  canBeSeen(a) && (a.read === true || seen[seenKey(a)] === true)

/**
 * Seen, unless opened from the panel since you last changed tabs: those stay where you clicked them,
 * so a click does not make the row vanish under the pointer.
 */
export const isSeenNow = (a: AgentRow, seen: Seen, opened: Seen = {}): boolean =>
  isSeenRow(a, seen) && opened[seenKey(a)] !== true

/** Order inside a project box: working, then waiting on you, then already seen; newest first in each. */
function boxTier(a: AgentRow, isSeen: (a: AgentRow) => boolean): number {
  if (a.state === 'working') return 0
  return isSeen(a) ? 2 : 1
}

/** How many rows of a group live on each machine, in the order first met. */
export type HostCount = { id: string | null; count: number }

function countHost(hosts: HostCount[], id: string | null | undefined): void {
  const key = id ?? null
  const found = hosts.find((h) => h.id === key)
  if (found) found.count++
  else hosts.push({ id: key, count: 1 })
}

export type Office = {
  project: string
  hosts: HostCount[]
  sessions: AgentRow[]
  fresh: number
  working: number
  seen: number
}

/** What needs you most comes first: a permission blocks the agent, a question too, idle and done can wait. */
const URGENCY: Record<string, number> = { blocked: 0, waiting: 1, idle: 2, done: 3 }

/** Permission, then question, then idle, then done; newest first within each. */
export const byUrgency = (a: AgentRow, b: AgentRow): number =>
  (URGENCY[a.state] ?? 9) - (URGENCY[b.state] ?? 9) || b.since - a.since

/** A finished session older than this leaves "What to do now"; it still waits on you in Sessions. */
export const TODO_DONE_MS = 24 * 3_600_000

export type View = {
  /** Waiting on you and not seen yet, by urgency (byUrgency). */
  fresh: AgentRow[]
  /** "What to do now": `fresh` without finished sessions older than TODO_DONE_MS. */
  todo: AgentRow[]
  /** How many of `fresh` that leaves out. */
  todoHidden: number
  looked: AgentRow[]
  working: AgentRow[]
  offices: Office[]
  prs: PrSections
  kpis: { fresh: number; working: number; idle: number; sessions: number; projects: number; worktrees: number }
}

export function buildView(snap: Snapshot, seen: Seen, opened: Seen = {}): View {
  const isSeen = (a: AgentRow) => isSeenNow(a, seen, opened)
  const fresh = snap.waiting.filter((a) => !isSeen(a)).sort(byUrgency)
  const todo = fresh.filter((a) => a.state !== 'done' || snap.generatedAt - a.since < TODO_DONE_MS)
  const looked = snap.waiting.filter(isSeen)

  const byProject = new Map<string, Office>()
  for (const a of [...snap.waiting, ...snap.working]) {
    let office = byProject.get(a.project)
    if (!office) {
      office = { project: a.project, hosts: [], sessions: [], fresh: 0, working: 0, seen: 0 }
      byProject.set(a.project, office)
    }
    office.sessions.push(a)
    countHost(office.hosts, a.hostId)
    if (a.state === 'working') office.working++
    else if (isSeen(a)) office.seen++
    else office.fresh++
  }
  const offices = [...byProject.values()]
  for (const o of offices) {
    o.sessions.sort((a, b) => boxTier(a, isSeen) - boxTier(b, isSeen) || b.since - a.since)
  }
  // Projects that need you first, then busy ones, then the rest; ties by name.
  offices.sort(
    (a, b) =>
      Number(b.fresh > 0) - Number(a.fresh > 0) ||
      Number(b.working > 0) - Number(a.working > 0) ||
      b.sessions.length - a.sessions.length ||
      a.project.localeCompare(b.project)
  )

  return {
    fresh,
    todo,
    todoHidden: fresh.length - todo.length,
    looked,
    working: snap.working,
    offices,
    prs: groupPrs(snap.worktrees),
    kpis: {
      fresh: fresh.length,
      working: snap.working.length,
      idle: snap.waiting.filter((a) => a.state === 'idle').length,
      sessions: snap.waiting.length + snap.working.length,
      projects: offices.length,
      worktrees: snap.worktrees.length
    }
  }
}

/** The snapshot's sessions and worktrees on one machine (null: this one): the org chart's machine filter. */
export function onHost(snap: Snapshot, hostId: string | null): Snapshot {
  const there = (r: { hostId?: string | null }): boolean => (r.hostId ?? null) === hostId
  return {
    ...snap,
    waiting: snap.waiting.filter(there),
    working: snap.working.filter(there),
    worktrees: snap.worktrees.filter(there)
  }
}

/** A counter at the top of the Overview; clicking one opens its list in place. */
export type KpiKey = keyof View['kpis']

export const KPI_KEYS: readonly KpiKey[] = ['fresh', 'working', 'idle', 'sessions', 'projects', 'worktrees']

/** What a counter's list shows: the sessions it counts, or the project boxes, or the worktrees. */
export type KpiList =
  | { kind: 'sessions'; rows: AgentRow[]; seen: AgentRow[] }
  | { kind: 'projects'; offices: Office[] }
  | { kind: 'worktrees'; worktrees: WorktreeRow[] }

/** The rows behind each counter, in the order the rest of the panel uses; their count is the counter's. */
export function kpiList(view: View, snap: Snapshot, key: KpiKey): KpiList {
  switch (key) {
    case 'fresh':
      return { kind: 'sessions', rows: view.fresh, seen: [] }
    case 'working':
      return { kind: 'sessions', rows: view.working, seen: [] }
    case 'idle':
      return { kind: 'sessions', rows: snap.waiting.filter((a) => a.state === 'idle'), seen: [] }
    case 'sessions':
      // Every open session: what needs you, then what works, then what you already saw.
      return { kind: 'sessions', rows: [...view.fresh, ...view.working], seen: view.looked }
    case 'projects':
      return { kind: 'projects', offices: view.offices }
    case 'worktrees':
      return { kind: 'worktrees', worktrees: snap.worktrees }
  }
}

/** The words of a search, lower-cased; empty when there is nothing to search. */
export const searchTerms = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean)

/**
 * Open sessions whose text holds every word of the query, in the panel's order: what needs you,
 * what works, what you already saw. `more` adds text the row does not carry (its machine, its PR).
 */
export function searchSessions(
  view: View,
  query: string,
  more: (a: AgentRow) => (string | null | undefined)[] = () => []
): { rows: AgentRow[]; seen: AgentRow[] } {
  const terms = searchTerms(query)
  if (!terms.length) return { rows: [], seen: [] }
  const hit = (a: AgentRow): boolean => {
    const text = [a.title, a.project, a.workspace, a.message ?? a.lastMessage, a.activity, a.state, a.agent, ...more(a)]
      .filter(Boolean)
      .join('\n')
      .toLowerCase()
    return terms.every((t) => text.includes(t))
  }
  return { rows: [...view.fresh, ...view.working].filter(hit), seen: view.looked.filter(hit) }
}

/** Drops keys of sessions that moved or closed, so the record does not grow forever. */
export function pruneSeen(snap: Snapshot, seen: Seen): Seen | null {
  const live = new Set(snap.waiting.map(seenKey))
  const keys = Object.keys(seen)
  const kept = keys.filter((k) => live.has(k))
  if (kept.length === keys.length) return null
  const next: Seen = {}
  for (const k of kept) next[k] = true
  return next
}

export type ProjectWorktrees = {
  project: string
  hosts: HostCount[]
  worktrees: WorktreeRow[]
  waiting: number
  working: number
}

/** Worktrees grouped by project: the most recently active project first, keeping the snapshot's order inside each. */
export function groupWorktrees(worktrees: WorktreeRow[]): ProjectWorktrees[] {
  const groups = new Map<string, ProjectWorktrees & { last: number }>()
  for (const w of worktrees) {
    let g = groups.get(w.project)
    if (!g) {
      g = { project: w.project, hosts: [], worktrees: [], waiting: 0, working: 0, last: 0 }
      groups.set(w.project, g)
    }
    g.worktrees.push(w)
    countHost(g.hosts, w.hostId)
    g.waiting += w.agentsWaiting
    g.working += w.agentsWorking
    g.last = Math.max(g.last, w.lastActivityAt ?? 0)
  }
  return [...groups.values()]
    .sort((a, b) => b.last - a.last || a.project.localeCompare(b.project))
    .map(({ last: _last, ...g }) => g)
}

export type PrRow = WorktreeRow & { pr: NonNullable<WorktreeRow['pr']> }

export type PrSections = {
  /** Checks failed: someone has to look. */
  failing: PrRow[]
  /** Checks still running. */
  pending: PrRow[]
  /** Open with checks green (or none): waiting for review or merge. */
  ready: PrRow[]
  drafts: PrRow[]
  /** Merged or closed: kept out of the count, collapsed in the panel. */
  finished: PrRow[]
  /** PRs still alive: every section but `finished`. */
  active: number
}

/**
 * The worktrees that have a PR, sorted by what they need from you. A PR linked from several
 * worktrees of one project shows once, on the most recently active (the snapshot's order).
 */
export function groupPrs(worktrees: WorktreeRow[]): PrSections {
  const out: PrSections = { failing: [], pending: [], ready: [], drafts: [], finished: [], active: 0 }
  const shown = new Set<string>()
  for (const w of worktrees) {
    if (!w.pr) continue
    const id = `${w.project}#${w.pr.number}`
    if (shown.has(id)) continue
    shown.add(id)
    const row = w as PrRow
    const state = w.pr.state.toLowerCase()
    if (state === 'merged' || state === 'closed') out.finished.push(row)
    else if (w.pr.checks === 'failure') out.failing.push(row)
    else if (w.pr.checks === 'pending') out.pending.push(row)
    else if (state === 'draft') out.drafts.push(row)
    else out.ready.push(row)
  }
  out.active = out.failing.length + out.pending.length + out.ready.length + out.drafts.length
  return out
}
