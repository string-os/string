/**
 * String — Configuration
 * "Config = State" — session variables override hardcoded defaults.
 * AI can adjust via `/set {_diff_context} = "5"` etc.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, join, resolve } from 'path';
import type { Session } from './session.js';

export interface StringConfig {
  diffContext: number;       // context lines around changes in diff output
  diffMaxLines: number;      // max diff output lines before truncation
  editMaxLines: number;      // max lines shown in /edit view mode
}

export const DEFAULT_CONFIG: StringConfig = {
  diffContext: 3,
  diffMaxLines: 50,
  editMaxLines: 100,
};

/**
 * Resolve config from session variables, falling back to defaults.
 * Convention: `{_diff_context}`, `{_diff_max_lines}`, `{_edit_max_lines}`
 */
export function resolveConfig(session: Session): StringConfig {
  return {
    diffContext: intVarMin0(session, '_diff_context', DEFAULT_CONFIG.diffContext),
    diffMaxLines: intVarMin1(session, '_diff_max_lines', DEFAULT_CONFIG.diffMaxLines),
    editMaxLines: intVarMin1(session, '_edit_max_lines', DEFAULT_CONFIG.editMaxLines),
  };
}

/** Parse int >= 0 (context can be 0 to show only changed lines). */
function intVarMin0(session: Session, name: string, fallback: number): number {
  const val = session.getVar(name);
  if (val === undefined) return fallback;
  const n = parseInt(val, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Parse int >= 1 (max lines must be positive). */
function intVarMin1(session: Session, name: string, fallback: number): number {
  const val = session.getVar(name);
  if (val === undefined) return fallback;
  const n = parseInt(val, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ─── Client config (.string/config.json or ~/.string/config.json) ─────────────
//
// Persistent client-side config, separate from per-session StringConfig above.
// Today it holds the "current agent" so terse `string <topic> '<cmd>'` calls can
// resolve to a configured agent instead of always `default`. A project-local
// `.string/config.json` wins over the global `~/.string/config.json` when it
// exists, which lets plugin-provided MCP (`string --mcp`) pick the right agent
// from the launched workspace without changing the MCP server name.

/** Client config schema persisted to ~/.string/config.json. */
export interface ClientConfig {
  currentAgent?: string;
}

/**
 * Root of all persistent String state (config, daemon registry, agent homes,
 * global tools). Defaults to `~/.string`; override with STRING_ROOT to relocate
 * the ENTIRE tree in one switch — the hermetic-isolation primitive for tests and
 * throwaway daemons. The finer-grained STRING_CONFIG / STRING_DATA_DIR still win
 * when set; STRING_ROOT only moves the base those default off of. Isolating just
 * STRING_DATA_DIR (a daemon-only var) does NOT isolate the client config, which
 * is how a mis-isolated smoke can clobber the global currentAgent — STRING_ROOT
 * closes that whole class.
 */
export function stringRoot(): string {
  return process.env.STRING_ROOT?.trim() || join(homedir(), '.string');
}

/** The daemon's default port when STRING_PORT is not set. */
export const DEFAULT_DAEMON_PORT = 3923;

/** Thrown when STRING_PORT is set to something that is not a valid port. */
export class StringPortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StringPortError';
  }
}

/**
 * Resolve the daemon port from STRING_PORT. The single source of truth for every CLI entrypoint and
 * command (previously `Number(process.env.STRING_PORT) || 3923`, duplicated).
 *
 *   - unset or empty  → the default 3923 (unchanged behaviour).
 *   - a valid port    → that integer.
 *   - set but invalid → a HARD error (never silently coerced).
 *
 * The old `Number(x) || 3923` quietly turned an invalid value — crucially "0", which `Number`
 * parses to the falsy `0` — into the live default 3923, so a misconfigured child silently targeted
 * the live daemon (the 2026-10-03 incident). Failing loud is the fix: a test or script with a bad
 * STRING_PORT now stops with a clear message instead of writing to the live daemon.
 */
export function resolveDaemonPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STRING_PORT;
  if (raw === undefined || raw.trim() === '') return DEFAULT_DAEMON_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new StringPortError(
      `STRING_PORT is set to ${JSON.stringify(raw)}, which is not a valid port ` +
        `(expected an integer 1-65535). Unset it to use the default ${DEFAULT_DAEMON_PORT}.`,
    );
  }
  return n;
}

/** Global client config path. */
export function globalConfigPath(): string {
  return join(stringRoot(), 'config.json');
}

