#!/usr/bin/env node
'use strict';
// claw-mcp-hub — move Claude Code's stdio MCP servers behind one shared hub process.
// No dependencies: everything here is Node stdlib.

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const HOME = process.env.HOME || os.homedir();
const CLAUDE_JSON = path.join(HOME, '.claude.json');
const HUB_DIR = path.join(HOME, '.mcp-hub');
const DEFAULT_PORT = 9101;

// ponytail: a server that owns a singleton external resource (a browser window, a
// device) breaks when several sessions share one instance. Skip those by default.
const STATEFUL = /playwright|puppeteer|chrome|browser|selenium|webdriver/i;

const isStdio = (s) => (s && s.type ? s.type === 'stdio' : Boolean(s && s.command));

function collect(cfg) {
  const out = [];
  for (const [name, server] of Object.entries(cfg.mcpServers || {})) {
    out.push({ scope: null, name, server });
  }
  for (const [projectPath, proj] of Object.entries(cfg.projects || {})) {
    for (const [name, server] of Object.entries((proj && proj.mcpServers) || {})) {
      out.push({ scope: projectPath, name, server });
    }
  }
  return out;
}

// Returns { rewrites, hub, skipped }. Pure — callers decide whether to write anything.
function plan(entries, { port = DEFAULT_PORT, exclude = [STATEFUL] } = {}) {
  const rewrites = [];
  const skipped = [];
  const hub = {};
  const byName = new Map(); // name -> [{ sig, hubName }]

  for (const entry of entries) {
    if (!isStdio(entry.server)) continue;
    if (exclude.some((rx) => rx.test(entry.name))) {
      skipped.push(entry);
      continue;
    }
    const { command, args = [], env = {} } = entry.server;
    const sig = JSON.stringify([command, args, env]);
    const variants = byName.get(entry.name) || [];
    let variant = variants.find((v) => v.sig === sig);
    if (!variant) {
      // Same name, different config (two projects pinning different versions) gets a suffix.
      variant = { sig, hubName: variants.length ? `${entry.name}-${variants.length + 1}` : entry.name };
      variants.push(variant);
      byName.set(entry.name, variants);
      hub[variant.hubName] = { enabled: true, command, args, env };
    }
    rewrites.push({
      ...entry,
      hubName: variant.hubName,
      url: `http://127.0.0.1:${port}/servers/${variant.hubName}/mcp`,
    });
  }
  return { rewrites, hub, skipped };
}

function applyRewrites(cfg, rewrites) {
  for (const r of rewrites) {
    const target = r.scope === null ? cfg.mcpServers : cfg.projects[r.scope].mcpServers;
    target[r.name] = { type: 'http', url: r.url };
  }
  return cfg;
}

