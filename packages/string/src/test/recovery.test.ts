/**
 * Tests for disk-first agent recovery and its off-switch.
 *
 * By default a starting daemon adopts every agent home under
 * ~/.string/agents (registry self-heal). STRING_NO_AGENT_RECOVERY=1 must
 * skip that: a dev/test daemon on a shared machine starts with an empty
 * registry instead of becoming an /exec path into every agent home on the
 * box. HOME is faked per test so neither case depends on the host machine.
 */
import fs from 'fs';
import path from 'path';
import * as client from '@string-os/client';
import { assert, section } from './runner.js';
import { sandbox, startDaemon, type Sandbox } from './daemon-harness.js';

function plantAgentHome(env: Sandbox, id: string): void {
  fs.mkdirSync(path.join(env.root, '.string', 'agents', id), { recursive: true });
}

await section('recovery — default: daemon adopts agent homes under ~/.string/agents', async () => {
  const env = sandbox({ STRING_NO_AGENT_RECOVERY: '0' });
  plantAgentHome(env, 'ghost');
  const daemon = await startDaemon(env);
  try {
    const agents = await client.listAgents(env.port);
    assert(agents.some(a => a.id === 'ghost'), 'ghost agent recovered from disk');
  } finally {
    daemon.stop();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

await section('recovery — STRING_NO_AGENT_RECOVERY=1 starts with an empty registry', async () => {
  const env = sandbox({ STRING_NO_AGENT_RECOVERY: '1' });
  plantAgentHome(env, 'ghost');
  const daemon = await startDaemon(env);
  try {
    const agents = await client.listAgents(env.port);
    assert(agents.length === 0, 'no agents adopted from disk');

    // The flag only disables adoption — explicit registration still works.
    await client.ensureAgent(env.port, { id: 'explicit' });
    const after = await client.listAgents(env.port);
    assert(after.some(a => a.id === 'explicit'), 'explicit registration unaffected');
    assert(!after.some(a => a.id === 'ghost'), 'ghost stays unregistered');
  } finally {
    daemon.stop();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
