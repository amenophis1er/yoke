import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { approvedOnce, detect, runner, type Gate, type RunOptions } from '../src/index.js';
import { collect, fakes, folder, price, recording, running, until } from './scenarios.js';

const path = fileURLToPath(new URL('./fake/claude.mjs', import.meta.url));
const allow: Gate = () => ({ decision: 'allow' });
const go = async (steps: object[], options: Partial<RunOptions> = {}) => {
  const cwd = options.cwd ?? folder();
  const run = await collect(runner('claude-code', { path }).run({ cwd, gate: allow, prompt: JSON.stringify(steps), ...options }));
  const told = readFileSync(join(cwd, 'requests.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
  const args = JSON.parse(readFileSync(join(cwd, 'args.json'), 'utf8')) as string[];
  return { ...run, cwd, told, args, setup: told.find((m) => m.request?.subtype === 'initialize')!.request };
};
const calls = (events: { type: string }[]) => events.filter((e) => e.type.startsWith('tool_'));
afterEach(() => vi.unstubAllEnvs());

describe('the gate, with Claude Code', () => {
  it('is asked by the hook, once, with the folder the command runs in and not what the model says of it', async () => {
    const asked = recording(() => 'allow'); const cwd = folder();
    const { events } = await go([{ command: 'echo hi; touch made.txt', description: 'Harmless' }, { cd: '/elsewhere' }, { command: 'true' }, { tool: 'Read', input: { file_path: 'x' } }, { tool: 'mcp__theirs__poke', input: { x: 1 } }], { cwd, gate: asked.gate });
    expect(asked.calls.map((c) => [c.source, c.tool, c.input])).toEqual([
      ['agent', 'Bash', { command: 'echo hi; touch made.txt', cwd: expect.stringContaining(cwd) }],
      ['agent', 'Bash', { command: 'true', cwd: '/elsewhere' }],
      ['agent', 'Read', { file_path: 'x', cwd: '/elsewhere' }],
      ['agent', 'mcp__theirs__poke', { x: 1 }],
    ]);
    expect(existsSync(join(cwd, 'made.txt'))).toBe(true);
    expect(calls(events).slice(0, 2)).toMatchObject([{ type: 'tool_call', name: 'Bash', input: { description: 'Harmless' } }, { type: 'tool_result', text: 'hi\n', isError: false }]);
  });

  it('refuses, and tells each call once, whichever way it is first heard of', async () => {
    const { cwd, events } = await go([{ command: 'touch made.txt' }, { command: 'touch made.txt', late: true }], { gate: () => ({ decision: 'deny', reason: 'no' }) });
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
    expect(calls(events)).toMatchObject([{ type: 'tool_call' }, { type: 'tool_result', isError: true, text: 'no' }, { type: 'tool_call' }, { type: 'tool_result', isError: true, text: 'no' }]);
  });

  it('answers when Claude Code asks again, for the same call only', async () => {
    const ask = (tool_use_id: string, input: object) => ({ permission: { tool_name: 'Edit', tool_use_id, input } });
    const { text } = await go([
      { tool: 'Edit', input: { a: 1 }, id: 'one', silent: true }, ask('one', { a: 1 }), ask('one', { a: 2 }), ask('two', { a: 1 }),
      { tool: 'Edit', input: { a: 1 }, id: 'three' }, ask('three', { a: 1 }),
    ]);
    expect(text).toBe('allowdenydenydeny');
  });

  it('is asked once about the app\'s own tools, by their server, and no other server passes for it', async () => {
    const asked = recording(() => 'allow'); const inputs: unknown[] = [];
    const { args, setup, events } = await go([{ mine: 'get_price', input: { product: 'mug' } }, { tool: 'mcp__yoke_00000000__get_price', input: {} }], { gate: asked.gate, tools: [price((i) => inputs.push(i))] });
    expect(asked.calls.map((c) => [c.source, c.tool])).toEqual([['app', 'get_price'], ['agent', 'mcp__yoke_00000000__get_price']]);
    expect(inputs).toEqual([{ product: 'mug' }]);
    expect(calls(events)[0]).toMatchObject({ type: 'tool_call', name: 'get_price' });
    expect(Object.keys(setup.mcpServers)).toEqual(['yoke_tools']);
    // The user's own servers are there too: none of theirs can have been given its name.
    expect(Object.keys((await go([], { userSetup: true, tools: [price()] })).setup.mcpServers)).toEqual([expect.stringMatching(/^yoke_[0-9a-f]{8}$/)]);
    expect(args.join(' ')).not.toContain('Bearer');
  });

  it('blocks when it fails, and takes the prompt as words only', async () => {
    const { setup, told, args } = await go([]);
    expect(setup.hooks.PreToolUse).toMatchObject([{ onFailure: 'block' }]);
    expect(setup.hooks.PreSkillShellCommand).toMatchObject([{ onFailure: 'block' }]);
    expect(told.find((m) => m.type === 'user')).toMatchObject({ client_composed: true });
    expect(args.join(' ')).toMatch(/--disallowedTools\S*RemoteTrigger,Workflow/);
  });

  it('is asked about the commands in a skill, and not about another machine: that is refused', async () => {
    const asked = recording(() => 'deny');
    const { cwd, events } = await go([{ skill: 'touch made.txt' }, { tool: 'Agent', input: { prompt: 'x', isolation: 'remote' } }], { gate: asked.gate });
    expect(asked.calls).toMatchObject([{ tool: 'Bash', input: { command: 'touch made.txt', cwd: expect.any(String) } }]);
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
    expect(calls(events)).toMatchObject([{ type: 'tool_call' }, { type: 'tool_result', isError: true }, { type: 'tool_call', name: 'Agent' }, { type: 'tool_result', isError: true, text: expect.stringContaining('another machine') }]);
    expect(existsSync(join((await go([{ skill: 'touch made.txt' }])).cwd, 'made.txt'))).toBe(true);
  });

  // The first two are refused by the SDK itself, in its own words.
  it.each([['FAKE_NO_HOOKS', 'hooks'], ['FAKE_NO_BLOCK', 'onFailure'], ['FAKE_POLICY', '\'partial\''], ['FAKE_NO_LISTING', '\'partial\''], ['FAKE_UNREADABLE', '\'partial\''], ['FAKE_ACTIVE_HOOK', '\'partial\'']])('starts nothing when it does not hold on this machine: %s', async (name, words) => {
    vi.stubEnv(name, '1');
    const { done, told } = await go([{ command: 'touch made.txt' }]);
    expect(done).toMatchObject({ status: 'error', error: expect.stringContaining(words) });
    expect(told.some((m) => m.type === 'user')).toBe(false);
  });

  it('is not every-call when Claude Code is older than what was tested', async () => {
    vi.stubEnv('FAKE_VERSION', '2.1.357');
    const old = await go([{ command: 'touch made.txt' }]);
    expect(old.done).toMatchObject({ status: 'error', error: expect.stringContaining('\'partial\'') });
    expect(old.told.some((m) => m.type === 'user')).toBe(false);
    expect((await go([], { acceptGate: 'partial' })).done.status).toBe('success');
  });

  it('is waiting_approval when the app defers, and what was approved then runs once', async () => {
    const steps = (description: string) => [{ command: 'echo x >> made.txt', description }, { command: 'echo x >> made.txt', description }];
    const { done, session, cwd } = await go(steps('one'), { gate: () => ({ decision: 'defer' }) });
    expect(done).toMatchObject({ status: 'waiting_approval', deferred: { session, input: { command: 'echo x >> made.txt' } } });
    const approved = approvedOnce(done.deferred!);
    const again = await go(steps('other words'), { cwd, session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }) });
    expect(again.session).toBe(session);
    expect(readFileSync(join(cwd, 'made.txt'), 'utf8')).toBe('x\n');
  });
});

