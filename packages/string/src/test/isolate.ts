/**
 * Imported first by the suite and by runner.ts: moves the test process itself into a temporary home.
 * Some tests call the library in this process, and it writes there too (undo data, for example).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

/** The real state directory, from the account entry and not from HOME. */
export const accountString = path.join(os.userInfo().homedir, '.string');

/** The path with symlinks resolved, also when its last parts do not exist yet. */
function realPath(p: string): string {
  const full = path.resolve(p);
  if (fs.existsSync(full)) return fs.realpathSync(full);
  const parent = path.dirname(full);
  return parent === full ? full : path.join(realPath(parent), path.basename(full));
}

/** Whether `p` is `dir` or lies in it. */
export function within(dir: string, p: string): boolean {
  const rel = path.relative(realPath(dir), realPath(p));
  return rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
}

/** A new temporary directory. Checks first: nothing is created if TMPDIR leads into the real ~/.string. */
export function tempDir(prefix: string): string {
  const base = realPath(os.tmpdir());
  if (within(accountString, base)) throw new Error(`the temporary directory ${base} lies in the real ${accountString}`);
  return fs.mkdtempSync(path.join(base, prefix));
}

const home = tempDir('string-suite-');
for (const key of Object.keys(process.env)) {
  if (key.startsWith('STRING_') || key === 'CLAUDE_PROJECT_DIR') delete process.env[key];
}
process.env.HOME = home;
process.env.STRING_PROJECT_DIR = home;
process.once('exit', () => fs.rmSync(home, { recursive: true, force: true }));
