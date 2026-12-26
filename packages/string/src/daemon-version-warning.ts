import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringRoot } from './config.js';
import { STRING_VERSION } from './version.js';

function releaseParts(value: unknown): number[] | null {
  if (typeof value !== 'string') return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (match?.[0] !== value) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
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

  // A one-shot CLI may run hundreds of times a day. One exclusive marker per
  // mismatch also keeps simultaneous invocations from repeating the notice.
  const directory = join(stringRoot(), 'daemon-version-warnings');
  const version = running.join('.');
  const marker = join(directory, `${entryPoint}-${port}-${STRING_VERSION}-${version}`);
  await mkdir(directory, { recursive: true, mode: 0o700 }).catch(() => {});
  try {
    await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
    // An unwritable state directory must not hide the warning or fail the CLI.
  }

  process.stderr.write(
    `string: daemon ${version} on port ${port} is older than this client (${STRING_VERSION}). ` +
    'When safe, run "string --daemon stop" and retry, or restart the daemon service if managed.\n',
  );
}
