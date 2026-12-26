/** The log (STRING_LOG=1) must not hold secrets, and only its owner may read it. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assert, section } from './runner.js';
import { call, startDaemon, HARNESS_PLACEHOLDER_PORT } from './daemon-harness.js';
import { createLogger } from '../logger.js';

const mode = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);

async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !ready(); i++) await new Promise((r) => setTimeout(r, 50));
}

await section('log — webhook tokens stay out of it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'string-log-'));
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(inherited)) if (key.startsWith('STRING_')) delete inherited[key];
  const env = {
    port: HARNESS_PLACEHOLDER_PORT,
    base: {
      ...inherited,
      HOME: root,
      STRING_DATA_DIR: path.join(root, 'daemon'),
      STRING_CONFIG: path.join(root, 'config.json'),
      STRING_NO_AGENT_RECOVERY: '1',
      STRING_LOG: '1',
    } as NodeJS.ProcessEnv,
  };
  const daemon = await startDaemon(env);
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const json = { 'Content-Type': 'application/json' };
    const asAgent = { ...json, 'X-Agent-Id': 'a' };
    await call(env.port, 'POST', '/agents', json, JSON.stringify({ agent_id: 'a', home }));
    const { webhook_url: url } = JSON.parse((await call(env.port, 'GET', '/agents/a/webhook')).body) as { webhook_url: string };
    const hook = new URL(url).pathname;
    const token = hook.slice('/webhook/'.length);
    assert(token.length > 10, 'the test holds a real token');

    assert((await call(env.port, 'POST', hook, {}, 'hi')).status === 202, 'the webhook still delivers');
    await call(env.port, 'GET', hook);           // wrong method
    await call(env.port, 'POST', `/x${hook}`);   // wrong prefix
    await call(env.port, 'POST', `/${hook}`);    // doubled slash
    await call(env.port, 'POST', `/%77ebhook/${token}`);
    for (const known of ['agents', 'sessions', 'events', 'capabilities', 'fs', 'exec', 'mcp', 'health']) {
      await call(env.port, 'GET', `/${known}${hook}`);   // a known route in front of it
    }
    assert((await call(env.port, 'POST', `/webhook\\${token}`, {}, 'hi')).status === 202,
      'a backslash reaches the webhook route too');

    const exec = (topic: string, cmd: string) => call(env.port, 'POST', '/exec', asAgent, JSON.stringify({ topic, cmd }));
    await exec('main', '/set $API_KEY = "hush-set"');
    await exec('main', `/exec echo hush-exec ${url}`);
    await exec('bash:t', 'echo hush-shell');
    await exec('/set $API_KEY = "hush-topic"', 'main');
    await call(env.port, 'POST', '/mcp', asAgent, 'hush-mcp');
    await call(env.port, 'GET', '/health');

    const file = path.join(root, 'daemon', 'logs', 'stringd.log');
    const read = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '');
    await until(() => read().includes('path=/health'));
    const text = read();
    assert(text.includes('path=/health'), 'requests are logged');
    assert(text.includes('path=/webhook/:token'), 'a webhook call is logged without its token');
    assert(text.includes('webhook.event agentId=a'), 'the log still says which agent got the event');
    assert(!text.includes(token), 'the token is nowhere in the log');
    assert(/ exec agentId=a topic=main cmd=\/set /.test(text) && text.includes('topic=bash:t cmd=<text>'),
      'the log names the command that ran');
    assert(text.includes("reason=\"invalid topic\"") && text.includes('mcp.transport'), 'both failed calls are logged');
    assert(/mcp\.transport agentId=a error=SyntaxError at="/.test(text), 'an exception is logged by kind and place');
    const leaked = text.split('\n').filter((line) => line.includes('hush-'));
    assert(leaked.length === 0, `no command text or request body is in the log ${leaked[0] ?? ''}`);
    assert(mode(file) === '600', `the log is readable by its owner only (${mode(file)})`);
    assert(mode(path.dirname(file)) === '700', 'so is its folder');
  } finally {
    daemon.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await section('log — files from an older version are tightened, rotation keeps the mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'string-log-'));
  const file = path.join(dir, 'stringd.log');
  try {
    for (const f of [file, `${file}.1`]) { fs.writeFileSync(f, 'old\n'); fs.chmodSync(f, 0o664); }
    const log = createLogger({ enabled: true, dir, maxSize: 1, stdout: false });
    assert(mode(file) === '600' && mode(`${file}.1`) === '600', 'both old files are tightened at start');
    log.info('one');
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf-8').includes('one'));
    assert(fs.readFileSync(`${file}.1`, 'utf-8') === 'old\n', 'the log rotated');
    assert(mode(file) === '600' && mode(`${file}.1`) === '600', 'new and rotated file keep the mode');
    log.close();

    const lines: string[] = [];
    const print = console.error;
    console.error = (line: string) => { lines.push(line); };
    try {
      const taken = path.join(dir, 'taken');
      fs.mkdirSync(path.join(taken, 'stringd.log'), { recursive: true });   // cannot be opened as a file
      createLogger({ enabled: true, dir: taken, stdout: false }).info('one');
      assert(lines.length === 1 && lines[0].includes('logging is off'), 'a log that cannot be opened is reported once');

      const full = path.join(dir, 'full');
      const rotating = createLogger({ enabled: true, dir: full, maxSize: 1, stdout: false });
      rotating.info('one');
      const target = path.join(full, 'stringd.log');
      await until(() => fs.readFileSync(target, 'utf-8').includes('one'));
      fs.mkdirSync(`${target}.1`);                                         // the backup cannot be written
      rotating.info('two');
      rotating.info('three');
      assert(lines.length === 2 && lines[1].includes('logging is off'), 'a failed rotation turns the log off, reported once');
      assert(!fs.readFileSync(target, 'utf-8').includes('three'), 'and nothing more is written');
    } finally {
      console.error = print;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
