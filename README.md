# claw-mcp-hub

**Your machine got slow and you don't know which MCP server is doing it.**

Claude Code starts a fresh process for every stdio MCP server in every session, and it
never tells you what that costs. Servers that stopped working months ago keep getting
spawned and keep failing, silently, in every session you open.

Start here — it writes nothing:

```sh
npx github:shibu003/claw-mcp-hub doctor
```

```
claw-mcp-hub doctor — /Users/you/.claude.json
  7 stdio entries, 6 distinct servers

  server                starts   time    tools  running now   scopes
  playwright            ok       7.9s    24     9 × 340 MB    (global)
  obsidian              ok       0.8s    12     2 × 88 MB     3 scopes
  old-thing             FAIL     -       -      -             /work/api
                        └─ Error: Cannot find module '/work/api/mcp/server.mjs'

  running now  : 11 processes, 428 MB resident
  behind a hub : obsidian — 2 processes / 88 MB today, 1 regardless of how many
                 sessions you open
  tool definitions across all of them: 36

  1 server(s) do not start: old-thing
```

That is the whole product: **the number, the name of what's costing it, and the reason
the broken one is broken.** Then there are two things you can do about it.

## 1. Fold them into one hub

`migrate` moves your stdio servers into a single shared
[mcp-proxy](https://github.com/sparfenyuk/mcp-proxy), rewrites the config to reach it over
HTTP, and installs it as a background service. Every session then talks to servers that
are already running.

```
before                              after
┌──────────┐ ┌──────────┐          ┌──────────┐ ┌──────────┐
│ session1 │ │ session2 │          │ session1 │ │ session2 │
└─┬──┬─────┘ └─┬──┬─────┘          └────┬─────┘ └────┬─────┘
  │  │         │  │                     └─────┬──────┘
 [A][B]       [A][B]   4 processes         http://127.0.0.1:9101
                                                 │
                                            ┌────┴────┐
                                            │   hub   │ [A][B]  2 processes
                                            └─────────┘         (started once, by the OS)
```

Requires Node ≥ 18 and [uv](https://docs.astral.sh/uv/getting-started/installation/)
(the hub runs `uvx mcp-proxy`). macOS (launchd) and Linux (systemd user units).

```sh
npx github:shibu003/claw-mcp-hub migrate --dry-run   # show the plan, write nothing
npx github:shibu003/claw-mcp-hub migrate             # apply it
npx github:shibu003/claw-mcp-hub revert              # undo, from the backup it took
```

```
claw-mcp-hub — /Users/you/.claude.json
  stdio servers found : 4
  check obsidian ... starts ok (0.8s)
  check old-thing ... FAILED: Cannot find module — keeping it local
  move  (global) :: obsidian -> http://127.0.0.1:9101/servers/obsidian/mcp
  move  /work/api :: obsidian -> http://127.0.0.1:9101/servers/obsidian/mcp
  keep  (global) :: playwright (holds a browser/device — sharing it would make sessions fight)
  2 entries across 2 scope(s) -> 1 shared process(es) in 1 hub
  per open session: 2 stdio processes -> 0 (the hub is started once, by the OS)
```

## 2. Stop every project from loading every server

Once the hub has them all, a **bundle** is a named subset, and a project can be pointed at
just that. Fewer servers per session means fewer tool definitions in the context window —
and the servers you left out are still running in the hub, one keystroke away.

```sh
claw-mcp-hub bundle                          # what the hub has, and your bundles
claw-mcp-hub bundle set writing obsidian,fetch
claw-mcp-hub bundle apply writing ~/notes    # that project now sees exactly those two
```

`revert` still means "undo the migration", so applying a bundle never becomes the thing
it rolls back to.

Options: `--port N` (default 9101), `--exclude REGEX` (repeatable, keeps matching
servers local), `--dry-run`, `--no-service` (write the config, start the hub yourself).

**Quit Claude Code before migrating.** It writes `~/.claude.json` itself, and the last
writer wins.

## What it does and doesn't touch

- Reads global `mcpServers` **and** every `projects[*].mcpServers` in `~/.claude.json`.
- **HTTP/SSE servers are left alone** — they are already shared.
- **Servers that own a browser or a device are kept local** (`playwright`, `puppeteer`,
  `chrome`, `selenium`, …). Sharing one browser between sessions means sessions fighting
  over the same tab. Add your own with `--exclude`.
- **Every server has to prove it starts before it is let in.** `mcp-proxy` initializes all
  of its named servers at boot, so one server that crashes on startup takes the whole hub
  down and every session loses every server. Each candidate gets a real `initialize`
  handshake first; the ones that don't answer stay local, where a broken server only
  breaks itself. Skip with `--no-preflight`, adjust with `--timeout MS`.
- Same server name with **different** config in two projects → the second gets its own
  hub entry (`name-2`). Identical configs collapse into one process.
- Project-scoped **`.mcp.json` files are reported but never rewritten** — they are
  committed to repos, and pointing one at `127.0.0.1` would break every teammate who
  hasn't run a hub.
- Backs up `~/.claude.json` to `~/.claude.json.claw-backup-<timestamp>` before writing,
  and writes via temp+rename so a crash can't truncate it. `revert` restores **only the
  MCP entries** from the newest backup — Claude Code keeps writing its own state into
  that file, and rolling all of it back would throw that away — then removes the service.
- If the port is already listening it writes the config but **does not** install the
  service — two hubs on one port just crash-loop each other.

Restart open Claude Code sessions afterwards; they read the config at startup.

## What you give up

One process serving every session is the whole point, and it is also the cost:

- **Server state is now shared.** A server that keeps per-connection state — a working
  directory, a login, a cursor — sees all your sessions as one client. Most servers
  (files, docs, search) don't care. Ones that drive a single external thing do; that's
  why browser servers are excluded by default.
- **The hub port has no authentication.** `mcp-proxy` doesn't offer any, so any process
  running as you on this machine can call your MCP servers with your keys. It binds to
  `127.0.0.1` only, so nothing off-machine can reach it. On a machine you share with
  other people, don't do this.
- **Shared fate.** One hub process means one thing to crash. The preflight check keeps
  known-broken servers out, but a server that dies *later* still restarts the hub (with a
  10s throttle) and briefly interrupts the others. Check `~/.mcp-hub/hub.log`.
- **macOS and Linux only.** No Windows service support.

## Your API keys

The hub config (`~/.mcp-hub/servers.json`) holds the `env` of every MCP server, which is
where MCP keeps API keys. It is written `0600` and lives outside any repo. `revert`
leaves it in place on purpose — delete it yourself when you're done.

## Why not just an aggregator

The proxying is [mcp-proxy](https://github.com/sparfenyuk/mcp-proxy)'s job and it does it
well; gateways like [MetaMCP](https://github.com/metatool-ai/metamcp) do the routing side.
What none of them do is *move you over* — they all stop at "now edit your config by hand,
for every project, and don't break the stateful ones." That migration, and its undo, is
all this is.

Upstream tracking: claude-code
[#28860](https://github.com/anthropics/claude-code/issues/28860) (share MCP servers
between sessions), [#45880](https://github.com/anthropics/claude-code/issues/45880)
(sessions × MCP servers exhausting the machine).

## Test

```sh
node test.js
```

Fixture config in a temp dir, fake stdio MCP servers (one that answers `initialize`, one
that crashes on startup). Covers the plan, the preflight, and the migrate → revert round
trip. Touches nothing real and never calls `launchctl`.

Verified end to end separately: two clients initializing against a generated
`/servers/<name>/mcp` URL get their own MCP session ids while sharing **one** stdio
process — which is the entire point.

MIT.