function normalizeStartDir(value: string, baseDir = process.cwd()): string {
  return resolve(isAbsolute(value) ? value : join(baseDir, value));
}

function defaultProjectStartDir(): string {
  return process.env.STRING_PROJECT_DIR?.trim()
    || process.env.CLAUDE_PROJECT_DIR?.trim()
    || process.cwd();
}

/**
 * Find the nearest project-local String config.
 *
 * Claude Code exposes CLAUDE_PROJECT_DIR to MCP server processes. Outside
 * Claude, cwd is the natural project root candidate. A `.string/` directory is
 * enough to select the local config path for reads. Writes stay global unless
 * the caller explicitly asks for project-local config.
 */
export function projectConfigPath(startDir?: string): string | undefined {
  const rawStart = startDir?.trim() || defaultProjectStartDir();
  let dir = normalizeStartDir(rawStart);
  const home = resolve(homedir());

  while (true) {
    if (dir === home) break;
    const stringDir = join(dir, '.string');
    const file = join(stringDir, 'config.json');
    if (existsSync(file) || existsSync(stringDir)) return file;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** Project-local config path for writes: nearest existing local config, else cwd/.string/config.json. */
export function projectConfigPathForWrite(startDir?: string): string {
  const existing = projectConfigPath(startDir);
  if (existing) return existing;
  const rawStart = startDir?.trim() || defaultProjectStartDir();
  return join(normalizeStartDir(rawStart), '.string', 'config.json');
}

/** Path to the selected client config file. Override with STRING_CONFIG. */
export function configPath(): string {
  return process.env.STRING_CONFIG || projectConfigPath() || globalConfigPath();
}

/** Load the client config. Missing/corrupt file → empty config (back-compat). */
export function loadClientConfig(file = configPath()): ClientConfig {
  try {
    const data = JSON.parse(readFileSync(file, 'utf-8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return data as ClientConfig;
    }
  } catch { /* no config yet — that's fine */ }
  return {};
}

export type ConfigWriteScope = 'selected' | 'project' | 'global';

function configPathForWrite(scope: ConfigWriteScope): string {
  if (scope === 'project') return projectConfigPathForWrite();
  if (process.env.STRING_CONFIG) return process.env.STRING_CONFIG;
  if (scope === 'global') return globalConfigPath();
  return configPath();
}

/** Persist the client config, merging into any existing on-disk config. */
export function saveClientConfig(patch: ClientConfig, scope: ConfigWriteScope = 'selected'): void {
  const file = configPathForWrite(scope);
  saveClientConfigToPath(file, patch);
}

/** Persist the client config to an explicit file, merging existing fields. */
export function saveClientConfigToPath(file: string, patch: ClientConfig): void {
  let existing: ClientConfig = {};
  try {
    const data = JSON.parse(readFileSync(file, 'utf-8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) existing = data as ClientConfig;
  } catch { /* missing/corrupt target config — overwrite with the patch */ }
  const merged = { ...existing, ...patch };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 });
}

/** Get the configured current agent id, if any. */
export function getCurrentAgent(file = configPath()): string | undefined {
  const id = loadClientConfig(file).currentAgent;
  return id && id.trim() ? id.trim() : undefined;
}

/** Set the configured current agent id. Defaults to global; use project for workspace-local. */
export function setCurrentAgent(id: string, scope: ConfigWriteScope = 'global'): void {
  saveClientConfig({ currentAgent: id.trim() }, scope);
}

/** Set the configured current agent id in an explicit config file. */
export function setCurrentAgentInFile(id: string, file: string): void {
  saveClientConfigToPath(file, { currentAgent: id.trim() });
}

/** Clear the configured current agent (e.g. after removing that agent). */
export function clearCurrentAgent(): void {
  const cfg = loadClientConfig();
  delete cfg.currentAgent;
  const file = configPath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

/**
 * Centralized agent-id resolution.
 * Precedence:
 *   agentFlag > STRING_AGENT_ID > STRING_CONFIG/current project config >
 *   global config > 'default'.
 */
export function resolveAgentId(agentFlag?: string | null, onGlobalFallback?: (agentId: string) => void): string {
  const flag = agentFlag?.trim();
  if (flag) return flag;
  const env = process.env.STRING_AGENT_ID?.trim();
  if (env) return env;
  const explicitOrProjectFile = process.env.STRING_CONFIG || projectConfigPath();
  const current = getCurrentAgent(explicitOrProjectFile || globalConfigPath());
  if (current) {
    if (!explicitOrProjectFile) onGlobalFallback?.(current);
    return current;
  }
  return 'default';
}
