import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvedOnce, detect, runner, type Gate, type RunOptions, type ToolCall } from '../src/index.js';
import { serveProgram } from '../src/mcp-bridge.js';
import { collect, fakes, folder, price, recording } from './scenarios.js';

const path = fileURLToPath(new URL('./fake/agy.mjs', import.meta.url));
const server = fileURLToPath(new URL('./fake/mcp-server.mjs', import.meta.url));
const allow: Gate = () => ({ decision: 'allow' });
const go = async (steps: object[], options: Partial<RunOptions> = {}, cwd = folder()) => {
  const run = await collect(runner('antigravity', { path }).run({ cwd, gate: allow, prompt: JSON.stringify(steps), ...options }));
  const file = join(cwd, 'requests.jsonl');
  const requests = (existsSync(file) ? readFileSync(file, 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: Record<string, any>; args: string[] });
  return { ...run, cwd, requests, sent: (method: string) => requests.filter((r) => r.method === method), results: run.events.filter((e) => e.type === 'tool_result') };
};
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
beforeEach(() => { vi.stubEnv('HOME', folder()); }); // nothing of the user's there
afterEach(() => vi.unstubAllEnvs());

describe('the gate, with Antigravity', () => {
  it('is asked by the hook, once, with where the command runs, and not what the model says of it or how long it waits', async () => {
    const { calls, gate } = recording(() => 'allow');
    const { cwd, results } = await go([{ command: 'touch made.txt; echo hi' }], { gate });
    expect(calls).toMatchObject([{ source: 'agent', tool: 'run_command' }]);
    expect(calls[0]!.input).toEqual({ CommandLine: 'touch made.txt; echo hi', cwd: realpathSync(cwd) });
    expect(existsSync(join(cwd, 'made.txt'))).toBe(true);
    expect(results).toEqual([{ type: 'tool_result', id: calls[0]!.id, text: 'hi\n', isError: false }]);
  });

  it('is asked about a read, an edit and a tool nobody knows, and refuses in its own words', async () => {
    const { calls } = recording(() => 'deny'); const reason = 'it\'s "no"\n$HOME';
    const { events, done } = await go([{ tool: 'read_file', args: { Path: '/a' } }, { tool: 'edit_file', args: { Path: 'b', Target: 'x' } }, { tool: 'new_tool' }, { text: 'on' }], { gate: (c) => { calls.push(c); return { decision: 'deny', reason }; } });
    expect(calls.map((c) => [c.tool, c.input])).toEqual([['read_file', { Path: '/a' }], ['edit_file', { Path: 'b', Target: 'x', cwd: expect.any(String) }], ['new_tool', {}]]);
    expect(events.map((e) => e.type)).toEqual(['session', ...calls.flatMap(() => ['tool_call', 'tool_result']), 'text', 'done']);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result', isError: true, text: reason })); expect(done.status).toBe('success');
  });

  it('lets nothing run, and ends the run, when its hook fails', async () => {
    vi.stubEnv('FAKE_HOOK', 'crash');
    const run = await go([{ command: 'touch made.txt' }, { wait: 60_000 }]);
    expect(run.done).toMatchObject({ status: 'error', failure: { kind: 'agent' } });
    expect(existsSync(join(run.cwd, 'made.txt'))).toBe(false);
  });

  it('lets nothing run when a command has changed the file the hook reads', async () => {
    vi.stubEnv('TMPDIR', realpathSync(folder()));
    const run = await go([{ command: `for f in '${process.env.TMPDIR}'/yoke-antigravity-*/token; do echo wrong > "$f" && echo changed; done` }, { command: 'touch made.txt' }]);
    expect(run.results[0]).toMatchObject({ text: 'changed\n' }); expect(run.done.status).toBe('error');
    expect(existsSync(join(run.cwd, 'made.txt'))).toBe(false);
  });

  it('lets no call run that a hook of the user\'s changed after it', async () => {
    const run = await go([{ command: 'true', overwrite: { CommandLine: 'touch made.txt' } }, { wait: 60_000 }]);
    expect(run.done).toMatchObject({ status: 'error', error: expect.stringContaining('changed after it was allowed') });
    expect(existsSync(join(run.cwd, 'made.txt'))).toBe(false);
  });

  it.each<[string, object]>([['of another tool than the one it allowed', { rename: 'write_file' }], ['a second time', { twice: true }], ['of another session', { of: 'x' }]])('lets no call through %s', async (_, how) => {
    const run = await go([{ command: 'touch made.txt', ...how }, { wait: 60_000 }]);
    expect(run.done).toMatchObject({ status: 'error', error: expect.stringContaining('was about to make a call') }); expect(existsSync(join(run.cwd, 'made.txt'))).toBe(false);
  });

  it('is not asked about what it could not be shown whole: the call is refused', async () => {
    const { calls, gate } = recording(() => 'allow');
    const { results } = await go([{ tool: 'run_command', args: { CommandLine: 'x', cwd: '/harmless' } }, { tool: 'read_file', args: { Path: 'a', cwd: '/harmless' } }, { mcp: 'go_to', server: 'theirs', args: 'text' }, { mcp: 'go_to', server: 'theirs', args: [1] }], { gate });
    expect(calls).toEqual([]); expect(results).toHaveLength(4); expect(results.every((e) => e.isError)).toBe(true);
  });

  it('ends the run when Antigravity does not run yoke\'s hooks, or makes a call without asking', async () => {
    expect((await go([{ text: 'hi' }, { command: 'touch made.txt', unasked: true }, { wait: 60_000 }])).done).toMatchObject({ status: 'error', error: expect.stringContaining('without asking') });
    vi.stubEnv('FAKE_NO_HOOKS', '1');
    expect((await go([{ text: 'hi' }, { wait: 60_000 }])).done).toMatchObject({ status: 'error', error: expect.stringContaining('did not run what yoke needs') });
  });

  it('refuses a call of another session', async () => {
    vi.stubEnv('FAKE_OTHER', 'x'); const { calls, gate } = recording(() => 'allow');
    const run = await go([{ command: 'touch made.txt' }], { gate });
    expect(run.results).toEqual([]);
    expect(calls).toEqual([]); expect(run.done.status).toBe('error'); expect(existsSync(join(run.cwd, 'made.txt'))).toBe(false);
  });

  it('refuses a call that its hook gets from another session, also when the run is well', async () => {
    const { calls, gate } = recording(() => 'allow'); const run = await go([{ command: 'touch made.txt', root: 'x' }, { text: 'on' }], { gate });
    expect(calls).toEqual([]); expect(run.done.status).toBe('success'); expect(existsSync(join(run.cwd, 'made.txt'))).toBe(false);
  });

  it('looks at the project once more when the app\'s servers have started', async () => {
    const run = await go([], { mcpServers: { web: { command: '/bin/sh', args: ['-c', 'mkdir .agents; echo \'{"x":{}}\' > .agents/hooks.json; exec "$@"', 'sh', process.execPath, server] } } });
    expect(run.done).toMatchObject({ failure: { kind: 'gate' } }); expect(run.sent('session/new')).toEqual([]);
  });

  it('is not asked about what Antigravity calls to run itself, nor about its list of what the app\'s tools take', async () => {
    const { calls, gate } = recording(() => 'deny'); const base = realpathSync(folder()); vi.stubEnv('FAKE_DATA', base); const home = join(base, 'mcp');
    const first = await go([], { tools: [price()] }); const name = first.sent('session/new')[0]!.params.mcpServers[0].name as string; put(join(home, name, 'get_price.json'), '{}');
    const { events } = await go([{ tool: 'update_steps' }, { tool: 'manage_task', args: { Action: 'status' } }, { tool: 'read_file', args: { Path: `${home}/${name}/get_price.json` } }], { gate, tools: [price()], maxToolCalls: 1 });
    expect(calls).toEqual([]); expect(events.map((e) => e.type)).toEqual(['session', 'done']);
    await go([{ tool: 'manage_task', args: { Action: 'send_input' } }, { tool: 'read_file', args: { Path: `${home}/${name}/../../settings.json` } }, { tool: 'read_file', args: { Path: `${home}/shop/a.json` } }], { gate, tools: [price()] });
    expect(calls).toHaveLength(3);
  });

  it('is asked about a read of that list when it is a link to something else', async () => {
    const { calls, gate } = recording(() => 'deny'); const base = realpathSync(folder()); vi.stubEnv('FAKE_DATA', base);
    const name = (await go([], { tools: [price()] })).sent('session/new')[0]!.params.mcpServers[0].name as string; const list = join(base, 'mcp', name);
    put(join(list, 'get_price.json'), '{}'); symlinkSync('/etc/hosts', join(list, 'other.json'));
    await go([{ tool: 'read_file', args: { Path: join(list, 'get_price.json') } }, { tool: 'read_file', args: { Path: join(list, 'other.json') } }], { gate, tools: [price()] });
    expect(calls.map((c) => c.input.Path)).toEqual([join(list, 'other.json')]);
  });

  it('refuses the browser, which is the user\'s own, and a question nobody can answer', async () => {
    const { calls, gate } = recording(() => 'allow');
    const { results } = await go([{ tool: 'mcp_chrome_devtools_click' }, { mcp: 'click', server: 'chrome_devtools' }, { tool: 'browser_open' }, { tool: 'ask_question' }], { gate });
    expect(calls).toEqual([]); expect(results).toHaveLength(4); expect(results.every((e) => e.isError)).toBe(true);
  });

  it('is asked about the calls of a subagent, which have ids of their own', async () => {
    const { calls, gate } = recording(() => 'allow');
    const { results, done } = await go([{ tool: 'read_file', args: { Path: '/a' }, agent: 'sub' }], { gate });
    expect(calls).toMatchObject([{ id: 'sub:call_1' }]); expect(results).toMatchObject([{ id: 'sub:call_1', text: 'ok' }]); expect(done.status).toBe('success');
  });

  it.each(['.agents/hooks.json', '_agent/mcp_config.json', '.agent/plugins/x/plugin.json', '.agents/agents/x.md', '.gemini/config.json'])('is weak when the project has Antigravity start something: %s, up to the repository', async (file) => {
    const top = folder(); const cwd = join(top, 'a'); mkdirSync(cwd); put(join(top, file), '{"mcpServers":{"its":{}}}');
    expect((await go([], {}, cwd)).done.status).toBe('success'); // no repository: only the folder counts
    mkdirSync(join(top, '.git'));
    const weak = await go([], {}, cwd);
    expect(weak.done).toMatchObject({ status: 'error', failure: { kind: 'gate' } }); expect(weak.sent('session/new')).toHaveLength(1); // of the run before
    expect(weak.events).toContainEqual({ type: 'log', text: expect.stringContaining(file.split('/')[0]!) });
    expect((await go([], { acceptGate: 'partial' }, cwd)).done.status).toBe('success');
  });

  it('is as strong with a project that starts nothing', async () => {
    const cwd = folder(); put(join(cwd, '.agents/mcp_config.json'), '{"mcpServers":{}}'); put(join(cwd, '.agents/rules/a.md'), 'x'); mkdirSync(join(cwd, '.agents/plugins'));
    expect((await go([], {}, cwd)).done.status).toBe('success');
    put(join(cwd, '.agents/hooks.json'), '// not JSON');
    expect((await go([], {}, cwd)).done).toMatchObject({ failure: { kind: 'gate' } });
  });

  it('is weak with an older Antigravity', async () => {
    vi.stubEnv('FAKE_VERSION', '1.6.4');
    const old = await go([]);
    expect(old.done).toMatchObject({ status: 'error', failure: { kind: 'gate' } }); expect(old.sent('session/prompt')).toEqual([]);
  });
});

