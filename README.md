![Pit Wall: who is waiting on you, who is working, every worktree](assets/cover.png)

<p align="center">
  <a href="#installation"><img src="https://img.shields.io/badge/Orca-1.4.259%2B-222222" alt="Orca 1.4.259+"></a>
  <a href="#installation"><img src="https://img.shields.io/badge/Orca_plugin-panel-4BC51D" alt="Orca plugin panel"></a>
  <a href="#contributing"><img src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="#license"><img src="https://img.shields.io/badge/License-MIT-blue" alt="MIT license"></a>
</p>

# Pit Wall

**Who is waiting on you. Who is working. Every worktree.**

Run a few coding agents at once and the hard part stops being the code. One
asked a question ten minutes ago, another needs permission, a third finished
and is sitting idle, and you only notice when you go looking.

Pit Wall is a read-only side panel for Orca that answers that at a glance.
It draws every open agent session as an org chart (you → projects →
sessions), each state with its own icon, and tells you what to do next. Built around
"one task = one worktree = one session".

Let's get back to work 🙂

<p align="center">
  <a href="#features">🌟 Features</a> ·
  <a href="#installation">📲 Installation</a> ·
  <a href="#usage">🐒 Usage</a> ·
  <a href="#how-it-works">🔍 How it works</a> ·
  <a href="#permissions">🔒 Permissions</a> ·
  <a href="#contributing">❤️ Contributing</a>
</p>

<p align="center">
  <img src="assets/pit-wall-overview.png" alt="Pit Wall's overview: counters for sessions waiting, working and idle, an org chart of four projects with an icon per session state, and a What to do now list led by a permission request." width="420">
</p>

<a name="features"></a>

## 🌟 Features

- 🚦 **See every session's state:** permission, question, idle, done or working, each with its own icon and color. Only what needs you moves.
- 🔎 **Search sessions:** press `/` and type: title, project, worktree, last message, tool, agent, machine, state or PR, every word must match.
- 🔢 **Counters that open:** click Waiting on you, Working, Idle, Sessions, Projects or Worktrees to list what it counts, right there.
- 🗺 **Org chart:** you → projects → open sessions, with the projects that need you first.
- 🖥 **Every machine:** sessions on paired Orca servers show too, in their project's box, each machine in its own colour, and a click opens them in this window. Click a machine over the org chart to see only its sessions there, All to see every machine again.
- 💬 **Chat sessions too:** agents Orca runs as chats (e.g. `orca orchestration worker-start`), not only terminal panes.
- 🎯 **What to do now:** what needs you most, with its last message: permissions, then questions, then idle, then finished; newest first in each, and finished ones older than a day left to the Sessions tab.
- 🙋 **Bots that need your decision:** a bot's item waiting on you (Orca's *Needs you*, on the bot's page and in the phone app) sits at the top of Overview and Sessions; ▾ reads the whole question and its choices, a click opens the bot where you answer it.
- 📖 **Read it without leaving:** ▾ on a session shows what its terminal shows now, right under it, on any machine. On a chat it shows what the chat waits on you for (a permission, a question), then its last answer.
- 👀 **Put seen sessions aside:** a finished one you open dims in place, marked opened, and moves to "already seen" when you change tabs; it stops counting as pending until the agent moves again.
- 😴 **Catch stuck agents:** sessions Orca still calls "working" but that were cut off show up as idle, waiting on you.
- 🌳 **Every worktree, by project:** branch, PR state, checks and how many agents wait or work there.
- 🔀 **PRs that need you:** failing checks first, then running, ready for review and drafts.
- ⚡️ **Live:** refreshes every 5 s and instantly when an agent changes state.
- 🎨 **Native look:** uses Orca's theme, light and dark.

<a name="installation"></a>

## 📲 Installation

Needs **Orca 1.4.259** or later.

```sh
orca plugin install Juanpe/orca-pit-wall
```

