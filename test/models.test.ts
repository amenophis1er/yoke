import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runner, type AgentId } from '../src/index.js';
import { asking, output } from '../src/process.js';

const fake = (name: string) => fileURLToPath(new URL(`./fake/${name}.mjs`, import.meta.url));
const models = (id: AgentId, name: string) => runner(id, { path: fake(name) }).models();
// The stand-ins write down what they are asked where they are started: the temporary folder.
let own: string;
beforeEach(() => { own = mkdtempSync(join(realpathSync(tmpdir()), 'yoke-models-')); vi.stubEnv('TMPDIR', own); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(own, { recursive: true, force: true }); });

it('gives the models of each agent, all of them, with its default', async () => {
  expect(await models('codex', 'codex')).toEqual([{ id: 'gpt-a', name: 'A', isDefault: true }, { id: 'gpt-b', name: 'B' }]);
  expect(await models('muse', 'muse')).toEqual([{ id: 'muse-a', name: 'A', isDefault: true }, { id: 'muse-b', name: 'B' }]);
  expect(await models('antigravity', 'agy')).toEqual([{ id: 'gem-a', name: 'Gem A' }, { id: 'gem-b', name: 'Gem B' }]);
  expect(await models('claude-code', 'claude')).toEqual([{ id: 'default', name: 'Default', isDefault: true }, { id: 'opus', name: 'Opus' }]);
  expect(await models('opencode', 'opencode')).toEqual([{ id: 'p/m/1', name: 'p/m/1' }, { id: 'q/n', name: 'q/n' }]);
});

it.each<[AgentId, string]>([['claude-code', 'claude'], ['codex', 'codex'], ['opencode', 'opencode'], ['muse', 'muse'], ['antigravity', 'agy']])('starts it outside of any project, without the user\'s setup, and leaves nothing running: %s', async (id, name) => {
  const asked = join(own, 'asked.sh');
  writeFileSync(asked, `#!/bin/sh\npwd -P > '${own}/cwd'; echo $$ > '${own}/pid'; env | grep '^OPENCODE_' > '${own}/env'; echo "$*" > '${own}/args'\nexec '${process.execPath}' '${fake(name)}' "$@"\n`);
  chmodSync(asked, 0o755);
  expect((await runner(id, { path: asked }).models()).length).toBe(2);
  const seen = (file: string) => readFileSync(join(own, file), 'utf8').trim();
  expect(alive(Number(seen('pid')))).toBe(false);
  expect(seen('cwd')).toBe(own);
  if (id === 'claude-code') {
    expect(seen('args')).toMatch(/--setting-sources=(\s|$)/);
    expect(seen('args')).toContain('--strict-mcp-config');
    expect(seen('requests.jsonl')).toContain('"disableAllHooks":true');
  }
  if (id === 'opencode') expect(seen('env')).toContain('OPENCODE_CONFIG_PROJECT_DISABLE=1');
});

it.each<[AgentId, string, string]>([['codex', 'codex', 'gpt-b'], ['muse', 'muse', 'muse-b']])('takes the user\'s own choice for the default: %s', async (id, name, chosen) => {
  vi.stubEnv('FAKE_MODEL', chosen);
  expect((await models(id, name)).filter((m) => m.isDefault).map((m) => m.id)).toEqual([chosen]);
  vi.stubEnv('FAKE_MODEL', 'not-listed');
  expect((await models(id, name)).some((m) => m.isDefault)).toBe(false);
});

it.each<AgentId>(['claude-code', 'codex', 'opencode', 'muse', 'antigravity'])('rejects when the program does not start, or ends: %s', async (id) => {
  await expect(runner(id, { path: '/nowhere/agent' }).models()).rejects.toThrow();
  await expect(runner(id, { path: '/usr/bin/false' }).models()).rejects.toThrow();
});

const soon = (ms: number) => { const at = AbortSignal.timeout; vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => at.call(AbortSignal, ms)); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

it.each<AgentId>(['claude-code', 'codex', 'opencode', 'muse', 'antigravity'])('gives up on an agent that does not answer, and stops it even when it will not: %s', async (id) => {
  soon(700);
  const deaf = join(own, 'deaf.mjs');
  writeFileSync(deaf, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nprocess.on('SIGTERM', () => {}); setInterval(() => {}, 1000); writeFileSync(${JSON.stringify(join(own, 'pid'))}, String(process.pid));\n`);
  chmodSync(deaf, 0o755);
  await expect(runner(id, { path: deaf }).models()).rejects.toThrow(`${id} did not list its models`);
  const pid = Number(readFileSync(join(own, 'pid'), 'utf8'));
  expect(pid).toBeGreaterThan(0);
  await vi.waitFor(() => expect(alive(pid)).toBe(false), 4000);
}, 10_000);

it('starts nothing when the time is already over', async () => {
  const over = AbortSignal.abort();
  const touch = ['-e', "require('node:fs').writeFileSync('started', '')"];
  await expect(output(process.execPath, touch, { cwd: own, env: process.env }, over)).rejects.toThrow();
  await expect(asking(process.execPath, touch, { cwd: own }, over, async () => { await new Promise((r) => setTimeout(r, 300)); })).rejects.toThrow();
  await new Promise((r) => setTimeout(r, 300));
  expect(readdirSync(own)).toEqual([]);
});
