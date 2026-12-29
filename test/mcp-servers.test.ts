import { describe, expect, it } from 'vitest';
import { runner, type RunOptions } from '../src/index.js';
import { AppServers } from '../src/mcp-servers.js';
import { createRunner } from '../src/runner.js';

describe('the app\'s MCP servers', () => {
  const start = (id: Parameters<typeof runner>[0], mcpServers: unknown, more: Partial<RunOptions> = {}) => () => runner(id, { path: '/x' }).run({ cwd: '/', gate: 'ungated', prompt: '', mcpServers: mcpServers as RunOptions['mcpServers'], ...more });
  const web = { web: { command: 'x' } };

  it.each([null, [], 'x', { web: null }, { web: {} }, { web: { command: '' } }, { web: { command: 'x', args: 'y' } }, { web: { command: 'x', args: [1] } }, { web: { command: 'x', env: { A: 1 } } }, { web: { command: 'x', env: [] } }, { web: { command: 'x', url: 'y' } }, { web: { command: 'x\0' } },
    ...['', '_x', 'a__b', 'a_b', 'a-', 'a--b', '1a', 'a b', 'a'.repeat(33)].map((name) => ({ [name]: { command: 'x' } }))])('are refused when they are not well given: %j', (given) => {
    expect(start('codex', given)).toThrow(expect.objectContaining({ code: 'invalid_options' }));
  });

  it('never have a value in what is said of them', () => {
    expect(start('codex', { web: { command: 'x', env: { KEY: 'sk-1\0' } } })).toThrow(expect.not.objectContaining({ message: expect.stringContaining('sk-1') }));
  });

  it('are only for the agents that take them, and not with what would undo them', () => {
    for (const id of ['claude-code', 'codex', 'opencode', 'muse', 'antigravity'] as const) expect(start(id, web)).not.toThrow();
    const open = createRunner({ id: 'other', can: { ...runner('muse', { path: '/x' }).can, mcpServers: false }, open: () => Promise.reject(new Error('no')), models: async () => [] });
    const other = (mcpServers: RunOptions['mcpServers']) => () => open.run({ cwd: '/', gate: 'ungated', prompt: '', mcpServers });
    expect(other(web)).toThrow(expect.objectContaining({ code: 'no_mcp_servers' })); expect(other({})).not.toThrow();
    expect(start('codex', web, { userSetup: true })).toThrow(/userSetup/); expect(start('codex', web, { readOnly: true })).toThrow(/readOnly/);
  });

  it('are shown by the app\'s names, and nothing else is taken for one', () => {
    const servers = new AppServers({ a: { command: 'x' }, 'a-b': { command: 'x' } });
    expect(servers.shown('mcp__yoke_app_a__b__c', { q: 1 })).toEqual({ tool: 'mcp__a__b__c', input: { q: 1 } });
    expect(servers.shown('mcp__yoke_app_a_b__c', {}).tool).toBe('mcp__a-b__c');
    expect(servers.plain('yoke_app_a_b: gone, yoke_app_a: no')).toBe('a-b: gone, a: no');
    expect(servers.shown('read', { server: 'yoke_app_a_b', uri: 'x' })).toEqual({ tool: 'read', input: { server: 'a-b', uri: 'x' } });
    for (const tool of ['mcp__yoke_app_c__d', 'mcp__yoke_app_a', 'Bash']) expect(servers.shown(tool, { server: 'other' })).toEqual({ tool, input: { server: 'other' } });
  });

  it('are told apart in OpenCode, which puts one `_` after the server', () => {
    const servers = new AppServers({ a: { command: 'x' }, 'a-b': { command: 'x' } }, true);
    expect([...servers.all.keys()]).toEqual(['yoke_app_a', 'yoke_app_a-b']);
    expect(servers.shown('yoke_app_a_b_c', {}).tool).toBe('mcp__a__b_c'); expect(servers.shown('yoke_app_a-b_c', {}).tool).toBe('mcp__a-b__c');
    expect(servers.shown('yoke_get_price', {}).tool).toBe('yoke_get_price');
    expect(servers.shown('yoke_app_a-b_c', { server: 'yoke_app_a' })).toEqual({ tool: 'mcp__a-b__c', input: { server: 'yoke_app_a' } });
  });
});
