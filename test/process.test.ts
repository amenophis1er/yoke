import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { startProgram } from '../src/process.js';
import { folder, until } from './scenarios.js';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

it.skipIf(process.platform === 'win32')('a server that does not want to stop does not outlive its agent, also one started by another program, in a group of its own', { timeout: 15_000 }, async () => {
  const cwd = folder(); const pids = join(cwd, 'pids');
  writeFileSync(join(cwd, 'server.cjs'), "process.on('SIGTERM', () => {}); require('node:fs').appendFileSync('pids', process.pid + '\\n'); setInterval(() => {}, 1000);");
  const starts = (what: string, detached: boolean) => `require('node:child_process').spawn(process.execPath, ${what}, { detached: ${detached}, stdio: 'ignore' }); setInterval(() => {}, 1000);`;
  writeFileSync(join(cwd, 'between.cjs'), starts("['server.cjs']", true)); writeFileSync(join(cwd, 'agent.cjs'), starts("['between.cjs']", true));
  const agent = startProgram(process.execPath, ['agent.cjs'], { cwd, env: process.env, servers: true });
  await until(() => existsSync(pids) && readFileSync(pids, 'utf8').endsWith('\n'), 5000);
  const pid = Number(readFileSync(pids, 'utf8')); expect(alive(pid)).toBe(true);
  try { await Promise.all([agent.close(), agent.close()]); await until(() => !alive(pid), 500); } finally { if (alive(pid)) process.kill(pid, 'SIGKILL'); }
});
