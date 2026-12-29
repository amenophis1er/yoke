import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { runner, type AgentId, type AppInfo } from '../src/index.js';
import { collect, folder } from './scenarios.js';

const fake = (name: string) => fileURLToPath(new URL(`./fake/${name}.mjs`, import.meta.url));
const run = async (id: AgentId, name: string, app?: AppInfo) => {
  const cwd = folder();
  const { done } = await collect(runner(id, { path: fake(name), app }).run({ cwd, gate: () => ({ decision: 'allow' }), prompt: '[]' }));
  return { done, read: (file: string) => readFileSync(join(cwd, file), 'utf8') };
};
const told = (text: string) => text.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.method === 'initialize').params.clientInfo;
const app = { name: 'my-app', title: 'My App', version: '1.2.0-beta.1' };
afterEach(() => vi.unstubAllEnvs());

it('gives each agent the app\'s name, and Codex still says its own version', async () => {
  const [codex, claude, opencode, muse, agy] = await Promise.all([run('codex', 'codex', app), run('claude-code', 'claude', app), run('opencode', 'opencode', app), run('muse', 'muse', app), run('antigravity', 'agy', app)]);
  expect([codex, claude, opencode, muse, agy].map((r) => r.done.status)).toEqual(Array(5).fill('success'));
  expect(told(muse.read('requests.jsonl'))).toEqual({ ...app, name: 'my_app' }); // it takes no dash
  expect(told(codex.read('requests.jsonl'))).toEqual(app);
  expect(told(opencode.read('requests.jsonl'))).toEqual(app);
  expect(told(agy.read('requests.jsonl'))).toEqual(app);
  expect(JSON.parse(claude.read('app.json'))).toBe('my-app/1.2.0-beta.1');
});

it('takes a name alone, and goes by yoke when there is none', async () => {
  vi.stubEnv('CLAUDE_AGENT_SDK_CLIENT_APP', undefined);
  const [short, none, claude, unnamed] = await Promise.all([run('codex', 'codex', { name: 'my-app' }), run('codex', 'codex'), run('claude-code', 'claude', { name: 'my-app' }), run('claude-code', 'claude')]);
  expect(told(short.read('requests.jsonl'))).toEqual({ name: 'my-app', title: null, version: '0' });
  expect(told(none.read('requests.jsonl'))).toEqual({ name: 'yoke', title: null, version: '0' });
  expect(JSON.parse(claude.read('app.json'))).toBe('my-app');
  expect(JSON.parse(unnamed.read('app.json'))).toBeNull();
});

it('reads Codex\'s own version, whatever the app\'s is', async () => {
  const low = await run('codex', 'codex', { name: 'my-app', version: '0.0.1' });
  expect(low.done.status).toBe('success');
  vi.stubEnv('FAKE_VERSION', '0.179.9');
  const old = await run('codex', 'codex', { name: 'my-app', version: '99.0.0' });
  expect(old.done).toMatchObject({ status: 'error', error: expect.stringContaining('gate') });
  expect(old.read('requests.jsonl')).not.toContain('turn/start');
});

it('uses the name it checked, also when the app changes it afterwards', async () => {
  const mine = { name: 'my-app', version: undefined, scripts: { test: 'x' } }; const cwd = folder();
  const opencode = runner('opencode', { path: fake('opencode'), app: mine });
  mine.name = 'my-app/9.9.9';
  await collect(opencode.run({ cwd, gate: () => ({ decision: 'allow' }), prompt: '[]' }));
  expect(told(readFileSync(join(cwd, 'requests.jsonl'), 'utf8'))).toEqual({ name: 'my-app', version: '0' });
});

it.each<[string, unknown]>([
  ['another version than Codex\'s', { name: 'x/9.9.9' }], ['a space', { name: 'my app' }], ['nothing', { name: '' }], ['no name', {}], ['a second line', { name: 'a\nb' }],
  ['a version with a slash', { name: 'a', version: '1/9.9.9' }], ['a title of two lines', { name: 'a', title: 'a\nb' }], ['no object', null],
])('refuses an app with %s', (_, wrong) => {
  expect(() => runner('codex', { app: wrong as AppInfo })).toThrow(expect.objectContaining({ code: 'invalid_options' }));
});