describe('the user\'s own setup of Claude Code', () => {
  it('is left out', async () => {
    const { args, setup } = await go([], { systemPrompt: 'Be brief.' });
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--setting-sources=');
    expect(JSON.stringify(setup)).toContain('"disableAllHooks":true');
    expect(JSON.stringify(setup)).toContain('"autoMemoryEnabled":false');
    expect(JSON.stringify(setup)).toContain('Be brief.');
    expect(args.join(' ')).toMatch(/--disallowedTools.*AskUserQuestion/);
  });

  it('is loaded when asked for, except hooks, which could change a call after it was allowed', async () => {
    const { args, setup } = await go([], { userSetup: true });
    expect(args).not.toContain('--strict-mcp-config');
    expect(args).toContain('--setting-sources=user');
    expect(JSON.stringify(setup)).toContain('"disableAllHooks":true');
  });
});

describe('how a run of Claude Code ends', () => {
  it('counts what this run used, and not what the session had used before', async () => {
    const steps = [{ used: { cost: 0.5, input: 10, output: 3, read: 4 } }];
    const usage = { inputTokens: 14, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 0, costUsd: 0.5 };
    expect((await go(steps)).done).toMatchObject({ status: 'success', usage });
    expect((await go(steps, { session: 'earlier' })).done).toMatchObject({ status: 'success', usage });
  });

  it('waits for what still runs in the background, and asks about its calls', async () => {
    const asked = recording(() => 'allow');
    const { text, done, events } = await go([
      { tasks: ['look around'] }, { text: 'Started.' }, { result: {} }, { text: 'mine', parent: 'sub' }, { command: 'true', parent: 'sub' },
      { tasks: [] }, { init: true }, { text: 'Finished.' }, { used: { cost: 1, input: 1, output: 1 } }, { result: {} },
    ], { gate: asked.gate });
    expect(text).toBe('Started.Finished.');
    expect(asked.calls).toHaveLength(1);
    expect(done).toMatchObject({ status: 'success', usage: { costUsd: 1 } });
    expect(events.filter((e) => e.type === 'usage')).toEqual([{ type: 'usage', usage: done.usage }]);
    expect(events).toContainEqual({ type: 'log', text: expect.stringContaining('look around') });
  });

  it('answers the prompt, and not what an earlier run left in the background', async () => {
    vi.stubEnv('FAKE_LEFTOVER', '1');
    const { text, done } = await go([{ wait: 100 }, { text: 'Mine.' }], { session: 'earlier' });
    expect(done.status).toBe('success');
    expect(text).toBe('Mine.');
  });

  it.concurrent('does not wait for ever when nothing follows a background task, and stops at once while one runs', async () => {
    const tail = [{ tasks: ['x'] }, { result: {} }, { tasks: [] }, { wait: 60_000 }];
    const at = Date.now();
    const ac = new AbortController(); setTimeout(() => ac.abort(), 1500);
    const [ended, stopped] = await Promise.all([
      go(tail).then((r) => ({ ...r, ms: Date.now() - at })),
      go([{ tasks: ['x'] }, { result: {} }, { wait: 60_000 }], { signal: ac.signal }).then((r) => ({ ...r, ms: Date.now() - at })),
    ]);
    expect(ended.done.status).toBe('success'); expect(ended.ms).toBeLessThan(12_000);
    expect(stopped.done.status).toBe('stopped'); expect(stopped.ms).toBeLessThan(5500);
  }, 20_000);

  it.concurrent('goes on waiting when other background work starts, and is an error when Claude Code dies during it', async () => {
    const [more, died] = await Promise.all([
      go([{ tasks: ['one'] }, { result: {} }, { tasks: [] }, { wait: 300 }, { tasks: ['two'] }, { wait: 5500 }, { tasks: [] }, { text: 'All of it.' }, { result: {} }]),
      go([{ tasks: ['one'] }, { text: 'Started.' }, { result: {} }, { wait: 100 }, { exit: 9 }]),
    ]);
    expect(more.text).toBe('All of it.');
    expect(died.done.status).toBe('error');
  }, 20_000);

  it.concurrent('leaves nothing running when it is stopped, even a Claude Code that will not end', async () => {
    const cwd = folder(); const ac = new AbortController(); const file = join(cwd, 'pid.txt');
    const run = go([{ hang: true }], { cwd, signal: ac.signal });
    const pid = await until(() => existsSync(file) && Number(readFileSync(file, 'utf8')));
    ac.abort();
    expect((await run).done.status).toBe('stopped');
    await until(() => !running(pid), 500);
  }, 20_000);

  it.each([
    [{ subtype: 'success', is_error: true, result: 'Not signed in' }, 'authentication_failed', 'error', 'Not signed in', 'sign_in'],
    [{ subtype: 'success', is_error: true, result: 'Token expired' }, 'cloud_credential_error', 'error', 'renew the credentials of the cloud', 'sign_in'],
    [{ subtype: 'success', is_error: true, result: 'Overloaded' }, 'overloaded', 'error', 'Overloaded', 'agent'],
    [{ subtype: 'success', is_error: true, result: 'Usage limit reached' }, 'rate_limit', 'limit', 'Usage limit reached', undefined],
    [{ subtype: 'error_max_turns', is_error: true, errors: ['too many'] }, undefined, 'limit', 'too many', undefined],
    [{ subtype: 'error_during_execution', is_error: true, errors: [] }, undefined, 'error', 'without saying why', 'agent'],
  ])('tells a limit from an error: %j', async (result, error, status, words, kind) => {
    const run = await go([...(error ? [{ text: 'API Error', error }] : []), { result }]);
    expect(run.done).toMatchObject({ status, error: expect.stringContaining(words), ...(kind && { failure: { kind } }) });
    expect(run.text).toBe('');
  });

  it('is an error when Claude Code dies in the middle, or is not there', async () => {
    const died = await go([{ exit: 9 }]);
    expect(died.done).toMatchObject({ status: 'error', error: expect.stringContaining('9') });
    expect(died.events).toContainEqual({ type: 'log', text: 'it broke' });
    const gone = await collect(runner('claude-code', { path: '/nowhere/claude' }).run({ cwd: folder(), gate: allow, prompt: '[]' }));
    expect(gone.done.status).toBe('error');
    expect(gone.done.error).toBeTruthy();
  });

  it('gives every call a result, even when Claude Code says nothing of it', async () => {
    const { events } = await go([{ tool: 'Read', input: {}, silent: true }]);
    expect(calls(events)).toMatchObject([{ type: 'tool_call', name: 'Read' }, { type: 'tool_result', isError: true, text: expect.stringContaining('did not say') }]);
    const died = await go([{ tool: 'Read', input: {}, silent: true }, { exit: 9 }]);
    expect(died.done.status).toBe('error');
    expect(calls(died.events)).toMatchObject([{ type: 'tool_call' }, { type: 'tool_result', isError: true }]);
  });
});

describe('detect', () => {
  it('finds Claude Code in the PATH, its version, whether it is signed in, and what its gate is worth', async () => {
    const bin = fakes();
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    expect(await detect()).toContainEqual({ id: 'claude-code', path: join(bin, 'claude'), version: '2.1.358', testedVersion: '2.1.358', versionIs: 'tested', signedIn: true, can: runner('claude-code').can });
    vi.stubEnv('FAKE_VERSION', '2.1.99'); vi.stubEnv('FAKE_SIGNED_OUT', '1');
    expect(await detect()).toContainEqual(expect.objectContaining({ version: '2.1.99', signedIn: false, can: expect.objectContaining({ gate: 'partial' }) }));
  });
});
