// Pit Wall's worker. Read-only: it reads workspaces and agents through the plugin API and,
// for what the API does not expose (PRs, checks, session titles, last messages), runs
// `orca worktree ps --json`. Paired Orca servers (`orca environment list`), which the API does
// not list, are read with `orca worktree ps --environment <id> --json`. The only action it takes
// is showing a workspace, terminal or chat when the person clicks a row; one on a paired server is
// shown in this window by Orca's own desktop reveal (see revealHere), else in that server's window.
// A chat (structured) session is brought forward by its pane (see openChat): a bot's chat through
// `orca bot chats open --focus`, any other by the same desktop reveal.
// Bot items waiting on you are read with `orca bot item list --status needs_you`, one bot at a time
// (`orca bot list`), every ASK_CACHE_MS. Answering them is not possible from here: Orca takes an
// item's answer only from its own window or phone app, and turns away every CLI caller.
import type { OrcaWorkerApi } from 'orca/worker'
import { execFile } from 'node:child_process'
import { botAsks, buildSnapshot, chatText, mergeSnapshots, screenText, sortAsks, workspacesFromCli, type ApiWorkspace, type CliItem, type CliWorktree, type HostRef } from './model'
import type { BotAsk, ChatTarget, Snapshot } from './protocol'

declare const process: { env: Record<string, string | undefined> }

/** `PIT_WALL_ORCA_BIN` overrides where `orca` is looked up (the tests point it nowhere). */
function cliCandidates(): string[] {
  const override = process.env.PIT_WALL_ORCA_BIN
  return override ? [override] : ['orca', '/Applications/Orca.app/Contents/Resources/bin/orca']
}
const CLI_TIMEOUT_MS = 8000
/** The panel refreshes every few seconds; the CLI answer is reused within this window. */
const CLI_CACHE_MS = 4000
const AGENT_CALLS_IN_PARALLEL = 6
/** Paired servers rarely change; the list is read again after this. */
const ENV_CACHE_MS = 60_000
/** Remote workspace ids carry their server: `env:<environment id>|<worktree selector>`. */
const REMOTE_PREFIX = 'env:'
/** What the legend calls this machine. */
const LOCAL_NAME = 'This Mac'
/** `PIT_WALL_ORCA_APP` overrides where Orca.app is (its node and its CLI modules). */
const orcaApp = (): string => process.env.PIT_WALL_ORCA_APP ?? '/Applications/Orca.app'
const REVEAL_TIMEOUT_MS = 15_000
/** How a chat (structured) session is named where a terminal handle would be. */
const CHAT_PREFIX = 'orca_session_id:'
/** A chat session's Orca session id, from what the panel holds where a terminal handle would be; null for anything else. */
const chatSession = (id: string | null | undefined): string | null =>
  id?.startsWith(CHAT_PREFIX) ? id.slice(CHAT_PREFIX.length) || null : null
/** Entries of a chat's history to read for ▾: enough to reach a pending approval and the last answer. */
const CHAT_READ_LIMIT = 20
/** Bot items change on a person's or a bot's pace: their list is read again after this. */
const ASK_CACHE_MS = 30_000

/**
 * Shows a pane in THIS machine's Orca window: a paired server's terminal, or a chat session's tab on
 * any machine. Neither the plugin API nor a public CLI command does it: `orca terminal switch
 * --environment` asks the server's own window first and falls back to this one only when the server
 * has none (a headless server), and nothing opens a chat by its pane. This uses the CLI modules Orca
 * ships unpacked: for a terminal the server says which worktree/tab/pane it is (`terminal.show`); a
 * chat brings its own (`PW_WT` and `PW_PANE`, `<tab id>:<leaf id>`). This machine's desktop then
 * reveals it (`terminal.reveal`, on `runtime:<environment id>` for a paired server). Internal
 * modules: an Orca update may move them, and then the click falls back to the public CLI.
 */
