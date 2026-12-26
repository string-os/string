import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stringRoot } from './config.js';
import { STRING_VERSION } from './version.js';

const WARNING_INTERVAL_MS = 24 * 60 * 60 * 1000;

function releaseParts(value: unknown): number[] | null {
  if (typeof value !== 'string') return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (match?.[0] !== value) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

async function warningDue(marker: string): Promise<boolean> {
  try {
    return Date.now() - (await stat(marker)).mtimeMs >= WARNING_INTERVAL_MS;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

async function claimWarning(marker: string): Promise<boolean> {
  if (!await warningDue(marker)) return false;
  await mkdir(dirname(marker), { recursive: true, mode: 0o700 });

  // Claim before rechecking the marker so concurrent clients warn once. The
  // date in the claim name lets a later day recover after a crashed client.
  const claim = `${marker}.${Math.floor(Date.now() / WARNING_INTERVAL_MS)}.tmp`;
  try {
    await writeFile(claim, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }

  let renewed = false;
  try {
    if (!await warningDue(marker)) return false;
    await rename(claim, marker);
    renewed = true;
    return true;
  } finally {
    if (!renewed) await unlink(claim).catch(() => {});
  }
}

export async function warnIfOlderDaemon(
  port: number,
  daemonVersion: unknown,
  entryPoint: 'cli' | 'mcp',
): Promise<void> {
  const running = releaseParts(daemonVersion);
  const installed = releaseParts(STRING_VERSION);
  if (!running || !installed) return;

  const difference = running.findIndex((part, index) => part !== installed[index]);
  if (difference === -1 || running[difference] > installed[difference]) return;

  const version = running.join('.');
  const marker = join(stringRoot(), 'daemon-version-warnings', `${entryPoint}-${port}-${STRING_VERSION}-${version}`);
  try {
    if (!await claimWarning(marker)) return;
  } catch {
    // An unwritable state directory must not hide the warning or fail the CLI.
  }

  process.stderr.write(
    `string: daemon ${version} on port ${port} is older than this client (${STRING_VERSION}). ` +
    'Stopping it ends open sessions for every agent using it. If it is yours alone, run "string --daemon stop" and retry. ' +
    'For a shared or service-managed daemon, ask its operator to restart it.\n',
  );
}
