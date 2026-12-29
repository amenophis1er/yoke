import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detect, runner, type AgentEnv, type AgentId } from '../src/index.js';
import { collect } from './scenarios.js';

const AGENTS: [AgentId, string][] = [['claude-code', 'claude'], ['codex', 'codex'], ['opencode', 'opencode'], ['muse', 'muse'], ['antigravity', 'agy']];
let own: string;
beforeEach(() => {
  own = mkdtempSync(join(realpathSync(tmpdir()), 'yoke-env-')); vi.stubEnv('TMPDIR', own);
  vi.stubEnv('PORT', '4177'); vi.stubEnv('KEPT', 'as it was'); vi.stubEnv('ACCOUNT', 'first');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(own, { recursive: true, force: true }); });

/** The stand-in, writing down each environment it is started with. */
const program = (name: string): string => {
  const path = join(own, name);
  const fake = fileURLToPath(new URL(`./fake/${name}.mjs`, import.meta.url));
  const write = `require('fs').appendFileSync(process.argv[1], JSON.stringify(process.env) + '\\n')`;
  writeFileSync(path, `#!/bin/sh\n'${process.execPath}' -e "${write}" '${own}/${name}.env'\nexec '${process.execPath}' '${fake}' "$@"\n`); chmodSync(path, 0o755);
  return path;
};
const seen = (name: string): Record<string, string>[] => readFileSync(join(own, `${name}.env`), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

describe.each(AGENTS)('the environment of %s', (id, name) => {
  const run = (path: string, env?: AgentEnv) => collect(runner(id, { path, env }).run({ cwd: own, gate: () => ({ decision: 'allow' }), prompt: '[]' }));

  it('has what the app adds and replaces, and not what it leaves out, for a run and for its models', async () => {
    const path = program(name);
    const env = { ACCOUNT: 'second', ADDED: 'yes', PORT: undefined };
    expect((await run(path, env)).done.status).toBe('success');
    expect((await runner(id, { path, env }).models()).length).toBe(2);
    const all = seen(name);
    expect(all.length).toBeGreaterThanOrEqual(2);
    for (const one of all) {
      expect(one).toMatchObject({ ACCOUNT: 'second', ADDED: 'yes', KEPT: 'as it was' });
      expect(one).not.toHaveProperty('PORT');
    }
    expect(process.env.PORT).toBe('4177');
  });

  it('is the app\'s own when it says nothing', async () => {
    await run(program(name));
    expect(seen(name)[0]).toMatchObject({ ACCOUNT: 'first', KEPT: 'as it was', PORT: '4177' });
  });

  it('keeps the agent\'s folder in a PATH of the app\'s own', async () => {
    await run(program(name), { PATH: '/usr/bin:/bin' });
    expect(seen(name)[0]!.PATH!.split(delimiter)).toEqual(['/usr/bin', '/bin', own]);
  });
});

it('does not let the app take the place of what yoke sets', async () => {
  const mine = { YOKE_HOOK_URL: 'http://127.0.0.1:1', YOKE_HOOK_TOKEN: 'mine', OPENCODE_CONFIG_CONTENT: '{}' };
  for (const [id, name] of AGENTS.slice(1, 3)) await collect(runner(id, { path: program(name), env: mine }).run({ cwd: own, gate: () => ({ decision: 'allow' }), prompt: '[]' }));
  expect(seen('codex')[0]!.YOKE_HOOK_TOKEN).not.toBe('mine');
  expect(seen('codex')[0]!.YOKE_HOOK_URL).not.toBe(mine.YOKE_HOOK_URL);
  expect(seen('opencode')[0]!.OPENCODE_CONFIG_CONTENT).toContain('policies');
});

it('says whether another account is signed in', async () => {
  for (const [, name] of AGENTS) program(name);
  vi.stubEnv('PATH', `${own}${delimiter}${process.env.PATH}`);
  const signedIn = async (env?: AgentEnv) => (await detect({ env })).map((a) => [a.id, a.signedIn]);
  expect(await signedIn()).toEqual(AGENTS.map(([id]) => [id, true]));
  expect(await signedIn({ FAKE_SIGNED_OUT: '1' })).toEqual(AGENTS.map(([id]) => [id, false]));
});

it('names the account to sign in to, when the app chose one', async () => {
  const error = async (env: AgentEnv) => (await collect(runner('codex', { path: program('codex'), env: { FAKE_SIGNED_OUT: '1', ...env } }).run({ cwd: own, gate: () => ({ decision: 'allow' }), prompt: '[]' }))).done.error;
  expect(await error({ CODEX_HOME: '/some/where' })).toBe('Codex needs a sign-in: run `codex login`, with the CODEX_HOME this app uses for it');
  expect(await error({ PORT: undefined })).toBe('Codex needs a sign-in: run `codex login`');
});

it('looks for the agent in a PATH of the app\'s own', async () => {
  program('codex');
  expect((await detect({ env: { PATH: `${own}:/usr/bin:/bin` } })).find((a) => a.id === 'codex')?.path).toBe(join(own, 'codex'));
});

it('uses what it was given, also when the app changes it afterwards', async () => {
  const env: AgentEnv = { ACCOUNT: 'second' };
  const codex = runner('codex', { path: program('codex'), env });
  env.ACCOUNT = 'third';
  await collect(codex.run({ cwd: own, gate: () => ({ decision: 'allow' }), prompt: '[]' }));
  expect(seen('codex')[0]!.ACCOUNT).toBe('second');
});

it.each<[string, unknown]>([['a Map', new Map([['CODEX_HOME', '/secret']])], ['nothing', null], ['a list', ['secret']], ['a number', { PORT: 4177 }], ['null', { PORT: null }], ['no name', { '': 'x' }], ['a name with =', { 'A=B': 'x' }], ['a zero byte', { A: 'secret\0' }]])('refuses %s, and does not repeat the value', async (_, wrong) => {
  const env = wrong as AgentEnv;
  let error: Error | undefined;
  try { runner('codex', { env }); } catch (e) { error = e as Error; }
  expect(error).toMatchObject({ code: 'invalid_options' });
  expect(error!.message).not.toMatch(/secret|4177/);
  await expect(detect({ env })).rejects.toMatchObject({ code: 'invalid_options' });
});
