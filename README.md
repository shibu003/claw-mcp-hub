# claw-mcp-hub

Claude Code starts a **fresh process for every stdio MCP server, in every session**.
Ten sessions × two MCP servers = twenty processes doing the work of two.

`claw-mcp-hub` reads your existing config, moves those servers into **one shared hub**
([mcp-proxy](https://github.com/sparfenyuk/mcp-proxy)), rewrites the config to point at
it over HTTP, and installs the hub as a background service. One command, and `revert`
if you don't like it.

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

## Use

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
  move  (global) :: obsidian -> http://127.0.0.1:9101/servers/obsidian/mcp
  move  /work/api :: obsidian -> http://127.0.0.1:9101/servers/obsidian/mcp
  keep  (global) :: playwright (holds a browser/device — sharing it would make sessions fight)
  2 entries across 2 scope(s) -> 1 shared process(es) in 1 hub
  per open session: 2 stdio processes -> 0 (the hub is started once, by the OS)
```

Options: `--port N` (default 9101), `--exclude REGEX` (repeatable, keeps matching
servers local), `--dry-run`.

## What it does and doesn't touch

- Reads global `mcpServers` **and** every `projects[*].mcpServers` in `~/.claude.json`.
- **HTTP/SSE servers are left alone** — they are already shared.
- **Servers that own a browser or a device are kept local** (`playwright`, `puppeteer`,
  `chrome`, `selenium`, …). Sharing one browser between sessions means sessions fighting
  over the same tab. Add your own with `--exclude`.
- Same server name with **different** config in two projects → the second gets its own
  hub entry (`name-2`). Identical configs collapse into one process.
- Backs up `~/.claude.json` to `~/.claude.json.claw-backup-<timestamp>` before writing.
  `revert` restores the newest one and removes the service.
- If the port is already listening it writes the config but **does not** install the
  service — two hubs on one port just crash-loop each other.

Restart open Claude Code sessions afterwards; they read the config at startup.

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

Runs against a fixture config in a temp dir; touches nothing real.

MIT.
