/**
 * Shared test harness for starting a String daemon or CLI. Tests start them in no other way.
 *
 * Three problems this centralizes (previously copy-pasted, subtly, into several test files):
 *
 *  1. PORT COLLISION (#91). Each file picked a random port in a shared range, so across the suite's
 *     many daemon sections — and daemons leaked by a failed teardown — two sections could collide on
 *     a port, and a blind readiness `ping` then SUCCEEDED against a FOREIGN daemon (wrong data dir /
 *     wrong agents), tripping asserts intermittently. This fixes it on two axes:
 *       - the port is a kernel-confirmed FREE port (`listen(0)` on a throwaway socket, then closed),
 *         so a fresh one is almost never already taken; and
 *       - readiness is gated on OUR child daemon's OWN stdout ("stringd listening on …:<port>"),
 *         never a blind ping. A squatter that wins the close→bind race makes our child fail to bind
 *         (EADDRINUSE) and exit — which we detect and RETRY on a new free port — and can never make
 *         *our* child print that line. So "up" provably means our own daemon is up on our own port.
 *     The daemon is started on that EXPLICIT port (not port 0): the daemon trusts its own STRING_PORT
 *     for self-referential work (e.g. the webhook URLs it hands back when an agent is created), so
 *     its STRING_PORT must equal the port it actually bound — which an OS-assigned port 0 could not
 *     guarantee without a daemon code change.
 *
 *  2. LEAKED DAEMONS. A test's own `finally { daemon.stop() }` does not run if the test process is
 *     killed or crashes mid-section, so strays accumulate across runs and squat ports. Every live
 *     daemon registers its killer in a process-exit/signal reaper, so an abnormal exit still reaps
 *     it; a clean stop() deregisters first so the reaper never double-kills.
 *
 *  3. REACHING THE REAL ~/.string. A child that inherits the tester's environment or working directory
 *     finds real state in many ways: HOME, STRING_* settings, a project's .string directory. The
 *     retention test deleted real events like that. So sandbox() builds the environment from nothing,
 *     with every path in one new temporary directory, and a daemon the CLI starts itself inherits it.
 */
import http from 'http';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn, spawnSync } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../cli.ts');

/** Attempts to find a port a daemon can bind before giving up (each lost to a bind race). */
const MAX_ATTEMPTS = 5;
/** How long to wait for one daemon start to report its listening port before abandoning it. */
const START_TIMEOUT_MS = 30_000;

/**
 * A valid, non-live port for a new sandbox, before startDaemon() replaces it with a verified free
 * port. Never 0 or unset: an invalid STRING_PORT is a hard error. This value is never bound.
 */
const PLACEHOLDER_PORT = 59999;

/** The live shared daemon ports on this box. A test must NEVER target them (2026-10-03 incident). */
const LIVE_PORTS = new Set([3923, 3100, 3931]);

/** The path with symlinks resolved, also when its last parts do not exist yet. */
function realPath(p: string): string {
  const full = path.resolve(p);
  if (fs.existsSync(full)) return fs.realpathSync(full);
  const parent = path.dirname(full);
  return parent === full ? full : path.join(realPath(parent), path.basename(full));
}

export interface Sandbox {
  /** The temporary directory that holds everything; also HOME and the working directory. */
  root: string;
  dataDir: string;
  configFile: string;
  port: number;
  /** The complete environment of the child processes. */
  base: NodeJS.ProcessEnv;
}

/** A new sandbox. Only PATH comes from outside. The test removes `root` when it is done. */
export function sandbox(settings: NodeJS.ProcessEnv = {}): Sandbox {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'string-test-'));
  const dataDir = path.join(root, 'daemon');
  const configFile = path.join(root, 'config.json');
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    STRING_ROOT: path.join(root, '.string'),
    STRING_DATA_DIR: dataDir,
    STRING_CONFIG: configFile,
    STRING_PORT: String(PLACEHOLDER_PORT),
    STRING_LOG: '0',
    STRING_NO_AGENT_RECOVERY: '1',
    ...settings,
  };
  return { root, dataDir, configFile, port: PLACEHOLDER_PORT, base };
}

/**
 * How to start the CLI in a sandbox. Last wall: throws if the sandbox itself lies in the ~/.string of
 * the account (from the account entry, not from HOME), if a path setting leads out of the sandbox, or
 * if the port is a live one.
 */