Orca shows what the plugin can do and asks you to re-run the command with
`--approve <fingerprint>`. [What it asks for and why →](#permissions)

Then open the panel:

```sh
orca plugin open juanpe.pit-wall --panel pit-wall
```

Releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html);
Orca installs the newest `vX.Y.Z` tag. Update with `orca plugin update juanpe.pit-wall`.

<a name="usage"></a>

## 🐒 Usage

There are four tabs:

| Tab | What you get |
| --- | --- |
| 🗺 **Overview** | Six counters, the org chart and **What to do now** |
| 💬 **Sessions** | Everything waiting on you, everything working and, collapsed, the ones you already saw |
| 🌳 **Worktrees** | Every worktree grouped by project, most recent first, with branch, PR (`draft`, `open`, `merged`) and checks |
| 🔀 **PRs** | Every PR in your worktrees by what it needs: checks failing, checks running, ready for review, drafts and, collapsed, merged or closed |

Each session's state reads from its icon:

| Icon | State |
| --- | --- |
| 🔒 shakes | Needs permission |
| **?** tilts | Asked a question |
| ● still | Idle at the prompt |
| ✓ + `NEW` | Done, until you open it |
| ••• bounce | Working |

With *Reduce motion* turned on in macOS, nothing moves.

- **Click a session** → focuses its terminal; a chat opens its own tab, where its permission and
  question cards are. If Orca won't bring the chat forward, its workspace opens and the panel says so.
- **Click a bot's item (`DECIDE`)** → opens that bot in Orca, at the item's chat; answer it in the
  right sidebar, **Home → Needs you**. Pit Wall can't answer it for you: Orca takes an item's answer
  only in its own window or phone app.
- **Click a session's `#123`** → opens its PR on GitHub. Only sessions whose
  worktree has a PR show it.
- **Click a worktree or a PR** → opens the worktree.
- **The worktree open in Orca** is marked with ▸ and a light fill, in the org
  chart and in Worktrees.
- **The header** says `● live · time`, and switches to `no data` if refreshing stops.

> 💡 Questions and permission prompts are never put aside as seen: they wait
> until you answer them.

<a name="how-it-works"></a>

## 🔍 How it works

- The plugin API (`workspace.list` with status and `agents.list` per
  workspace) is the source of truth: which worktrees and agents exist, and
  their state.
- What the API doesn't provide (PR and checks, session title, last message,
  tool in progress) the worker adds by running `orca worktree ps --json`
  (read-only, cached for 4 s). If that fails, the panel keeps working and
  warns that those details are missing.
- Agents without an open terminal or chat (closed sessions) are left out. A chat session
  counts while Orca still lists it (`activity.listed` in `orca worktree ps`); a finished one
  stays for 2 hours, then lives on in Orca's sidebar under Done.
- **Seen:** a finished session counts as seen once you open it here, or once Orca marks it read.
- **▾ (read here):** one `orca terminal read --terminal <handle> --screen` per expand (with
  `--environment` for a paired server), read again on each refresh while it stays open, never
  for collapsed rows. A chat is read with `orca agent read <id> --limit 20` instead: pending
  approvals and questions first, then its last answer.
- **Paired servers:** the plugin API lists only this machine's workspaces, so Pit Wall reads
  each server from `orca environment list` with `orca worktree ps --environment <id> --json`.
  A project on several machines stays one box: each row gets a stripe in its machine's colour,
  and the box lists how many sessions run on each machine.
- **Opening a server's session here:** the plugin API can't, and `orca terminal switch --environment`
  moves the server's own window unless it has none. So a click runs, with Orca's own node, the
  same steps Orca uses for a headless server: the server names the terminal's worktree, tab and
  pane (`terminal.show`), and this machine's window reveals it (`terminal.reveal` on
  `runtime:<environment id>`). Those are Orca's internal CLI modules, so an Orca update may move
  them; the click then falls back to `orca terminal switch`, then `orca worktree activate`.
  A worktree row opens its worktree's first terminal.