const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// Write via temp + rename: ~/.claude.json holds every project's Claude Code state,
// so a half-written file would cost the user far more than this migration is worth.
const writeJSON = (p, v, mode = 0o600) => {
  const tmp = `${p}.claw-tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n', { mode });
  fs.renameSync(tmp, p);
};

// Project-scoped `.mcp.json` files are committed to repos and shared with teammates.
// Rewriting them to 127.0.0.1 would break everyone who has not run a hub, so we only
// report them.
function sharedConfigs(cfg) {
  const found = [];
  for (const projectPath of Object.keys(cfg.projects || {})) {
    const p = path.join(projectPath, '.mcp.json');
    let servers;
    try {
      servers = readJSON(p).mcpServers || {};
    } catch {
      continue;
    }
    const stdio = Object.keys(servers).filter((n) => isStdio(servers[n]));
    if (stdio.length) found.push({ path: p, names: stdio });
  }
  return found;
}

// Start a stdio server and speak MCP to it: initialize, then ask what tools it has.
// Returns { ok: true, ms, tools } or { ok: false, error } — nothing is left running.
function probeStdio(server, timeout = 60000) {
  const msg = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  const input =
    msg(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'claw-mcp-hub', version: '0' },
    }) +
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n' +
    msg(2, 'tools/list', {});

  const started = Date.now();
  const r = spawnSync(server.command, server.args, {
    input,
    env: { ...process.env, ...server.env },
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
  });
  const ms = Date.now() - started;

  const fail = (error) => ({ ok: false, error });
  if (r.error && r.error.code === 'ENOENT') return fail(`${server.command} not found`);
  if (r.error && r.error.code === 'ETIMEDOUT') return fail(`no answer in ${Math.round(timeout / 1000)}s`);
  if (r.error) return fail(r.error.code || String(r.error.message).slice(0, 60));

  let started_ok = false;
  let tools = null;
  for (const line of (r.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.id === 1 && m.result && m.result.protocolVersion) started_ok = true;
    if (m.id === 1 && m.error) return fail(String(m.error.message).slice(0, 60));
    if (m.id === 2 && m.result && Array.isArray(m.result.tools)) tools = m.result.tools.length;
  }
  if (started_ok) return { ok: true, ms, tools };
  // Node and Python both bury the real cause in a stack dump; the tail is usually the
  // version banner. Take the first line that looks like a cause instead.
  const lines = (r.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const cause =
    lines.find((l) => /error|not found|no such|cannot|traceback|refused|denied/i.test(l)) ||
    lines[0] ||
    'started but never answered initialize';
  return fail(cause.slice(0, 100));
}

// Which processes on this machine belong to a configured server? Matched on the
// distinctive argument (the package name), plus the name npx/uvx gives the child:
// `@playwright/mcp@latest` also runs as `playwright-mcp`.
function processMatchers(server) {
  const out = [];
  for (const a of server.args || []) {
    if (!a || a.startsWith('-')) continue;
    out.push(a);
    const alt = a.replace(/@[^@/]*$/, '').replace(/^@/, '').replace(/\//g, '-');
    if (alt && alt !== a) out.push(alt);
  }
  return out;
}

function psList() {
  const r = spawnSync('ps', ['ax', '-o', 'pid=,rss=,args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) return null; // ps is unavailable (some sandboxes); callers degrade
  return (r.stdout || '')
    .split('\n')
    .map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), rss: Number(m[2]), args: m[3] }));
}

const MB = (kb) => `${(kb / 1024).toFixed(0)} MB`;

function doctor(opts) {
  const cfg = readJSON(CLAUDE_JSON);
  const entries = collect(cfg).filter((e) => isStdio(e.server));
  const procs = psList();
  const self = process.pid;

  // Group identical configs: the same server in five projects is one thing, five times.
  const groups = new Map();
  for (const e of entries) {
    const sig = JSON.stringify([e.server.command, e.server.args || [], e.server.env || {}]);
    const g = groups.get(sig) || { name: e.name, server: e.server, scopes: [] };
    g.scopes.push(e.scope === null ? '(global)' : e.scope);
    groups.set(sig, g);
  }

  console.log(`claw-mcp-hub doctor — ${CLAUDE_JSON}`);
  console.log(`  ${entries.length} stdio entries, ${groups.size} distinct servers\n`);

  const w = (s, n) => String(s).padEnd(n);
  console.log(`  ${w('server', 22)}${w('starts', 9)}${w('time', 8)}${w('tools', 7)}${w('running now', 14)}scopes`);

  let liveRss = 0;
  let liveCount = 0;
  let totalTools = 0;
  let hubbableProcs = 0;
  let hubbableRss = 0;
  const hubbable = [];
  const broken = [];
  for (const g of groups.values()) {
    const matchers = processMatchers(g.server);
    const mine = (procs || []).filter(
      (p) => p.pid !== self && matchers.some((m) => p.args.includes(m)),
    );
    const rss = mine.reduce((a, p) => a + p.rss, 0);
    liveRss += rss;
    liveCount += mine.length;

    const r = opts.noPreflight ? { ok: true, tools: null, ms: null } : probeStdio(g.server, opts.timeout);
    if (!r.ok) broken.push({ name: g.name, error: r.error });
    if (r.ok && r.tools) totalTools += r.tools;
    const stateful = STATEFUL.test(g.name);
    if (r.ok && !stateful) {
      hubbable.push(g.name);
      hubbableProcs += mine.length;
      hubbableRss += rss;
    }

    console.log(
      `  ${w(g.name, 22)}${w(opts.noPreflight ? 'skipped' : r.ok ? 'ok' : 'FAIL', 9)}${w(r.ok && r.ms !== null ? `${(r.ms / 1000).toFixed(1)}s` : '-', 8)}` +
        `${w(r.ok && r.tools !== null && r.tools !== undefined ? r.tools : '-', 7)}` +
        `${w(procs ? (mine.length ? `${mine.length} × ${MB(rss)}` : '-') : '?', 14)}` +
        `${g.scopes.length > 2 ? `${g.scopes.length} scopes` : g.scopes.join(', ')}`,
    );
    if (!r.ok) console.log(`  ${w('', 22)}└─ ${r.error}`);
  }

  console.log('');
  if (procs) {
    console.log(`  running now  : ${liveCount} processes, ${MB(liveRss)} resident`);
    if (hubbable.length) {
      console.log(
        `  behind a hub : ${hubbable.join(', ')} — ${hubbableProcs} process(es) / ${MB(hubbableRss)} today,` +
          ` ${hubbable.length} regardless of how many sessions you open`,
      );
    }
  } else {
    console.log('  running now  : ps unavailable, skipped');
  }
  if (totalTools) console.log(`  tool definitions across all of them: ${totalTools}`);
  if (broken.length) {
    console.log(`\n  ${broken.length} server(s) do not start: ${broken.map((b) => b.name).join(', ')}`);
    console.log('  Fix or remove them. Behind a shared hub, one of these takes the rest down.');
  }
  const dupes = [...groups.values()].filter((g) => g.scopes.length > 1);
  if (dupes.length) {
    console.log(`\n  ${dupes.length} server(s) configured in more than one scope — a hub runs them once:`);
    for (const d of dupes) console.log(`    ${d.name}: ${d.scopes.length} scopes`);
  }
  console.log('\n  claw-mcp-hub migrate --dry-run   to see what folding these into one hub would do');
}

function portInUse(port) {
  // ponytail: a 200ms connect attempt beats parsing lsof output.
  const probe = spawnSync(process.execPath, ['-e', `
    const net = require('net');
    const s = net.connect(${port}, '127.0.0.1');
    s.setTimeout(200);
    s.on('connect', () => { console.log('busy'); s.destroy(); });
    s.on('timeout', () => { s.destroy(); });
    s.on('error', () => {});
  `], { encoding: 'utf8' });
  return (probe.stdout || '').includes('busy');
}

function which(bin) {
  const r = spawnSync('/bin/sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim().split('\n')[0] : null;
}

function writeRunSh(port, uvx) {
  const runSh = path.join(HUB_DIR, 'run.sh');
  fs.writeFileSync(runSh, `#!/bin/sh
# Generated by claw-mcp-hub. One process serves every MCP in servers.json.
exec ${uvx} --with 'mcp<2' mcp-proxy \\
  --port ${port} --host 127.0.0.1 \\
  --named-server-config "${path.join(HUB_DIR, 'servers.json')}"
`, { mode: 0o700 });
  fs.chmodSync(runSh, 0o700);
  return runSh;
}

function installAgent(runSh) {
  const log = path.join(HUB_DIR, 'hub.log');
  if (process.platform === 'darwin') {
    const plist = path.join(HOME, 'Library', 'LaunchAgents', 'com.claw.mcp-hub.plist');
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.claw.mcp-hub</string>
  <key>ProgramArguments</key><array><string>${runSh}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`);
    try {
      execFileSync('launchctl', ['unload', plist], { stdio: 'ignore' });
    } catch {}
    execFileSync('launchctl', ['load', plist]);
    return plist;
  }

  const unit = path.join(HOME, '.config', 'systemd', 'user', 'claw-mcp-hub.service');
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  fs.writeFileSync(unit, `[Unit]
Description=claw-mcp-hub

[Service]
ExecStart=${runSh}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`);
  execFileSync('systemctl', ['--user', 'daemon-reload']);
  execFileSync('systemctl', ['--user', 'enable', '--now', 'claw-mcp-hub.service']);
  return unit;
}

