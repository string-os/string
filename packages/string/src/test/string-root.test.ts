/**
 * STRING_ROOT hermetic-isolation test.
 *
 * The incident this guards against: a throwaway daemon/CLI that isolated only
 * STRING_DATA_DIR (a daemon-only var) still wrote the client `currentAgent` to
 * the GLOBAL ~/.string/config.json and registered a stray agent into the global
 * registry — because config/home resolution is independent of STRING_DATA_DIR.
 *
 * STRING_ROOT is the single isolation switch: setting ONLY STRING_ROOT (no
 * STRING_DATA_DIR, no STRING_CONFIG) must relocate config, the daemon registry,
 * and agent homes under that root — and the daemon must NOT scavenge the real
 * ~/.string/agents tree.
 */
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import * as client from '@string-os/client';
import { assert, section } from './runner.js';
import { cli, freePort, runCli, sandbox, startDaemon } from './daemon-harness.js';
import { tempDir } from './isolate.js';

function postText(port: number, token: string, text: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: `/webhook/${token}`, method: 'POST', agent: false,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(text) },
    }, res => { res.on('data', () => {}); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.on('error', reject);
    req.write(text); req.end();
  });
}

await section('STRING_ROOT — one switch isolates config + registry + homes from ~/.string', async () => {
  // Neither STRING_DATA_DIR nor STRING_CONFIG: STRING_ROOT alone must be enough.
  const env = sandbox({ STRING_DATA_DIR: undefined, STRING_CONFIG: undefined });
  const root = env.base.STRING_ROOT = path.join(env.root, 'custom');
  const outside = path.join(env.root, '.string', 'agents', 'outsider');
  fs.mkdirSync(outside, { recursive: true });
  // Recovery is on, to prove that it looks under STRING_ROOT only.
  const daemon = await startDaemon(env, { STRING_NO_AGENT_RECOVERY: '0' });
  const { port } = env;
  try {
    assert(await client.ping(port), 'daemon up under STRING_ROOT');

    // Register + select an agent WITHOUT --home, so its home is derived.
    assert(runCli(env, ['agent', 'add', 'rooted']).code === 0, 'agent add ok');
    assert(runCli(env, ['agent', 'use', 'rooted']).code === 0, 'agent use ok');

    // 1. Client config landed under the root, not global ~/.string/config.json.
    const configFile = path.join(root, 'config.json');
    assert(fs.existsSync(configFile), 'config.json created under STRING_ROOT');
    assert(JSON.parse(fs.readFileSync(configFile, 'utf-8')).currentAgent === 'rooted',
      'currentAgent written under the root, not global');

    // 2. Daemon registry landed under <root>/daemon, with the derived home under <root>/agents.
    const agentsJson = path.join(root, 'daemon', 'agents.json');
    assert(fs.existsSync(agentsJson), 'agents.json created under STRING_ROOT/daemon');
    const registry: Array<{ id: string; home: string; webhookToken?: string }> = JSON.parse(fs.readFileSync(agentsJson, 'utf-8'));
    const rooted = registry.find(a => a.id === 'rooted');
    assert(!!rooted, 'agent registered under the isolated registry');
    assert(rooted!.home === path.join(root, 'agents', 'rooted'), 'derived home is under STRING_ROOT/agents');

    // 3. The daemon did NOT scavenge the real ~/.string/agents tree (blast-radius
    //    containment — recovery is enabled here, yet no real crew agent appears).
    const listed = await client.listAgents(port);
    assert(!listed.some(a => a.id === 'outsider'), 'no agent adopted from HOME/.string under STRING_ROOT');

    // 4. A webhook event lands under the isolated home, nowhere global.
    //    The token is minted lazily by `webhook show`, then persisted to the
    //    (isolated) registry — re-read it from there.
    assert(runCli(env, ['event', 'webhook', 'show']).code === 0, 'webhook show ok');
    const token = (JSON.parse(fs.readFileSync(agentsJson, 'utf-8')) as Array<{ id: string; webhookToken?: string }>)
      .find(a => a.id === 'rooted')?.webhookToken;
    assert(!!token, 'webhook token minted into the isolated registry');
    const status = await postText(port, token!, 'isolated event');
    assert(status === 202, 'webhook accepted');
    const eventsDir = path.join(root, 'agents', 'rooted', 'events');
    assert(fs.existsSync(eventsDir) && fs.readdirSync(eventsDir).some(f => f.endsWith('.json')),
      'event persisted under the isolated agent home');
    assert(fs.readdirSync(path.join(env.root, '.string'), { recursive: true }).length === 2, 'nothing written to HOME/.string');
  } finally {
    daemon.stop();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

await section('test harness — a test process cannot reach the real ~/.string', async () => {
  const env = sandbox();
  const refused = (extra: NodeJS.ProcessEnv, from = env): boolean => {
    try {
      cli(from, [], extra);
      return false;
    } catch {
      return true;
    }
  };
  const account = os.userInfo().homedir;
  const link = path.join(env.root, 'link');
  fs.symlinkSync(account, link);
  try {
    const own = ['PATH', 'HOME'];
    assert(Object.keys(cli(env, []).env).every(k => own.includes(k) || k.startsWith('STRING_')), 'only PATH comes from outside');
    assert(!refused({}), 'a new sandbox is accepted');
    assert(refused({}, { ...env, root: path.join(account, '.string', 'tmp') }), 'a sandbox inside the real ~/.string is refused');
    for (const name of ['HOME', 'STRING_ROOT', 'STRING_DATA_DIR', 'STRING_CONFIG', 'STRING_HOME', 'STRING_PROJECT_DIR']) {
      assert(refused({ [name]: account }) && refused({ [name]: link }), `${name} outside the sandbox is refused, also through a symlink`);
    }
    assert(refused({ HOME: undefined }), 'a missing HOME is refused');
    assert(!refused({ STRING_DATA_DIR: 'daemon' }), 'a relative path counts from the sandbox');
    assert(refused({ STRING_DATA_DIR: '../daemon' }) && refused({ STRING_DATA_DIR: 'link' }), 'and is refused if it leads out');
    for (const port of [undefined, '', ' ', '0', 'x', '70000', '3923', ' 3923 ']) {
      assert(refused({ STRING_PORT: port }), `STRING_PORT=${JSON.stringify(port)} is refused`);
    }
    const tmp = process.env.TMPDIR;
    for (const from of [account, link]) {
      let message = '';
      process.env.TMPDIR = path.join(from, '.string', 'no-such-directory');
      try {
        tempDir('x-');
      } catch (e) {
        message = (e as Error).message;
      } finally {
        if (tmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = tmp;
      }
      assert(message.includes('lies in the real'), 'a TMPDIR in the real ~/.string is refused before anything is created');
    }
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

await section('test harness — a daemon that the CLI starts itself stays in the sandbox', async () => {
  const env = sandbox();
  const port = await freePort();
  env.base.STRING_PORT = String(port);
  fs.mkdirSync(path.join(env.root, '.string', 'agents', 'ghost'), { recursive: true });
  // The port was free a moment ago, but only this label proves that the daemon there is ours.
  const label = path.basename(env.root);
  fs.mkdirSync(env.dataDir);
  fs.writeFileSync(path.join(env.dataDir, 'daemon.json'), JSON.stringify({ instance_label: label, role: 'test' }));
  const ours = async (): Promise<boolean> =>
    (await client.describe(port).catch(() => null))?.instance?.instance_label === label;
  try {
    const start = runCli(env, ['--daemon', 'start']);
    const started = start.code === 0 && await ours();
    assert(started, `the CLI starts a daemon from the sandbox directory. stderr: ${start.stderr}`);
    if (started) {
      assert(runCli(env, ['agent', 'add', 'auto']).code === 0, 'agent add ok');
      const agents = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'agents.json'), 'utf-8')) as Array<{ id: string; home: string }>;
      assert(agents.some(a => a.id === 'auto') && !agents.some(a => a.id === 'ghost'), 'it uses the sandbox registry and inherits the recovery setting');
      assert(agents.every(a => a.home === path.join(env.root, '.string', 'agents', a.id)), 'and the sandbox agent homes');
    }
  } finally {
    if (await ours()) runCli(env, ['--daemon', 'stop']);
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
