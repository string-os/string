/**
 * Imported first by the suite and by runner.ts: moves the test process itself into a temporary home.
 * Some tests call the library in this process, and it writes there too (undo data, for example).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'string-suite-'));
for (const key of Object.keys(process.env)) {
  if (key.startsWith('STRING_') || key === 'CLAUDE_PROJECT_DIR') delete process.env[key];
}
process.env.HOME = home;
process.env.STRING_PROJECT_DIR = home;
process.once('exit', () => fs.rmSync(home, { recursive: true, force: true }));