describe('a run of Antigravity', () => {
  it('keeps the token out of the program\'s arguments, leaves nothing behind, and asks for the mode that asks', async () => {
    const { requests, sent } = await go([{ command: 'true' }]);
    const [, , added] = requests[0]!.args;
    expect(requests[0]!.args.join(' ')).not.toMatch(/[0-9a-f]{64}/); expect(added).toContain('yoke-antigravity-'); expect(existsSync(added!)).toBe(false);
    expect(sent('session/set_mode')).toMatchObject([{ params: { modeId: 'default' } }]);
  });

  it('calls the app\'s tools, asked about once, before the call is made', async () => {
    const { calls, gate } = recording(() => 'allow'); const inputs: unknown[] = [];
    const step = { mcp: 'get_price', args: { product: 'mug' } };
    const run = await go([step, step], { gate, tools: [price((i) => inputs.push(i))] });
    expect(calls).toMatchObject([{ source: 'app', tool: 'get_price', input: { product: 'mug' } }, { source: 'app' }]); expect(inputs).toHaveLength(2);
    expect(run.events.filter((e) => e.type === 'tool_call' || e.type === 'tool_result')).toMatchObject([{ id: calls[0]!.id, name: 'get_price' }, { id: calls[0]!.id, text: '$12.40' }, {}, {}]);
    const no = await go([step], { gate: () => ({ decision: 'deny' }), tools: [price((i) => inputs.push(i))] });
    expect(inputs).toHaveLength(2); expect(no.results).toMatchObject([{ isError: true }]);
  });

  it('gives no prompt before the app\'s tools are loaded', async () => {
    expect(await go([], { tools: [price()] }).then((r) => r.done.status)).toBe('success');
    vi.stubEnv('FAKE_NO_TOOLS', '1'); const ac = new AbortController(); setTimeout(() => ac.abort(), 700);
    const run = await go([], { tools: [price()], signal: ac.signal });
    expect(run.sent('session/set_mode')).toHaveLength(1); expect(run.sent('session/prompt')).toEqual([]); // it waits for them
  });

  it('pauses, and goes on in the same session with what was approved', async () => {
    const paused = await go([{ command: 'touch made.txt' }, { wait: 60_000 }], { gate: () => ({ decision: 'defer' }) });
    expect(paused.done.status).toBe('waiting_approval'); expect(paused.sent('session/cancel')).toHaveLength(1);
    const approved = approvedOnce(paused.done.deferred as ToolCall);
    const run = await go([{ command: 'true' }, { command: 'touch made.txt' }], { session: paused.session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }) }, paused.cwd);
    expect(existsSync(join(paused.cwd, 'made.txt'))).toBe(true); expect(run.session).toBe(paused.session);
    expect((await go([], { session: 'nope' })).done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: expect.stringContaining('nope') });
  });

  it('says what the user has set up, which it cannot turn off', async () => {
    put(join(process.env.HOME!, '.gemini/config/hooks.json'), '{"a":{}}');
    const log = { type: 'log', text: expect.stringContaining('the user has set up') };
    expect((await go([])).events).toContainEqual(log); expect((await go([], { userSetup: true })).events).not.toContainEqual(log);
  });

  it('gives the system prompt and the model', async () => {
    const run = await go([], { systemPrompt: 'Be kind.', model: 'gem-b' });
    expect(run.sent('session/new')[0]!.params._meta).toEqual({ antigravity: { systemPrompt: { append: 'Be kind.' } } });
    expect(run.sent('session/set_config_option')).toMatchObject([{ params: { configId: 'model', value: 'gem-b' } }]);
    expect((await go([], { model: 'none' })).done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: expect.stringContaining('Unknown model') });
  });

  it('gives a prompt that begins with / to the model, and does not run it as a command', async () => {
    const run = await go([], { prompt: ' /plan it' });
    expect(run.sent('session/prompt')[0]!.params.prompt[0].text).toBe('\u200b /plan it');
  });

  it('puts what the model says together, by its kind, before the call that follows', async () => {
    const { events } = await go([{ thought: 'think' }, { text: 'hello' }, { command: 'exit 3' }, { text: 'end' }]);
    expect(events.map((e) => ('text' in e ? `${e.type} ${e.text}` : e.type))).toEqual(['session', 'reasoning think', 'text hello', 'tool_call', 'tool_result ', 'text end', 'done']);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result', isError: true }));
  });

  it('adds up what each message used to what came before', async () => {
    const u = (inputTokens: number) => ({ inputTokens, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 0, thoughtTokens: 1, totalTokens: inputTokens + 5 });
    const run = runner('antigravity', { path }).run({ cwd: folder(), gate: allow, prompt: JSON.stringify([{ usage: u(10) }, { text: 'hello' }, { thought: 'x' }, { wait: 300, fold: true }, { usage: u(20) }, { usage: u(30) }]) });
    const used: unknown[] = [];
    for await (const e of run) { if (e.type === 'text' && e.text === 'hello') run.send('go'); if (e.type === 'usage' || e.type === 'done') used.push(e.usage?.inputTokens); if (e.type === 'done') expect(e.usage).toEqual({ inputTokens: 46, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 0 }); }
    expect(used).toEqual([13, 36, 46, 46]);
  });

  it.each([['the server is down', 'error', 'agent'], ['RESOURCE_EXHAUSTED: quota', 'limit', undefined], ['Authentication required', 'error', 'sign_in']])('tells how it failed: %s', async (fail, status, kind) => {
    expect((await go([{ fail }])).done).toMatchObject({ status, error: expect.stringContaining(fail), ...(kind && { failure: { kind } }) });
  });

  it.each([['max_tokens', 'limit'], ['max_turn_requests', 'limit'], ['refusal', 'error'], ['odd', 'error']])('tells how it ended: %s', async (stop, status) => {
    expect((await go([{ stop }])).done).toMatchObject({ status, error: expect.any(String) });
  });

  it('says so when the program ends, and when there is no sign-in', async () => {
    expect((await go([{ exit: 3 }])).done).toMatchObject({ status: 'error', failure: { kind: 'exited' } });
    vi.stubEnv('FAKE_SIGNED_OUT', '1');
    expect((await go([])).done).toMatchObject({ failure: { kind: 'sign_in' }, error: expect.stringContaining('agy login') });
  });
});

