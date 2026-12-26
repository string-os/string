/**
 * Web pages must not reach the daemon: it has no login, and a page in the user's
 * browser can call 127.0.0.1. Local clients must keep working.
 */
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { assert, section } from './runner.js';
import { startDaemon, HARNESS_PLACEHOLDER_PORT } from './daemon-harness.js';

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }

function call(port: number, method: string, target: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    // A connection of its own: the suite can stall longer than the daemon keeps an idle one open.
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

await section('request guard — web pages are refused, local clients are not', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'string-guard-'));
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(inherited)) if (key.startsWith('STRING_')) delete inherited[key];
  const env = {
    port: HARNESS_PLACEHOLDER_PORT,
    base: {
      ...inherited,
      STRING_DATA_DIR: path.join(root, 'daemon'),
      STRING_CONFIG: path.join(root, 'config.json'),
      STRING_NO_AGENT_RECOVERY: '1',
      STRING_LOG: '0',
    } as NodeJS.ProcessEnv,
  };
  const daemon = await startDaemon(env);
  try {
    const json = { 'Content-Type': 'application/json' };
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const made = await call(env.port, 'POST', '/agents', json, JSON.stringify({ agent_id: 'a', home }));
    assert(made.status === 200, 'a local client registers an agent');

    const marker = path.join(root, 'ran');
    const exec = JSON.stringify({ topic: 'main', cmd: `/exec touch ${marker}` });
    const asAgent = { ...json, 'X-Agent-Id': 'a' };
    const page = 'https://unrelated.example';
    const refusedHeaders: [string, Record<string, string>][] = [
      ['a foreign Origin', { Origin: page }],
      ['an opaque Origin', { Origin: 'null' }],
      ['an Origin on another local port', { Origin: 'http://localhost:5173' }],
      ['the daemon\'s own Origin', { Origin: `http://127.0.0.1:${env.port}` }],
      ['a cross-site browser request without Origin', { 'Sec-Fetch-Site': 'cross-site' }],
      ['a same-site browser request without Origin', { 'Sec-Fetch-Site': 'same-site' }],
      ['a foreign Host (DNS rebinding)', { Host: `rebind.example:${env.port}` }],
      ['a Host that only starts like a loopback name', { Host: '127.0.0.1.rebind.example' }],
    ];
    for (const [what, headers] of refusedHeaders) {
      const r = await call(env.port, 'POST', '/exec', { ...asAgent, ...headers }, exec);
      assert(r.status === 403, `/exec refuses ${what}`);
      assert(r.headers['access-control-allow-origin'] === undefined, `no CORS header for ${what}`);
    }
    assert(!fs.existsSync(marker), 'no refused command ran');

    const routes: [string, string][] = [
      ['GET', '/agents'], ['POST', '/agents'], ['DELETE', '/agents/a'], ['GET', '/agents/a/webhook'],
      ['GET', '/sessions'], ['POST', '/mcp'], ['GET', '/events/stream'], ['GET', '/capabilities'],
      ['GET', '/fs/x'], ['POST', '/shutdown'], ['GET', '/describe'], ['GET', '/health'], ['OPTIONS', '/exec'],
    ];
    for (const [method, target] of routes) {
      const r = await call(env.port, method, target, { Origin: page });
      assert(r.status === 403, `${method} ${target} refuses a web page`);
    }

    const webhook = JSON.parse((await call(env.port, 'GET', '/agents/a/webhook')).body) as { webhook_url?: string; url?: string };
    const hook = new URL((webhook.webhook_url ?? webhook.url)!).pathname;
    assert((await call(env.port, 'POST', hook, { 'Content-Type': 'text/plain', Host: 'forwarder.example' }, 'hi')).status < 300,
      'a webhook call through a forwarder with another Host is accepted');
    assert((await call(env.port, 'POST', hook, { 'Content-Type': 'text/plain', Origin: page }, 'hi')).status === 403,
      'a webhook call from a web page is refused');
    assert((await call(env.port, 'POST', '/webhook/../exec', { ...asAgent, Host: 'rebind.example' }, exec)).status === 403,
      'a path that only passes through /webhook/ keeps the Host check');
    assert((await call(env.port, 'GET', '//')).status === 403, 'an unreadable path is refused');

    for (const host of [`127.0.0.1:${env.port}`, `localhost:${env.port}`, 'LOCALHOST', '[::1]:3923']) {
      assert((await call(env.port, 'GET', '/agents', { Host: host })).status === 200, `Host ${host} is accepted`);
    }
    assert((await call(env.port, 'GET', '/health', { 'Sec-Fetch-Site': 'none' })).status === 200,
      'an address the user typed into the browser is answered on /health');
    assert((await call(env.port, 'GET', '/agents/a/webhook', { 'Sec-Fetch-Site': 'none' })).status === 403,
      'a typed address that redirects to a route with an effect is refused');
    const link = await call(env.port, 'GET', '/fs/a?cap=wrong', { 'Sec-Fetch-Site': 'none' });
    assert(!link.body.includes('from browsers'), 'a presigned /fs link opened in the browser reaches its own token check');
    const viaFetch = await fetch(`http://127.0.0.1:${env.port}/exec`, { method: 'POST', headers: asAgent, body: exec });
    await viaFetch.text();
    assert(viaFetch.status === 200 && fs.existsSync(marker), "Node's fetch, as local clients use it, still runs a command");
  } finally {
    daemon.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