- **Opening a chat session:** a chat's tab is not a terminal, so `terminal.focus` can't show it, and
  opening its workspace leaves whatever tab was in front (its permission card out of sight). A
  bot's chat opens with `orca bot chats open <id> --bot <name> --focus`, the only way into a bot's
  tab bar. Any other chat, here or on a paired server, is revealed by the pane `orca worktree ps`
  gives it (`paneKey`: `structured-agent-session-<id>:<leaf>`) with the same `terminal.reveal` as
  above. When neither works, the click opens its workspace (never another terminal of it) and the
  panel says the chat has to be picked by hand.
- **Bots' items:** `orca bot list`, then `orca bot item list --bot <name> --status needs_you --json`
  for each bot (six at a time), every 30 s; a click on one makes the next read come within 5 s. A
  click runs `orca bot chats open <the item's chat> --bot <name> --focus`. Answering is not offered:
  Orca's `bots.items.owner.comment` turns away every CLI caller ("Only your owner changes items this
  way, in Orca"), and Pit Wall does not get around that.
- **Idle:** the API sometimes still says "working" after a session was cut
  off without telling Orca (Esc, Ctrl-C, a half-finished exit). If
  `orca worktree ps` doesn't see that agent working, Pit Wall shows it as
  idle and waiting on you, which is where it really is.
- **Background tasks:** Orca also keeps a session "working" while it watches
  a background task, even one that never ends, such as Claude Code's watch on
  an artifact it published. When the agent's own turn is over, Pit Wall shows
  what that turn says: done, a question or a permission. While a subagent
  it launched is still working, the session stays in Working and shows
  what that subagent is doing.

<a name="permissions"></a>

## 🔒 Permissions

| Access | Why |
| --- | --- |
| `trusted-worker` | Its own Node process, to read Orca, run `orca worktree ps` and `orca environment list`, reveal a paired server's session or a chat's tab in this window when you click it, and read a chat (`orca agent read`) when you expand it, list bots' items waiting on you (`orca bot item list`) and open a bot's chat when you click one |
| `workspace:read` | List your worktrees and the agents in them |
| `agent:read` | Refresh the moment an agent changes state |
| `workspace:write` | Only `terminal.focus` and `workspace.open`, when you click |
| `storage:own` | Only the list of sessions you already saw, in the plugin's own folder |

Pit Wall changes nothing in Orca. Disable it with
`orca plugin disable juanpe.pit-wall`, or remove it with
`orca plugin uninstall juanpe.pit-wall`, which also deletes its folder.

<a name="contributing"></a>

## ❤️ Contributing

Found a bug? Want another view? I'd love to hear about it.

- [Open an issue](https://github.com/Juanpe/orca-pit-wall/issues) with a screenshot.
- Suggest an improvement or send a pull request.

To work on it, load this folder as a development plugin:

```sh
orca plugin dev watch . --check --shot .orca/shots   # load and reload on save
orca plugin test . --json                             # src/*.test.ts
orca plugin shot local.pit-wall --width 320 --json    # screenshot of the panel
orca plugin dev request . snapshot --json             # what the worker sends the panel
npx -p typescript tsc -p .                            # types (after `orca plugin types .`)
```

| File | What it does |
| --- | --- |
| `src/model.ts` | Joins API and CLI data and sorts the sections (pure, tested in `model.test.ts`) |
| `src/view.ts` | Groups by project, separates new from seen and sorts PRs (pure, tested in `view.test.ts`) |
| `src/worker.ts` | Reads Orca and answers `snapshot` and `open` |
| `panel/index.html`, `panel/app.ts` | The panel: HTML, CSS and the SVG org chart |

When you're done, `orca plugin dev unload .` removes the development copy.

## 👨🏻‍💻 Author

Made by [Juanpe Catalán](https://github.com/Juanpe).

<a name="license"></a>

## 👮🏻 License

Pit Wall is available under the [MIT license](LICENSE).
