import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import type { AgentEnv } from './types.js';

/**
 * Where agents get installed that an app started from the desktop does not have in its PATH. OpenCode's own installer has a
 * folder to itself, which it also puts first in the PATH of the user's shell.
 */
const USUAL = [join(homedir(), '.opencode/bin'), '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin'), join(homedir(), '.npm-global/bin'), join(homedir(), '.bun/bin')];

/** The full path of an installed program. */
export async function find(name: string, env: AgentEnv = {}): Promise<string | undefined> {
  for (const folder of [...(('PATH' in env ? env.PATH : process.env.PATH) ?? '').split(delimiter).filter(Boolean), ...USUAL]) {
    const path = join(folder, name);
    try { await access(path, constants.X_OK); return path; } catch { /* the next one */ }
  }
  return undefined;
}

/**
 * What a program needs in its environment: its own folder in the PATH, where the node it runs on usually is too. Not for one
 * that is not a full path: it would be a folder of the project's, whose files would then run.
 */
export function pathWith(program: string, env: AgentEnv = {}): string {
  return ['PATH' in env ? env.PATH : process.env.PATH, isAbsolute(program) && dirname(program)].filter(Boolean).join(delimiter);
}

/** Runs a short command. Never rejects. */
export function ask(program: string, args: string[], env?: AgentEnv): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    execFile(program, args, { timeout: 10_000, env: { ...process.env, ...env, PATH: pathWith(program, env) } }, (error, stdout) => resolve({ ok: !error, text: stdout }));
  });
}

/** Whether a version is at least another one, by its numbers. */
export function atLeast(version: string, least: string): boolean {
  const numbers = (v: string) => v.split(/[.-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
  const [a, b] = [numbers(version), numbers(least)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}
