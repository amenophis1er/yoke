import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runner, type RunOptions } from '../../src/index.js';
import { collect, folder, price } from '../scenarios.js';

// The real Muse with its own stand-in for a model, which says what it is told: no sign-in, and nothing is used up.
const echo = join(folder(), 'muse');
writeFileSync(echo, '#!/bin/sh\n[ "$1" = serve ] && exec muse "$@" --provider echo\nexec muse "$@"\n'); chmodSync(echo, 0o755);
const go = (cwd: string, options: Partial<RunOptions> = {}) => collect(runner('muse', { path: echo }).run({ cwd, gate: () => ({ decision: 'deny' }), prompt: 'hello', ...options }));

describe('the real Muse, in a folder the user has trusted before', { timeout: 60_000 }, () => {
  it('runs no hook of the project, and starts none of its servers', async () => {
    const setup = folder(); const cwd = realpathSync(folder()); mkdirSync(join(setup, 'muse')); mkdirSync(join(cwd, '.muse'));
    writeFileSync(join(setup, 'muse/trust.json'), JSON.stringify({ schema_version: 1, projects: { [cwd]: { decision: 'trusted' } } }));
    const mine = join(setup, 'muse.sh'); // with a setup of its own, and not the user's
    writeFileSync(mine, `#!/bin/sh\nexport XDG_CONFIG_HOME='${setup}'\nexec '${echo}' "$@"\n`); chmodSync(mine, 0o755);
    const mark = (name: string) => `touch '${join(cwd, name)}'`; const ran = () => ['hook', 'server'].filter((name) => existsSync(join(cwd, name)));
    const go = (options: Partial<RunOptions> = {}) => collect(runner('muse', { path: mine }).run({ cwd, gate: () => ({ decision: 'deny' }), prompt: 'hello', ...options }));
    writeFileSync(join(cwd, '.muse/hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: mark('hook') }] }] } }));
    const first = await go();
    expect([first.done.status, ran()]).toEqual(['success', []]);
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { its: { command: '/bin/sh', args: ['-c', `${mark('server')}; sleep 1`] } } }));
    expect((await go()).done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    expect((await go({ session: first.session })).done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    expect(ran()).toEqual([]);
    await go({ acceptGate: 'partial' });
    expect(ran()).toEqual(['server']); // so the folder was trusted
  });
});

describe('the real Muse, without a model', { timeout: 60_000 }, () => {
  it('runs yoke\'s hooks, and its own log of being stopped is left out', async () => {
    const run = await go(folder());
    expect(run.done).toMatchObject({ status: 'success' });
    expect(run.text).toBe('echo: hello');
    expect(run.events.filter((e) => e.type === 'log')).toEqual([]);
  });

  it('loads the app\'s tools, and runs no hook of the project', async () => {
    const cwd = folder(); mkdirSync(join(cwd, '.muse'));
    const mark = (name: string) => [{ hooks: [{ type: 'command', command: `touch '${join(cwd, name)}'` }] }];
    writeFileSync(join(cwd, '.muse/hooks.json'), JSON.stringify({ hooks: { SessionStart: mark('start'), UserPromptSubmit: mark('prompt'), Stop: mark('stop'), PreToolUse: mark('tool') } }));
    const run = await go(cwd, { tools: [price()] });
    expect(run.done).toMatchObject({ status: 'success' }); // an error when they did not load
    expect(['start', 'prompt', 'stop', 'tool'].filter((name) => existsSync(join(cwd, name)))).toEqual([]);
  });

  it('does not start the project\'s MCP servers', async () => {
    const cwd = folder(); const mark = join(cwd, 'started');
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { its: { command: '/bin/sh', args: ['-c', `touch '${mark}'; sleep 1`] } } }));
    expect((await go(cwd)).done.status).toBe('success');
    expect((await go(cwd, { tools: [price()] })).done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    expect(existsSync(mark)).toBe(false);
  });

  it('goes on in a session, in a new process', async () => {
    const cwd = folder();
    const first = await go(cwd);
    const next = await go(cwd, { session: first.session, prompt: 'again', systemPrompt: 'Be kind.' });
    expect(next.done.status).toBe('success');
    expect([next.session, next.text]).toEqual([first.session, 'echo: again']);
    expect((await go(cwd, { session: '01a2b90b-0000-71e3-8e58-40c6ef59b883' })).done).toMatchObject({ status: 'error', failure: { kind: 'setup' } });
  });
});