const REVEAL_SCRIPT = `
const OUT = process.env.PW_OUT
const store = require(OUT + '/shared/remote-runtime/host-store/runtime-environment-store-execution.js')
store.useInlineEnvironmentStoreForCli()
const { RuntimeClient } = require(OUT + '/cli/runtime/client.js')
const { toRuntimeExecutionHostId } = require(OUT + '/shared/execution-host/execution-host.js')
const { getDefaultUserDataPath } = require(OUT + '/cli/runtime/profile/metadata.js')
;(async () => {
  const env = process.env.PW_ENV || null, handle = process.env.PW_TERMINAL, pane = process.env.PW_PANE
  const ud = getDefaultUserDataPath()
  let target
  if (pane) {
    const cut = pane.lastIndexOf(':')
    target = { worktreeId: process.env.PW_WT, tabId: pane.slice(0, cut), leafId: pane.slice(cut + 1) }
  } else {
    const remote = new RuntimeClient(ud, 10000, null, env)
    const { terminal } = (await remote.call('terminal.show', { terminal: handle })).result
    target = { worktreeId: terminal.worktreeId, tabId: terminal.tabId, leafId: terminal.leafId }
  }
  const desktop = new RuntimeClient(ud, 10000, null, null)
  const { reveal } = (await desktop.call('terminal.reveal', {
    ...target, ...(env ? { executionHostId: toRuntimeExecutionHostId(env) } : {})
  })).result
  await store.closeAdmittedEnvironmentStore()
  process.stdout.write(JSON.stringify({ navigated: reveal.navigated !== false }))
  process.exit(0)
})().catch((e) => { process.stderr.write(String(e && e.message || e)); process.exit(1) })
`

/** Orca's node: the packaged helper the orca launcher prefers, else Orca itself run as node. */
function nodeCandidates(): { bin: string; env: Record<string, string> }[] {
  return [
    { bin: `${orcaApp()}/Contents/Helpers/Orca Agents.app/Contents/MacOS/Orca Agents`, env: {} },
    { bin: `${orcaApp()}/Contents/MacOS/Orca`, env: { ELECTRON_RUN_AS_NODE: '1' } }
  ]
}

/** What to reveal: a paired server's terminal, or a chat's pane (on a paired server when `PW_ENV` is set). */
type RevealVars = { PW_ENV?: string; PW_TERMINAL?: string; PW_WT?: string; PW_PANE?: string }

function runReveal(bin: string, extra: Record<string, string>, vars: RevealVars): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...extra,
      PW_OUT: `${orcaApp()}/Contents/Resources/app.asar.unpacked/out`,
      ...vars
    }
    if (!extra.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE
    execFile(bin, ['-e', REVEAL_SCRIPT], { timeout: REVEAL_TIMEOUT_MS, env: env as Record<string, string> }, (error, stdout, stderr) => {
      if (error) return reject(new Error(String(stderr || error.message).slice(0, 300)))
      try {
        resolve(JSON.parse(stdout).navigated === true)
      } catch (e) {
        reject(e)
      }
    })
  })
}

type CliResult = { worktrees: CliWorktree[] | null; error: string | null }

function runJson(bin: string, args: string[]): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile(bin, [...args, '--json'], { timeout: CLI_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error)
      try {
        const parsed = JSON.parse(stdout)
        if (!parsed?.ok) return reject(new Error(parsed?.error?.message ?? `orca ${args.join(' ')} failed`))
        resolve(parsed.result)
      } catch (e) {
        reject(e)
      }
    })
  })
}

async function runCli(bin: string, environment?: string): Promise<CliWorktree[]> {
  const env = environment ? ['--environment', environment] : []
  const result = await runJson(bin, ['worktree', 'ps', ...env])
  return result?.worktrees ?? []
}

/** `env:<id>|<selector>` → its parts; null for a workspace of this machine. */
function parseRemote(workspaceId: string): { environment: string; selector: string } | null {
  if (!workspaceId.startsWith(REMOTE_PREFIX)) return null
  const bar = workspaceId.indexOf('|')
  if (bar < 0) return null
  return { environment: workspaceId.slice(REMOTE_PREFIX.length, bar), selector: workspaceId.slice(bar + 1) }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(lanes)
  return out
}