export function cli(env: Sandbox, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const childEnv = { ...env.base, ...extraEnv };
  const within = (dir: string, p: string): boolean => {
    const rel = path.relative(realPath(dir), realPath(p));
    return rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
  };
  const accountString = path.join(os.userInfo().homedir, '.string');
  if (within(accountString, env.root)) throw new Error(`test sandbox ${env.root} lies in the real ${accountString}`);
  for (const name of ['HOME', 'STRING_ROOT', 'STRING_DATA_DIR', 'STRING_CONFIG', 'STRING_HOME', 'STRING_PROJECT_DIR']) {
    const value = childEnv[name];
    if (name === 'HOME' ? !value || !within(env.root, value) : value && !within(env.root, value)) {
      throw new Error(`test process not isolated: ${name}=${value} is outside the sandbox ${env.root}`);
    }
  }
  if (LIVE_PORTS.has(Number(childEnv.STRING_PORT))) {
    throw new Error(`test process not isolated: STRING_PORT=${childEnv.STRING_PORT} is a live shared daemon port`);
  }
  return {
    command: process.execPath,
    args: ['--import', import.meta.resolve('tsx'), CLI, ...args],
    env: childEnv as Record<string, string>,
    cwd: env.root,
  };
}

/** Run the CLI in a sandbox and wait for it. */
export function runCli(
  env: Sandbox,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): { code: number; stdout: string; stderr: string } {
  const { command, args: argv, ...options } = cli(env, args, extraEnv);
  const r = spawnSync(command, argv, { ...options, encoding: 'utf-8', timeout: 30_000 });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export interface DaemonHandle {
  /** Kill the daemon's whole process group; idempotent and safe to call from a `finally`. */
  stop: () => void;
}

/** An OS-assigned free TCP port: the kernel confirms it is unbound, so it is almost never taken. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('could not resolve a free port'))));
    });
  });
}

// Every live test daemon registers its killer here so a crash or signal that skips the test's own
// finally still reaps it — strays cannot accumulate across runs. A clean stop() removes its entry.
const liveDaemons = new Set<() => void>();
let reaperInstalled = false;
function installReaper(): void {
  if (reaperInstalled) return;
  reaperInstalled = true;
  const reap = (): void => {
    for (const kill of liveDaemons) {
      try {
        kill();
      } catch {
        /* already gone */
      }
    }
  };
  process.once('exit', reap);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(sig, () => {
      reap();
      process.exit(1);
    });
  }
}

/**
 * Start a String daemon for a test on a fresh free port, retrying on a lost bind race. Readiness is
 * confirmed from the daemon's own stdout, so it can only ever mean OUR daemon on OUR port (see the
 * file header). Mutates `env.port` and `env.base.STRING_PORT` to the chosen port, so both in-process
 * client calls (via `env.port`) and spawned CLI invocations (which read `STRING_PORT` from
 * `env.base`) target this exact daemon. Throws only if no attempt comes up — a broken environment.
 */
export async function startDaemon(env: Sandbox, extraEnv: NodeJS.ProcessEnv = {}): Promise<DaemonHandle> {
  installReaper();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const port = await freePort();
    env.port = port;
    env.base.STRING_PORT = String(port);
    const { command, args, ...options } = cli(env, ['--daemon', 'foreground', String(port)], extraEnv);
    const child = spawn(command, args, {
      ...options,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const killer = (): void => {
      try {
        process.kill(-child.pid!);
      } catch {
        /* already gone */
      }
    };
    const stop = (): void => {
      liveDaemons.delete(killer);
      killer();
    };
    liveDaemons.add(killer);

    // Resolve true only when OUR child prints that it bound OUR port; false if it exits first (a
    // lost bind race → retry on a fresh port) or never reports in time.
    const listening = `stringd listening on http://127.0.0.1:${port}`;
    const up = await new Promise<boolean>((resolve) => {
      let out = '';
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.removeListener('data', onData);
        child.removeListener('exit', onExit);
        // Keep draining both streams so the daemon's later writes never fill a pipe and block it.
        child.stdout?.resume();
        child.stderr?.resume();
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), START_TIMEOUT_MS);
      const onData = (chunk: Buffer): void => {
        out += chunk.toString('utf-8');
        if (out.includes(listening)) finish(true);
      };
      const onExit = (): void => finish(false);
      child.stdout?.on('data', onData);
      child.stderr?.resume();
      child.once('exit', onExit);
    });

    if (up) {
      child.unref();
      return { stop };
    }
    stop(); // tear down the failed attempt before retrying so it can't leak and squat the port
  }
  throw new Error(`daemon did not come up after ${MAX_ATTEMPTS} attempts on fresh free ports`);
}

export interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }

/** One request to a test daemon. */
export function call(port: number, method: string, target: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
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
