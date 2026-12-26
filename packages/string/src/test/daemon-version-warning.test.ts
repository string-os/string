import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { STRING_VERSION } from '../version.js';
import { assertIsolatedEnv } from './daemon-harness.js';
import { assert, section } from './runner.js';

const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
const nodeArgs = ['--import', 'tsx', cli];
const run = promisify(execFile);
// Other test files block this process with spawnSync: 8 s on an idle machine, over 15 s on a busy one.
const SLOW_MS = 90_000;

await section('older daemon — advisory only, at most once a day per CLI or MCP version mismatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'string-version-warning-'));
  const older = '0.1.9';
  let health = JSON.stringify({ ok: true, version: older });
  const unexpected: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    const route = `${req.method} ${req.url}`;
    switch (route) {
      case 'GET /health':
        res.end(health);
        break;
      case 'POST /agents':
        res.end('{}');
        break;
      case 'POST /exec':
        res.setHeader('Content-Type', 'text/event-stream');
        res.end('event: head\ndata: {"ok":true}\n\nevent: content\ndata: "re: /info\\nstub answer"\n\nevent: done\ndata: {}\n\n');
        break;
      case 'GET /events/stream':
        res.setHeader('Content-Type', 'text/event-stream');
        res.write('event: ready\ndata: {}\n\n');
        break;
      default:
        unexpected.push(route);
        res.writeHead(404).end();
    }
  });

  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback test port.');
    const env = { STRING_ROOT: root, STRING_PORT: String(address.port) };
    assertIsolatedEnv(env);
    const runCli = (...args: string[]) => run(process.execPath, [...nodeArgs, ...args], { env, timeout: SLOW_MS });
    const invokes = await Promise.all([
      runCli('--json', 'main', '/info'),
      runCli('--json', 'main', '/info'),
    ]);
    const warnings = invokes.map(result => result.stderr).filter(Boolean);
    assert(warnings.length === 1 && warnings[0].trim().split('\n').length === 1,
      'concurrent one-shot invocations emit one warning in total');
    assert(warnings[0]?.includes(`daemon ${older}`) && warnings[0].includes(STRING_VERSION)
      && warnings[0].includes('string --daemon stop'), 'warning names both versions and the stop command');
    assert(warnings[0]?.includes('every agent using it'), 'warning states the effect of stopping a shared daemon');
    assert(invokes.every(result => JSON.parse(result.stdout).content === 'stub answer'),
      'one-shot JSON output is unchanged');

    const transport = new StdioClientTransport({
      command: process.execPath, args: [...nodeArgs, '--mcp'], env, stderr: 'pipe',
    });
    let mcpStderr = '';
    transport.stderr!.on('data', chunk => { mcpStderr += String(chunk); });
    const mcp = new Client({ name: 'string-test', version: '1.0.0' });
    const mcpErrors: Error[] = [];
    mcp.onerror = error => mcpErrors.push(error);
    try {
      await mcp.connect(transport, { timeout: SLOW_MS });
      const result = await mcp.callTool({ name: 'string', arguments: { topic: 'main', cmd: '/info' } });
      assert(JSON.stringify(result).includes('stub answer') && mcpErrors.length === 0,
        'stdio MCP initializes and calls a tool with clean protocol output');
    } finally {
      await mcp.close();
    }
    assert(mcpStderr.trim().split('\n').length === 1 && mcpStderr.includes('string --daemon stop'),
      'stdio MCP emits its own warning on stderr');

    const reused = await runCli('--daemon', 'start');
    assert(reused.stderr === '' && reused.stdout.includes('already running'),
      'later CLI calls reuse the daemon without another warning');

    const marker = join(root, 'daemon-version-warnings', `cli-${address.port}-${STRING_VERSION}-${older}`);
    const twentyThreeHoursAgo = new Date(Date.now() - 23 * 60 * 60 * 1000);
    utimesSync(marker, twentyThreeHoursAgo, twentyThreeHoursAgo);
    assert((await runCli('--json', 'main', '/info')).stderr === '', 'a warning less than 24 hours old stays quiet');

    const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(marker, twentyFiveHoursAgo, twentyFiveHoursAgo);
    const resumed = await Promise.all([runCli('--json', 'main', '/info'), runCli('--json', 'main', '/info')]);
    assert(resumed.filter(result => result.stderr.includes('string --daemon stop')).length === 1,
      'concurrent CLI calls renew an expired warning only once');
    assert((await runCli('--json', 'main', '/info')).stderr === '', 'the renewed warning is suppressed again');

    const [major, minor, patch] = STRING_VERSION.split('.').map(Number);
    const quietVersions = [undefined, 1, `legacy\n${older}`, STRING_VERSION, `${major}.${minor}.${patch + 1000}`];
    for (const version of quietVersions) {
      health = JSON.stringify({ ok: true, version });
      const result = await runCli('--json', 'main', '/info');
      assert(result.stderr === '' && JSON.parse(result.stdout).content === 'stub answer',
        `ordinary command succeeds quietly for reported version ${JSON.stringify(version)}`);
    }
    health = 'OK';
    const legacy = await runCli('--json', 'main', '/info');
    assert(legacy.stderr === '' && JSON.parse(legacy.stdout).content === 'stub answer',
      'a legacy non-JSON health response is still considered live');
    assert(unexpected.length === 0, 'no client requests shutdown or an unexpected route');
  } finally {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    rmSync(root, { recursive: true, force: true });
  }
});
