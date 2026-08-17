'use strict';
// Self-check: node test.js
// Runs against a fixture HOME in a temp dir — never touches the real config or launchctl.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { collect, plan, probeStdio } = require('./index.js');

// Two fake stdio MCP servers: one answers initialize, one dies on startup.
const ANSWERS = `let b = '';
process.stdin.on('data', (d) => {
  b += d;
  let i;
  while ((i = b.indexOf('\\n')) >= 0) {
    const line = b.slice(0, i); b = b.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') say({ id: m.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } });
    else if (m.method === 'tools/list') say({ id: m.id, result: { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] } });
  }
});
function say(o) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n'); }`;
const DIES = `console.error('ImportError: boom'); process.exit(1)`;
const node = process.execPath;

const probed = probeStdio({ command: node, args: ['-e', ANSWERS] }, 10000);
assert.strictEqual(probed.ok, true);
assert.strictEqual(probed.tools, 1, 'tools/list is asked for and counted');
assert.ok(probed.ms >= 0);
assert.match(probeStdio({ command: node, args: ['-e', DIES] }, 10000).error, /ImportError/);
assert.match(probeStdio({ command: 'definitely-not-a-real-binary', args: [] }, 10000).error, /not found/);

const good = { type: 'stdio', command: node, args: ['-e', ANSWERS], env: { K: 'v' } };
const goodV2 = { type: 'stdio', command: node, args: ['-e', ANSWERS, 'v2'] };
const fixture = {
  mcpServers: {
    obsidian: good,
    context7: { type: 'http', url: 'https://mcp.context7.com/mcp' },
    // name matches the stateful pattern, so it is never migrated; not a real binary, so
    // the test never launches a browser
    playwright: { type: 'stdio', command: 'playwright-mcp-not-installed', args: [] },
    broken: { type: 'stdio', command: node, args: ['-e', DIES] },
  },
  projects: {
    '/a': { mcpServers: { obsidian: good } },
    '/b': { mcpServers: { obsidian: goodV2 } },
    '/c': { mcpServers: {} },
  },
};

const { rewrites, hub, skipped } = plan(collect(fixture), { port: 9101 });

// http servers are left alone, browser-holding ones are kept local
assert.deepStrictEqual(skipped.map((s) => s.name), ['playwright']);
assert.ok(!rewrites.some((r) => r.name === 'context7'));

// identical configs collapse to one hub process; a different config gets its own name
assert.deepStrictEqual(Object.keys(hub).sort(), ['broken', 'obsidian', 'obsidian-2']);
assert.strictEqual(rewrites.find((r) => r.scope === '/a').hubName, 'obsidian');
assert.strictEqual(rewrites.find((r) => r.scope === '/b').hubName, 'obsidian-2');
assert.strictEqual(
  rewrites.find((r) => r.scope === null && r.name === 'obsidian').url,
  'http://127.0.0.1:9101/servers/obsidian/mcp',
);

// --dry-run writes nothing
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claw-hub-test-'));
const cfgPath = path.join(home, '.claude.json');
fs.writeFileSync(cfgPath, JSON.stringify(fixture));
const before = fs.readFileSync(cfgPath, 'utf8');
const run = (...args) =>
  execFileSync(node, [path.join(__dirname, 'index.js'), ...args], {
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const dry = run('migrate', '--dry-run');
assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), before);
assert.ok(dry.includes('dry run'));
assert.strictEqual(fs.existsSync(path.join(home, '.mcp-hub')), false);

// a server that can't start must not be let into the hub: it would take the others down
assert.match(dry, /check broken \.\.\. FAILED/);
assert.match(dry, /keep {2}\(global\) :: broken \(it does not start/);
assert.match(dry, /check obsidian \.\.\. starts ok/);
assert.ok(dry.includes('3 entries'), dry);

// doctor is read-only and names the real cause of a failure
const doc = run('doctor');
assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), before, 'doctor writes nothing');
assert.match(doc, /broken\s+FAIL/);
assert.match(doc, /ImportError: boom/);
assert.match(doc, /obsidian\s+ok/);
assert.match(doc, /configured in more than one scope/);

// migrate -> revert round trip. --no-service keeps launchd/systemd out of the test.
run('migrate', '--no-service');
const migrated = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
assert.deepStrictEqual(migrated.mcpServers.obsidian, {
  type: 'http',
  url: 'http://127.0.0.1:9101/servers/obsidian/mcp',
});
assert.deepStrictEqual(migrated.mcpServers.playwright, fixture.mcpServers.playwright);
assert.deepStrictEqual(migrated.mcpServers.context7, fixture.mcpServers.context7);
assert.deepStrictEqual(migrated.mcpServers.broken, fixture.mcpServers.broken);

const serversPath = path.join(home, '.mcp-hub', 'servers.json');
const hubCfg = JSON.parse(fs.readFileSync(serversPath, 'utf8')).mcpServers;
assert.strictEqual(fs.statSync(serversPath).mode & 0o777, 0o600, 'servers.json holds API keys');
assert.strictEqual(hubCfg.obsidian.env.K, 'v');
assert.ok(!hubCfg.broken, 'a server that fails preflight never reaches the hub config');
assert.ok(fs.readFileSync(path.join(home, '.mcp-hub', 'run.sh'), 'utf8').includes('--port 9101'));

// prune removes only what fails, and only when told to
const beforePrune = fs.readFileSync(cfgPath, 'utf8');
assert.match(run('prune'), /Re-run with --yes/);
assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), beforePrune, 'prune without --yes writes nothing');
run('prune', '--yes');
const pruned = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
assert.ok(!pruned.mcpServers.broken, 'the dead entry is gone');
assert.ok(pruned.mcpServers.context7, 'http servers are untouched');
assert.ok(pruned.mcpServers.obsidian, 'working servers stay');
assert.strictEqual(fs.readdirSync(home).filter((f) => f.includes('.claw-backup-')).length, 1);

// bundles: a named subset of the hub, applied to one project
assert.match(run('bundle'), /hub servers: obsidian/);
run('bundle', 'set', 'minimal', 'obsidian');
assert.match(run('bundle'), /minimal: obsidian/);
assert.throws(
  () => run('bundle', 'set', 'bad', 'nope'),
  /not in the hub/,
  'a bundle can only name servers the hub actually has',
);
run('bundle', 'apply', 'minimal', '/a');
const bundled = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
assert.deepStrictEqual(Object.keys(bundled.projects['/a'].mcpServers), ['obsidian']);
assert.strictEqual(bundled.projects['/a'].mcpServers.obsidian.type, 'http');
// applying a bundle must not become what `revert` rolls back to
assert.strictEqual(fs.readdirSync(home).filter((f) => f.includes('.claw-backup-')).length, 1);

// Claude Code keeps writing this file after the migration; revert must not undo that.
const after = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
after.numStartups = 999;
fs.writeFileSync(cfgPath, JSON.stringify(after));

run('revert');
const reverted = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
assert.deepStrictEqual(reverted.mcpServers, fixture.mcpServers);
assert.deepStrictEqual(reverted.projects['/b'].mcpServers, fixture.projects['/b'].mcpServers);
assert.strictEqual(reverted.numStartups, 999, 'unrelated state survives revert');

fs.rmSync(home, { recursive: true, force: true });

console.log('ok');
