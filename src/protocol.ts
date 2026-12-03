// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'
/**
 * What the panel shows. `idle`: Orca's API still says "working" but `orca worktree ps` sees no
 * working agent there (the session was cut off without telling Orca): it is waiting on you.
 */
export type RowState = AgentState | 'idle'

/** One agent session, ready to draw. */
export type AgentRow = {
  key: string
  state: RowState
  /** Since when it has been in `state` (ms epoch). */
  since: number
  project: string
  workspace: string
  workspaceId: string
  title: string
  /** Last thing the agent said, flattened to one line and cut. */
  lastMessage: string | null
  /** The agent's whole last answer, line breaks kept (capped): what the panel shows when a row is expanded. */
  message?: string | null
  /** For working agents: the tool it is running now, e.g. "Bash · npm test". */
  activity: string | null
  /** Terminal to focus on click (`term_…`), or a chat session's `orca_session_id:…`; null when Orca no longer has one. */
  terminalId: string | null
  /** Orca itself marks it read (opened in Orca): a finished one counts as seen. */
  read?: boolean
  /** The machine it runs on: a paired server's environment id, or null for this machine. */
  hostId?: string | null
  /** Which agent runs it (claude, codex, …), for search; null when Orca does not say. */
  agent?: string | null
  /** For a chat session: where Orca keeps its tab, so a click can bring that very chat to the front. */
  chat?: ChatTarget | null
}

/**
 * Where a chat (structured) session lives. `worktreeId` and `paneKey` are the ids of `orca worktree ps`
 * (not the plugin API's workspace id); `bot` is set for a bot's chat, which opens in the bot's own tab bar.
 */
export type ChatTarget = { worktreeId: string; paneKey: string | null; bot: string | null }

export type PrInfo = {
  number: number
  state: string
  title: string
  /** The PR on GitHub; only http(s) links are kept. */
  url: string | null
  checks: 'success' | 'failure' | 'pending' | 'neutral' | null
  passed: number
  total: number
}

export type WorktreeRow = {
  key: string
  workspaceId: string
  project: string
  name: string
  branch: string | null
  kind: 'worktree' | 'folder'
  pr: PrInfo | null
  lastActivityAt: number | null
  agentsWaiting: number
  agentsWorking: number
  /** The machine it lives on: a paired server's environment id, or null for this machine. */
  hostId?: string | null
}

/** A machine Pit Wall reads: this one (`id: null`) and each paired Orca server, in a fixed order. */
export type HostInfo = { id: string | null; name: string }

export type Snapshot = {
  generatedAt: number
  waiting: AgentRow[]
  working: AgentRow[]
  worktrees: WorktreeRow[]
  /** Set when `orca worktree ps` could not run: PRs and last messages are missing. */
  enrichmentError: string | null
  /** Every machine read, this one first; the panel gives each its colour from this order. */
  hosts?: HostInfo[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel draws, read fresh from Orca. */
    snapshot: { output: Snapshot }
    /** Shows a terminal (when given and still open) or else the workspace. */
    open: {
      input: { workspaceId: string; terminalId?: string | null; chat?: ChatTarget | null }
      /** `fallback`: a chat session whose tab Orca would not bring forward; only its workspace opened. */
      output: { ok: boolean; fallback?: boolean }
    }
    /** What a session's terminal shows now (a chat: what it waits on, then its last answer), as text; null when it cannot be read. */
    peek: {
      input: { workspaceId: string; terminalId?: string | null }
      output: { text: string | null }
    }
  }
}