export default function activate(orca: OrcaWorkerApi): void {
  let cliCache: { at: number; result: CliResult } | null = null
  let cliInFlight: Promise<CliResult> | null = null
  let workingBin: string | null = null

  async function readCli(): Promise<CliResult> {
    let lastError = 'orca not found'
    for (const bin of workingBin ? [workingBin] : cliCandidates()) {
      try {
        const worktrees = await runCli(bin)
        workingBin = bin
        return { worktrees, error: null }
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
      }
    }
    workingBin = null
    orca.log(`orca worktree ps failed: ${lastError}`)
    return { worktrees: null, error: lastError }
  }

  async function cli(): Promise<CliResult> {
    if (cliCache && Date.now() - cliCache.at < CLI_CACHE_MS) return cliCache.result
    cliInFlight ??= readCli().finally(() => (cliInFlight = null))
    const result = await cliInFlight
    cliCache = { at: Date.now(), result }
    return result
  }

  let envCache: { at: number; hosts: HostRef[] } | null = null

  async function environments(): Promise<HostRef[]> {
    if (envCache && Date.now() - envCache.at < ENV_CACHE_MS) return envCache.hosts
    let hosts: HostRef[] = []
    try {
      const result = await runJson(workingBin ?? cliCandidates()[0], ['environment', 'list'])
      hosts = (result?.environments ?? [])
        .filter((e: { id?: unknown; name?: unknown }) => typeof e?.id === 'string')
        .map((e: { id: string; name?: string }) => ({ id: e.id, name: e.name || e.id }))
    } catch (e) {
      orca.log(`orca environment list failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    envCache = { at: Date.now(), hosts }
    return hosts
  }

  const remoteCache = new Map<string, { at: number; result: CliResult }>()

  /** One paired server's worktrees; a server that is offline only adds an error. */
  async function remote(host: HostRef): Promise<CliResult> {
    const cached = remoteCache.get(host.id)
    if (cached && Date.now() - cached.at < CLI_CACHE_MS) return cached.result
    let result: CliResult
    try {
      result = { worktrees: await runCli(workingBin ?? cliCandidates()[0], host.id), error: null }
    } catch (e) {
      result = { worktrees: null, error: `${host.name}: ${e instanceof Error ? e.message : String(e)}` }
    }
    remoteCache.set(host.id, { at: Date.now(), result })
    return result
  }

  async function remotes(): Promise<{ parts: Snapshot[]; errors: string[]; hosts: HostRef[] }> {
    const hosts = await environments()
    const answers = await Promise.all(hosts.map(async (h) => ({ h, r: await remote(h) })))
    const parts: Snapshot[] = []
    const errors: string[] = []
    const now = Date.now()
    for (const { h, r } of answers) {
      if (r.error) errors.push(r.error)
      if (r.worktrees) parts.push(buildSnapshot(workspacesFromCli(r.worktrees, h), r.worktrees, now))
    }
    return { parts, errors, hosts }
  }

  async function workspaces(): Promise<ApiWorkspace[]> {
    const { workspaces } = await orca.host.call('workspace.list', { includeStatus: true })
    return mapLimit(workspaces, AGENT_CALLS_IN_PARALLEL, async (w) => {
      const answer = await orca.host
        .call('agents.list', { workspaceId: w.id })
        .catch(() => ({ agents: [] }))
      return {
        id: w.id,
        kind: w.kind,
        name: w.name,
        project: w.project,
        branch: w.branch,
        status: w.status ?? null,
        agents: answer.agents
      }
    })
  }

  type AskResult = { asks: BotAsk[]; error: string | null }
  let askCache: { at: number; result: AskResult } | null = null
  let askInFlight: Promise<AskResult> | null = null

  /** Every bot's items that wait on you; a bot whose items cannot be read only adds an error. */
  async function readAsks(): Promise<AskResult> {
    const bin = workingBin ?? cliCandidates()[0]
    let names: string[]
    try {
      const result = await runJson(bin, ['bot', 'list'])
      names = (result?.bots ?? []).map((b: { name?: unknown }) => b?.name).filter((n: unknown): n is string => typeof n === 'string' && !!n)
    } catch (e) {
      const error = `bots: ${e instanceof Error ? e.message : String(e)}`
      orca.log(`orca bot list failed: ${error}`)
      return { asks: [], error }
    }
    const errors: string[] = []
    const lists = await mapLimit(names, AGENT_CALLS_IN_PARALLEL, async (bot) => {
      try {
        const result = await runJson(bin, ['bot', 'item', 'list', '--bot', bot, '--status', 'needs_you'])
        return botAsks(bot, Array.isArray(result?.items) ? (result.items as CliItem[]) : [])
      } catch (e) {
        errors.push(`${bot}: ${e instanceof Error ? e.message : String(e)}`)
        return []
      }
    })
    if (errors.length) orca.log(`orca bot item list failed for ${errors.join('; ')}`)
    return { asks: sortAsks(lists.flat()), error: errors.length ? `bot items of ${errors.join('; ')}` : null }
  }

  async function asks(): Promise<AskResult> {
    if (askCache && Date.now() - askCache.at < ASK_CACHE_MS) return askCache.result
    askInFlight ??= readAsks().finally(() => (askInFlight = null))
    const result = await askInFlight
    askCache = { at: Date.now(), result }
    return result
  }

  orca.panels.handle('snapshot', async (): Promise<Snapshot> => {
    const [ws, enrichment, far, waitingOnYou] = await Promise.all([workspaces(), cli(), remotes(), asks()])
    const now = Date.now()
    const local = buildSnapshot(ws, enrichment.worktrees, now, enrichment.error)
    const errors = [enrichment.error, ...far.errors].filter((e): e is string => !!e)
    const hosts = [{ id: null, name: LOCAL_NAME }, ...far.hosts]
    return {
      ...mergeSnapshots([local, ...far.parts], now, errors.length ? errors.join('; ') : null, hosts),
      asks: waitingOnYou.asks,
      asksError: waitingOnYou.error
    }
  })

  /**
   * A bot's item is answered in Orca, on the bot's own page: its chat brings that page to the front
   * (`orca bot chats open --focus`), the item's own chat when it has one. The next read of the items
   * comes soon after, so an item answered there leaves the panel quickly.
   */
  orca.panels.handle('openBot', async ({ bot, chatId }) => {
    askCache = askCache && { ...askCache, at: Math.min(askCache.at, Date.now() - ASK_CACHE_MS + 5000) }
    if (!chatId) return { ok: false }
    try {
      const result = await runJson(workingBin ?? cliCandidates()[0], ['bot', 'chats', 'open', chatId, '--bot', bot, '--focus'])
      return { ok: result?.focused === true }
    } catch (e) {
      orca.log(`orca bot chats open ${chatId} --bot ${bot} failed: ${e instanceof Error ? e.message : String(e)}`)
      return { ok: false }
    }
  })

  /** This window shows a paired server's terminal, or a chat's pane; false when it could not. */
  async function revealHere(vars: RevealVars): Promise<boolean> {
    for (const { bin, env } of nodeCandidates()) {
      try {
        return await runReveal(bin, env, vars)
      } catch (e) {
        orca.log(`reveal here with ${bin} failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return false
  }

  /** A terminal of a paired server's worktree, for a row that names none (a worktree, a chat session). */
  async function firstTerminal(environment: string, selector: string): Promise<string | null> {
    try {
      const result = await runJson(workingBin ?? cliCandidates()[0], [
        'terminal', 'list', '--environment', environment, '--worktree', selector
      ])
      const handle = (result?.terminals ?? []).map((t: { handle?: unknown }) => t?.handle).find(
        (h: unknown): h is string => typeof h === 'string' && h.startsWith('term_')
      )
      return handle ?? null
    } catch (e) {
      orca.log(`terminal list on ${environment} failed: ${e instanceof Error ? e.message : String(e)}`)
      return null
    }
  }

  /**
   * A paired server's session or worktree: shown in this window when Orca lets us, else the public
   * CLI asks Orca to show it (the server's own window, or this one when the server has none).
   */
  async function openRemote(environment: string, selector: string, terminalId?: string | null): Promise<boolean> {
    const bin = workingBin ?? cliCandidates()[0]
    // A chat has no terminal of its own: any other terminal of its worktree would be the wrong pane.
    const terminal = terminalId?.startsWith('term_')
      ? terminalId
      : chatSession(terminalId)
        ? null
        : await firstTerminal(environment, selector)
    if (terminal) {
      if (await revealHere({ PW_ENV: environment, PW_TERMINAL: terminal })) return true
      try {
        const result = await runJson(bin, ['terminal', 'switch', '--environment', environment, '--terminal', terminal])
        return result?.focus?.navigated !== false
      } catch (e) {
        orca.log(`orca terminal switch on ${environment} failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    try {
      await runJson(bin, ['worktree', 'activate', '--environment', environment, '--worktree', selector])
      return true
    } catch (e) {
      orca.log(`orca worktree activate on ${environment} failed: ${e instanceof Error ? e.message : String(e)}`)
      return false
    }
  }

  /** Reading a screen is a click away, never on a timer: one `orca terminal read --screen` per expand. */
  orca.panels.handle('peek', async ({ workspaceId, terminalId }) => {
    const sessionId = chatSession(terminalId)
    if (sessionId) return { text: await readChat(sessionId, parseRemote(workspaceId)?.environment) }
    if (!terminalId?.startsWith('term_')) return { text: null }
    const remote = parseRemote(workspaceId)
    const args = ['terminal', 'read', '--terminal', terminalId, '--screen']
    if (remote) args.push('--environment', remote.environment)
    try {
      const result = await runJson(workingBin ?? cliCandidates()[0], args)
      const tail = result?.terminal?.tail
      return { text: Array.isArray(tail) ? screenText(tail.filter((l: unknown): l is string => typeof l === 'string')) : null }
    } catch (e) {
      orca.log(`terminal read of ${terminalId}${remote ? ` on ${remote.environment}` : ''} failed: ${e instanceof Error ? e.message : String(e)}`)
      return { text: null }
    }
  })

  /** A chat's history through `orca agent read`: what it waits on you for, then its last answer. */
  async function readChat(sessionId: string, environment?: string): Promise<string | null> {
    const args = ['agent', 'read', sessionId, '--limit', String(CHAT_READ_LIMIT)]
    if (environment) args.push('--environment', environment)
    try {
      const result = await runJson(workingBin ?? cliCandidates()[0], args)
      return chatText(Array.isArray(result?.entries) ? result.entries : null)
    } catch (e) {
      orca.log(`agent read of ${sessionId}${environment ? ` on ${environment}` : ''} failed: ${e instanceof Error ? e.message : String(e)}`)
      return null
    }
  }

  /**
   * Brings a chat session's own tab to the front of this window. A bot's chat lives in the bot's tab
   * bar, which only `orca bot chats open --focus` switches to (bots live on this machine); any other
   * chat, here or on a paired server, is revealed by its pane. False when neither worked.
   */
  async function openChat(sessionId: string, chat: ChatTarget, environment?: string): Promise<boolean> {
    if (chat.bot && !environment) {
      try {
        const result = await runJson(workingBin ?? cliCandidates()[0], [
          'bot', 'chats', 'open', sessionId, '--bot', chat.bot, '--focus'
        ])
        if (result?.focused === true) return true
      } catch (e) {
        orca.log(`orca bot chats open ${sessionId} --bot ${chat.bot} failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (!chat.paneKey) return false
    return revealHere({ PW_WT: chat.worktreeId, PW_PANE: chat.paneKey, ...(environment ? { PW_ENV: environment } : {}) })
  }

  orca.panels.handle('open', async ({ workspaceId, terminalId, chat }) => {
    const remote = parseRemote(workspaceId)
    const sessionId = chatSession(terminalId)
    if (sessionId) {
      if (chat && (await openChat(sessionId, chat, remote?.environment))) return { ok: true }
      // Its workspace at least; the panel says the chat itself has to be picked by hand.
      if (remote) return { ok: await openRemote(remote.environment, remote.selector, terminalId), fallback: true }
      await orca.host.call('workspace.open', { workspaceId })
      return { ok: true, fallback: true }
    }
    if (remote) return { ok: await openRemote(remote.environment, remote.selector, terminalId) }
    if (terminalId?.startsWith('term_')) {
      try {
        const { focused } = await orca.host.call('terminal.focus', { terminalId })
        if (focused) return { ok: true }
      } catch (e) {
        orca.log(`terminal.focus failed, opening the workspace: ${String(e)}`)
      }
    }
    await orca.host.call('workspace.open', { workspaceId })
    return { ok: true }
  })
}
