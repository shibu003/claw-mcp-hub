'use strict';
// Self-check: node test.js
// Runs against a fixture HOME in a temp dir — never touches the real config or launchctl.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { collect, plan } = require('./index.js');

const fixture = {
  mcpServers: {
    obsidian: { type: 'stdio', command: 'uvx', args: ['mcp-obsidian'], env: { K: 'v' } },
    context7: { type: 'http', url: 'https://mcp.context7.com/mcp' },
    playwright: { type: 'stdio', command: 'npx', args: ['@playwright/mcp@latest'] },
  },
  projects: {
    '/a': { mcpServers: { obsidian: { type: 'stdio', command: 'uvx', args: ['mcp-obsidian'], env: { K: 'v' } } } },
    '/b': { mcpServers: { obsidian: { type: 'stdio', command: 'uvx', args: ['mcp-obsidian@2'] } } },
    '/c': { mcpServers: {} },
  },
};

const { rewrites, hub, skipped } = plan(collect(fixture), { port: 9101 });

// http servers are left alone, browser-holding ones are kept local
assert.deepStrictEqual(skipped.map((s) => s.name), ['playwright']);
assert.ok(!rewrites.some((r) => r.name === 'context7'));

// identical configs collapse to one hub process; a different config gets its own name
assert.deepStrictEqual(Object.keys(hub).sort(), ['obsidian', 'obsidian-2']);
assert.strictEqual(rewrites.length, 3);
assert.strictEqual(rewrites.find((r) => r.scope === '/a').hubName, 'obsidian');
assert.strictEqual(rewrites.find((r) => r.scope === '/b').hubName, 'obsidian-2');
assert.strictEqual(
  rewrites.find((r) => r.scope === null).url,
  'http://127.0.0.1:9101/servers/obsidian/mcp',
);

// --dry-run writes nothing
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claw-hub-test-'));
const cfgPath = path.join(home, '.claude.json');
fs.writeFileSync(cfgPath, JSON.stringify(fixture));
const before = fs.readFileSync(cfgPath, 'utf8');
const out = execFileSync(process.execPath, [path.join(__dirname, 'index.js'), 'migrate', '--dry-run'], {
  env: { ...process.env, HOME: home },
  encoding: 'utf8',
});
assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), before);
assert.ok(out.includes('dry run'));
assert.ok(out.includes('3 entries'));
assert.strictEqual(fs.existsSync(path.join(home, '.mcp-hub')), false);

// migrate -> revert round trip. --no-service keeps launchd/systemd out of the test.
const run = (...args) =>
  execFileSync(process.execPath, [path.join(__dirname, 'index.js'), ...args], {
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
  });

run('migrate', '--no-service');
const migrated = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
assert.deepStrictEqual(migrated.mcpServers.obsidian, {
  type: 'http',
  url: 'http://127.0.0.1:9101/servers/obsidian/mcp',
});
assert.deepStrictEqual(migrated.mcpServers.playwright, fixture.mcpServers.playwright);
assert.deepStrictEqual(migrated.mcpServers.context7, fixture.mcpServers.context7);

const serversPath = path.join(home, '.mcp-hub', 'servers.json');
assert.strictEqual(fs.statSync(serversPath).mode & 0o777, 0o600, 'servers.json holds API keys');
assert.strictEqual(JSON.parse(fs.readFileSync(serversPath, 'utf8')).mcpServers.obsidian.env.K, 'v');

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