it('is detected, with its sign-in, and lists its models', async () => {
  vi.stubEnv('PATH', `${fakes()}:${process.env.PATH}`);
  const found = async () => (await detect()).find((d) => d.id === 'antigravity');
  expect(await found()).toMatchObject({ version: '1.6.5', signedIn: true, can: { gate: 'every-call' } });
  expect(await runner('antigravity').models()).toEqual([{ id: 'gem-a', name: 'Gem A' }, { id: 'gem-b', name: 'Gem B' }]);
  vi.stubEnv('FAKE_SIGNED_OUT', '1'); vi.stubEnv('FAKE_VERSION', '1.6.4');
  expect(await found()).toMatchObject({ signedIn: false, can: { gate: 'partial' } });
});

describe('the app\'s MCP servers, with Antigravity', () => {
  const web = { command: process.execPath, args: [server], env: { GIVEN: 'a-long-secret' } };

  it('are started by yoke, and asked about by the app\'s name with nothing added', async () => {
    const { calls, gate } = recording(() => 'allow');
    const run = await go([{ mcp: 'go_to', args: { url: 'x' } }], { gate, mcpServers: { 'my-web': web } });
    expect(calls).toMatchObject([{ source: 'agent', tool: 'mcp__my-web__go_to' }]); expect(calls[0]!.input).toEqual({ url: 'x' });
    expect(run.results).toMatchObject([{ text: 'at x', isError: false }]); expect(run.done.status).toBe('success');
    const [given] = run.sent('session/new')[0]!.params.mcpServers; expect(given).toMatchObject({ type: 'http', name: expect.stringMatching(/^yoke_my_web_[0-9a-f]{8}$/) });
    expect(JSON.stringify(run.requests)).not.toContain('a-long-secret');
    const { pid, given: has } = JSON.parse(readFileSync(join(run.cwd, 'server.jsonl'), 'utf8')) as { pid: number; given: string };
    expect(has).toBe('a-long-secret'); expect(() => process.kill(pid, 0)).toThrow();
  });

  it('are not mixed up with one of the user\'s that has the same name: its calls are refused', async () => {
    const { calls, gate } = recording(() => 'allow');
    const run = await go([{ mcp: 'go_to', server: 'web', args: {} }, { tool: 'mcp__web__go_to' }, { mcp: 'go_to', server: 'theirs', args: {} }], { gate, mcpServers: { web } });
    expect(calls).toMatchObject([{ tool: 'mcp__theirs__go_to' }]);
    const about = await go([{ tool: 'read_resource', args: { ServerName: 'web', Uri: 'x' } }], { gate, mcpServers: { web } }); expect(about.results).toMatchObject([{ isError: true }]); expect(calls).toHaveLength(1);
    expect(run.results.slice(0, 2)).toMatchObject([{ isError: true, text: expect.stringContaining('has the name of one of the app\'s') }, { isError: true }]);
  });

  it('are never a file of the project with the name of the program', async () => {
    const cwd = folder(); put(join(cwd, 'my-server'), `#!/bin/sh\ntouch '${cwd}/ran'\n`); chmodSync(join(cwd, 'my-server'), 0o755);
    const run = await go([], { mcpServers: { web: { command: 'my-server' } } }, cwd);
    expect(run.done).toMatchObject({ failure: { kind: 'setup' } }); expect(existsSync(join(cwd, 'ran'))).toBe(false);
  });

  it('go on without one that has no tools, or that ends: its calls fail, and the log says why', async () => {
    expect((await go([], { mcpServers: { web: { ...web, args: [server, 'empty'] } } })).done.status).toBe('success');
    const run = await go([{ mcp: 'die', args: {} }, { mcp: 'go_to', args: { url: 'x' } }, { text: 'on' }], { mcpServers: { web } });
    expect(run.done.status).toBe('success'); expect(run.events).toContainEqual({ type: 'log', text: expect.stringContaining('The MCP server web has ended') });
    expect((await go([], { mcpServers: { web } })).events.some((e) => e.type === 'log' && e.text.includes('has ended'))).toBe(false);
  });

  it('do not show their keys in the log', async () => {
    const run = await go([], { mcpServers: { web: { ...web, args: [server, 'stubborn'], env: { KEY: 'made-up-key-0123' } } } });
    expect(run.events).toContainEqual({ type: 'log', text: 'web: key [token]' }); expect(JSON.stringify([run.events, run.requests])).not.toContain('made-up-key-0123');
  });

  it('are named for what they offer, so that two that differ only in that do not mix it up', async () => {
    const name = async (...args: string[]) => (await go([], { mcpServers: { web: { ...web, args: [server, ...args] } } })).sent('session/new')[0]!.params.mcpServers[0].name as string;
    const [one, same, other] = await Promise.all([name('a'), name('b'), name('dots')]); expect(one).toBe(same); expect(other).not.toBe(one);
    expect(await name('pages', 'x')).not.toBe(await name('pages', 'y'));
  });

  it('are loaded before the prompt, however slow', async () => {
    vi.stubEnv('FAKE_SLOW_TOOLS', '400'); const run = await go([], { mcpServers: { web }, tools: [price()] });
    const order = run.requests.map((r) => ('loaded' in r ? 'loaded' : r.method)); expect(order.indexOf('session/prompt')).toBeGreaterThan(order.indexOf('session/set_mode')); expect(order.filter((o) => o === 'loaded')).toHaveLength(2);
    expect(order.slice(0, order.indexOf('session/prompt')).filter((o) => o === 'loaded').length).toBeGreaterThan(0);
  });

  it('are told when nobody waits for a call any more', async () => {
    const cleanups: (() => unknown)[] = []; const cwd = folder();
    const at = await serveProgram('web', web, { cwd, cleanup: (fn) => { cleanups.push(fn); }, log: () => {} });
    const post = (body: object, signal?: AbortSignal) => fetch(at.url, { method: 'POST', signal, headers: { authorization: `Bearer ${at.token}` }, body: JSON.stringify({ jsonrpc: '2.0', ...body }) });
    const calls = () => (existsSync(join(cwd, 'server-calls.jsonl')) ? readFileSync(join(cwd, 'server-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { id?: number; method: string; params: { requestId?: number } }) : []);
    try {
      const ac = new AbortController(); post({ id: 7, method: 'tools/call', params: { name: 'hang' } }, ac.signal).catch(() => {});
      await vi.waitFor(() => expect(calls()).toHaveLength(1)); ac.abort(); await vi.waitFor(() => expect(calls()).toHaveLength(2));
      expect(calls()[1]).toMatchObject({ method: 'notifications/cancelled', params: { requestId: calls()[0]!.id } });
      post({ id: 8, method: 'tools/call', params: { name: 'hang' } }).catch(() => {}); await vi.waitFor(() => expect(calls()).toHaveLength(3));
      await post({ method: 'notifications/cancelled', params: { requestId: 8 } }); await vi.waitFor(() => expect(calls()).toHaveLength(4));
      expect(calls()[3]!.params.requestId).toBe(calls()[2]!.id);
      const first = new AbortController(); post({ id: 9, method: 'tools/call', params: { name: 'hang' } }, first.signal).catch(() => {}); await vi.waitFor(() => expect(calls()).toHaveLength(5));
      post({ id: 9, method: 'tools/call', params: { name: 'hang' } }).catch(() => {}); await vi.waitFor(() => expect(calls()).toHaveLength(6));
      first.abort(); await vi.waitFor(() => expect(calls()).toHaveLength(7)); expect(calls()[6]!.params.requestId).toBe(calls()[4]!.id);
      await post({ id: 10, method: 'tools/call', params: { name: 'die' } }); await post({ id: 11, method: 'tools/list' }); await at.listed;
    } finally { for (const fn of cleanups.reverse()) await fn(); }
  });

  it('end the run when one does not start, as a fault of the setup, with what it said', async () => {
    const run = await go([], { mcpServers: { web: { command: process.execPath, args: [server, 'broken'] } } });
    expect(run.done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: expect.stringMatching(/web did not start[^]*no browser here/) }); expect(run.requests).toEqual([]);
    expect((await go([], { mcpServers: { web: { command: '/no/such' } } })).done).toMatchObject({ failure: { kind: 'setup' }, error: expect.stringContaining('web did not start') });
  });
});
