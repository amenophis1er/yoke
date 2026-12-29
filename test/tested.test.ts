import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { detect } from '../src/index.js';
import { TESTED, detected } from '../src/tested.js';
import { fakes } from './scenarios.js';

afterEach(() => vi.unstubAllEnvs());
const can = { gate: 'every-call', resume: true, hostTools: true, usage: 'tokens', send: false, readOnly: false, mcpServers: false } as const;

it.each([
  ['0.180.0', 'tested', 'every-call'], ['0.180.1', 'newer', 'every-call'], ['1.0.0', 'newer', 'every-call'], ['0.181.0-alpha.1', 'newer', 'every-call'],
  ['0.180.0-alpha.1', 'older', 'every-call'], ['0.180.0+build-1', 'tested', 'every-call'],
  ['0.179.9', 'older', 'partial'], ['0.99.0', 'older', 'partial'],
])('says how %s compares with the tested version', (version, versionIs, gate) => {
  expect(detected('codex', '/codex', version, true, can)).toEqual({ id: 'codex', path: '/codex', version, testedVersion: '0.180.0', versionIs, signedIn: true, can: { ...can, gate } });
});

it('says it of every agent', async () => {
  vi.stubEnv('PATH', `${fakes()}:${process.env.PATH}`);
  const all = async () => Object.fromEntries((await detect()).map((d) => [d.id, [d.testedVersion, d.versionIs]]));
  const each = (is: string) => Object.fromEntries(Object.entries(TESTED).map(([id, version]) => [id, [version, is]]));
  expect(await all()).toEqual(each('tested'));
  vi.stubEnv('FAKE_VERSION', '99.0.0');
  expect(await all()).toEqual(each('newer'));
  vi.stubEnv('FAKE_VERSION', '0.0.1');
  expect(await all()).toEqual(each('older'));
});

it('is what the README says', () => {
  const names = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', muse: 'Muse', antigravity: 'Antigravity' };
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const [id, version] of Object.entries(TESTED)) expect(readme).toContain(`| ${names[id as keyof typeof names]} | ${version} |`);
});