function removeAgent() {
  if (process.platform === 'darwin') {
    const plist = path.join(HOME, 'Library', 'LaunchAgents', 'com.claw.mcp-hub.plist');
    if (!fs.existsSync(plist)) return null;
    try {
      execFileSync('launchctl', ['unload', plist], { stdio: 'ignore' });
    } catch {}
    fs.rmSync(plist);
    return plist;
  }
  const unit = path.join(HOME, '.config', 'systemd', 'user', 'claw-mcp-hub.service');
  if (!fs.existsSync(unit)) return null;
  try {
    execFileSync('systemctl', ['--user', 'disable', '--now', 'claw-mcp-hub.service'], { stdio: 'ignore' });
  } catch {}
  fs.rmSync(unit);
  return unit;
}

const backups = () =>
  fs
    .readdirSync(HOME)
    .filter((f) => f.startsWith('.claude.json.claw-backup-'))
    .sort();

function migrate(opts) {
  const cfg = readJSON(CLAUDE_JSON);
  const entries = collect(cfg);
  const { rewrites: planned, hub, skipped } = plan(entries, opts);

  console.log(`claw-mcp-hub — ${CLAUDE_JSON}`);
  console.log(`  stdio servers found : ${entries.filter((e) => isStdio(e.server)).length}`);

  // One server that fails to start takes the whole hub down with it — mcp-proxy exits,
  // and every session loses every server. So a server has to prove it starts before it
  // is allowed in. First run can be slow: uvx/npx may be downloading the package.
  if (!opts.noPreflight) {
    for (const [hubName, server] of Object.entries(hub)) {
      process.stdout.write(`  check ${hubName} ... `);
      const r = probeStdio(server, opts.timeout);
      console.log(r.ok ? `starts ok (${(r.ms / 1000).toFixed(1)}s)` : `FAILED: ${r.error} — keeping it local`);
      if (!r.ok) delete hub[hubName];
    }
  }
  const rewrites = planned.filter((r) => hub[r.hubName]);
  for (const r of planned.filter((r) => !hub[r.hubName])) {
    skipped.push({ ...r, why: 'it does not start — in a shared hub it would take the others down' });
  }

  const sessions = new Set(rewrites.map((r) => r.scope)).size || 1;
  for (const r of rewrites) {
    console.log(`  move  ${r.scope === null ? '(global)' : r.scope} :: ${r.name} -> ${r.url}`);
  }
  for (const s of skipped) {
    const why = s.why || 'holds a browser/device — sharing it would make sessions fight';
    console.log(`  keep  ${s.scope === null ? '(global)' : s.scope} :: ${s.name} (${why})`);
  }
  for (const s of sharedConfigs(cfg)) {
    console.log(`  keep  ${s.path} :: ${s.names.join(', ')} (shared with your team — rewriting it would break collaborators)`);
  }
  const shared = Object.keys(hub).length;
  console.log(
    `  ${rewrites.length} entries across ${sessions} scope(s) -> ${shared} shared process(es) in 1 hub`,
  );
  console.log(
    `  per open session: ${rewrites.length} stdio processes -> 0 (the hub is started once, by the OS)`,
  );

  if (!rewrites.length) {
    console.log('nothing to migrate.');
    return;
  }
  if (opts.dryRun) {
    console.log('\ndry run — nothing written. Re-run without --dry-run to apply.');
    console.log('Quit Claude Code first: it writes ~/.claude.json too, and the last writer wins.');
    return;
  }

  const uvx = which('uvx');
  if (!uvx) {
    console.error('\nuvx not found. Install uv first: https://docs.astral.sh/uv/getting-started/installation/');
    process.exit(1);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${CLAUDE_JSON}.claw-backup-${stamp}`;
  fs.copyFileSync(CLAUDE_JSON, backup);

  fs.mkdirSync(HUB_DIR, { recursive: true, mode: 0o700 });
  const serversPath = path.join(HUB_DIR, 'servers.json');
  const existing = fs.existsSync(serversPath) ? readJSON(serversPath).mcpServers || {} : {};
  // servers.json carries the env of every MCP — API keys included. 0600, never in a repo.
  writeJSON(serversPath, { mcpServers: { ...existing, ...hub } }, 0o600);

  writeJSON(CLAUDE_JSON, applyRewrites(cfg, rewrites));
  const runSh = writeRunSh(opts.port, uvx);

  if (opts.noService) {
    console.log(`\nservice not installed (--no-service). Start the hub yourself:\n  ${runSh}`);
  } else if (portInUse(opts.port)) {
    console.log(`\n! port ${opts.port} is already listening — a hub looks to be running.`);
    console.log('  Config written; the service was NOT installed (two hubs on one port crash-loop).');
    console.log(`  Point the running hub at ${serversPath}, or re-run with --port <free port>.`);
  } else {
    const unit = installAgent(runSh);
    console.log(`\ninstalled ${unit}`);
  }
  console.log(`backup   ${backup}`);
  console.log('Restart open Claude Code sessions to pick up the new config.');
}

function revert() {
  const list = backups();
  if (!list.length) {
    console.error('no claw-mcp-hub backup found.');
    process.exit(1);
  }
  const newest = path.join(HOME, list[list.length - 1]);
  // Restore the MCP entries only. Claude Code has been writing its own state into this
  // file since the backup was taken; copying the whole file back would throw that away.
  const old = readJSON(newest);
  const cur = readJSON(CLAUDE_JSON);
  cur.mcpServers = old.mcpServers;
  for (const [projectPath, proj] of Object.entries(old.projects || {})) {
    if (cur.projects && cur.projects[projectPath] && proj.mcpServers) {
      cur.projects[projectPath].mcpServers = proj.mcpServers;
    }
  }
  writeJSON(CLAUDE_JSON, cur);
  const unit = removeAgent();
  console.log(`restored the MCP entries in ${CLAUDE_JSON} from ${newest}`);
  if (unit) console.log(`removed  ${unit}`);
  console.log(`left     ${path.join(HUB_DIR, 'servers.json')} (delete it yourself — it holds your API keys)`);
}

// Remove the entries doctor reports as dead. Backed up under its own name so `revert`
// still means "undo the migration".
function prune(opts) {
  const cfg = readJSON(CLAUDE_JSON);
  const entries = collect(cfg).filter((e) => isStdio(e.server));
  const verdict = new Map(); // config signature -> error or null

  const doomed = [];
  for (const e of entries) {
    const sig = JSON.stringify([e.server.command, e.server.args || [], e.server.env || {}]);
    if (!verdict.has(sig)) {
      process.stdout.write(`  check ${e.name} ... `);
      const r = probeStdio(e.server, opts.timeout);
      console.log(r.ok ? 'ok' : `FAIL: ${r.error}`);
      verdict.set(sig, r.ok ? null : r.error);
    }
    const err = verdict.get(sig);
    if (err) doomed.push({ ...e, error: err });
  }

  if (!doomed.length) return console.log('\nnothing to prune — everything starts.');
  console.log('');
  for (const d of doomed) {
    console.log(`  remove ${d.scope === null ? '(global)' : d.scope} :: ${d.name}`);
  }
  if (!opts.yes) {
    console.log(`\n${doomed.length} entries would be removed. Re-run with --yes to do it.`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${CLAUDE_JSON}.claw-prune-backup-${stamp}`;
  fs.copyFileSync(CLAUDE_JSON, backup);
  // Re-read at the last moment: Claude Code writes this file too.
  const fresh = readJSON(CLAUDE_JSON);
  for (const d of doomed) {
    const target = d.scope === null ? fresh.mcpServers : (fresh.projects[d.scope] || {}).mcpServers;
    if (target) delete target[d.name];
  }
  writeJSON(CLAUDE_JSON, fresh);
  console.log(`\nremoved ${doomed.length} dead entries`);
  console.log(`backup  ${backup}`);
}

const BUNDLES = () => path.join(HUB_DIR, 'bundles.json');
const SERVERS = () => path.join(HUB_DIR, 'servers.json');

// A bundle is a named subset of the hub's servers. Pointing a project at one is how you
// stop every project from loading every server — the hub already has them all running,
// so this costs nothing at runtime; it only decides what each session sees.
function bundle(argv, opts) {
  const hubServers = fs.existsSync(SERVERS()) ? Object.keys(readJSON(SERVERS()).mcpServers || {}) : [];
  const all = fs.existsSync(BUNDLES()) ? readJSON(BUNDLES()) : {};
  const [sub, name, arg] = argv;

  if (!sub || sub === 'list') {
    if (!hubServers.length) return console.log('no hub yet — run `claw-mcp-hub migrate` first.');
    console.log(`hub servers: ${hubServers.join(', ')}`);
    const names = Object.keys(all);
    if (!names.length) return console.log('no bundles yet — `claw-mcp-hub bundle set <name> a,b`');
    for (const n of names) console.log(`  ${n}: ${all[n].join(', ')}`);
    return;
  }

  if (sub === 'set') {
    if (!name || !arg) return usageError('bundle set <name> <server,server,...>');
    const wanted = arg.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = wanted.filter((s) => !hubServers.includes(s));
    if (unknown.length) return usageError(`not in the hub: ${unknown.join(', ')}\nhub has: ${hubServers.join(', ')}`);
    all[name] = wanted;
    fs.mkdirSync(HUB_DIR, { recursive: true });
    writeJSON(BUNDLES(), all);
    return console.log(`bundle ${name} = ${wanted.join(', ')}`);
  }

  if (sub === 'apply') {
    if (!name || !all[name]) return usageError(`unknown bundle: ${name || '(none)'}`);
    if (!arg) return usageError('bundle apply <name> <project-path|global>');
    const cfg = readJSON(CLAUDE_JSON);
    const target = arg === 'global' ? null : path.resolve(arg);
    if (target !== null && !(cfg.projects || {})[target]) {
      return usageError(`Claude Code has no project at ${target}`);
    }
    // Named differently from the migrate backup on purpose: `revert` means "undo the
    // migration", so applying a bundle must not become the thing revert rolls back to.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(CLAUDE_JSON, `${CLAUDE_JSON}.claw-bundle-backup-${stamp}`);

    const servers = {};
    for (const s of all[name]) servers[s] = { type: 'http', url: `http://127.0.0.1:${opts.port}/servers/${s}/mcp` };
    if (target === null) cfg.mcpServers = { ...servers };
    else cfg.projects[target].mcpServers = servers;
    writeJSON(CLAUDE_JSON, cfg);
    console.log(`${arg} now sees exactly: ${all[name].join(', ')}`);
    console.log('Restart that session to pick it up. `claw-mcp-hub revert` puts it back.');
    return;
  }

  usageError(`unknown bundle subcommand: ${sub}`);
}

function usageError(msg) {
  console.error(msg);
  process.exitCode = 1;
}

const USAGE = `claw-mcp-hub — run your stdio MCP servers once, not once per session.

  claw-mcp-hub doctor                       what your MCP servers cost you right now
  claw-mcp-hub prune [--yes]                remove the entries that no longer start
  claw-mcp-hub migrate [--dry-run] [--port N] [--exclude REGEX] [--no-service]
  claw-mcp-hub revert

  claw-mcp-hub bundle                       list the hub's servers and your bundles
  claw-mcp-hub bundle set <name> a,b        define a subset
  claw-mcp-hub bundle apply <name> <path>   that project sees only those (or: global)

  --dry-run        show the plan, write nothing
  --port N         hub port (default ${DEFAULT_PORT})
  --exclude REGEX  also keep servers whose name matches (repeatable)
  --no-service     write the config and run.sh, but don't install launchd/systemd
  --no-preflight   skip the "does this server actually start" check
  --timeout MS     how long a server gets to answer initialize (default 60000)

Quit Claude Code before migrating: it writes ~/.claude.json too.
`;

function main(argv) {
  const cmd = argv[0];
  const opts = {
    port: DEFAULT_PORT,
    dryRun: false,
    noService: false,
    noPreflight: false,
    timeout: 60000,
    exclude: [STATEFUL],
  };
  const positional = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) positional.push(a);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--no-service') opts.noService = true;
    else if (a === '--no-preflight') opts.noPreflight = true;
    else if (a === '--yes') opts.yes = true;
    else if (a === '--timeout') opts.timeout = Number(argv[++i]);
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--exclude') opts.exclude.push(new RegExp(argv[++i], 'i'));
    else {
      console.error(`unknown option: ${a}\n\n${USAGE}`);
      process.exit(1);
    }
  }
  if (cmd === 'migrate') migrate(opts);
  else if (cmd === 'doctor') doctor(opts);
  else if (cmd === 'prune') prune(opts);
  else if (cmd === 'bundle') bundle(positional, opts);
  else if (cmd === 'revert') revert();
  else {
    console.log(USAGE);
    process.exit(cmd ? 1 : 0);
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { collect, plan, applyRewrites, isStdio, sharedConfigs, probeStdio, STATEFUL };
