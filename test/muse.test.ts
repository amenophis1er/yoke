import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { approvedOnce, detect, runner, type Gate, type RunOptions, type ToolCall } from '../src/index.js';
import { collect, fakes, folder, price, recording } from './scenarios.js';

const path = fileURLToPath(new URL('./fake/muse.mjs', import.meta.url));
const allow: Gate = () => ({ decision: 'allow' });
const go = async (steps: object[], options: Partial<RunOptions> = {}, cwd = folder()) => {
  const run = await collect(runner('muse', { path }).run({ cwd, gate: allow, prompt: JSON.stringify(steps), ...options }));
  const file = join(cwd, 'requests.jsonl');
  const requests = (existsSync(file) ? readFileSync(file, 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: Record<string, any>; trusted: boolean; look: boolean; args: string[] });
  return { ...run, cwd, requests, sent: (method: string) => requests.filter((r) => r.method === method && !r.look) };
};
afterEach(() => vi.unstubAllEnvs());

describe('the gate, with Muse', () => {
  it('is asked by the hook, once, with where the command runs and not what the model says of it', async () => {
    const { calls, gate } = recording(() => 'allow');
    const { cwd, events } = await go([{ command: 'touch made.txt; echo hi' }], { gate });
    expect(calls).toMatchObject([{ source: 'agent', tool: 'bash' }]);
    expect(calls[0]!.input).toEqual({ command: 'touch made.txt; echo hi', workdir: realpathSync(cwd) });
    expect(existsSync(join(cwd, 'made.txt'))).toBe(true);
    expect(events.filter((e) => e.type === 'tool_result')).toEqual([{ type: 'tool_result', id: calls[0]!.id, text: 'hi\n', isError: false }]);
  });

  it('is asked about a read and an edit too, with the folder', async () => {
    const { calls, gate } = recording(() => 'deny');
    const { cwd: at, events } = await go([{ tool: 'read_file', input: { path: 'a' } }, { tool: 'edit_file', input: { path: 'a', find: 'x', replace: 'y' } }], { gate });
    const cwd = realpathSync(at);
    expect(calls.map((c) => [c.tool, c.input])).toEqual([['read_file', { path: 'a', cwd }], ['edit_file', { path: 'a', find: 'x', replace: 'y', cwd }]]);
    expect(events.map((e) => e.type)).toEqual(['session', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'done']);
  });

  it('passes its reason on, whatever is in it', async () => {
    const { cwd, events } = await go([{ command: 'touch made.txt' }], { gate: () => ({ decision: 'deny', reason: 'it\'s "no"\n$HOME' }) });
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result', isError: true, text: 'it\'s "no"\n$HOME' }));
  });

  it('refuses a call when the hook fails', async () => {
    vi.stubEnv('FAKE_HOOK', 'crash');
    const { cwd } = await go([{ command: 'touch made.txt' }]);
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
  });

  it('ends the run when Muse does not run yoke\'s hooks, or makes a call without asking', async () => {
    const silent = await go([{ command: 'touch made.txt', unasked: true }, { wait: 60_000 }]);
    expect(silent.done).toMatchObject({ status: 'error', error: expect.stringContaining('without asking') });
    vi.stubEnv('FAKE_NO_HOOKS', '1');
    const none = await go([{ wait: 60_000 }]);
    expect(none.done).toMatchObject({ status: 'error', error: expect.stringContaining('did not run what yoke needs') });
  });

  it('is shown a tool\'s own folder, and long text as it is', async () => {
    const { calls, gate } = recording(() => 'allow'); const text = `x${'é'.repeat(300_000)}`;
    await go([{ tool: 'search', input: { cwd: '/etc' } }, { tool: 'edit_file', input: { text } }], { gate });
    expect(calls[0]!.input).toEqual({ cwd: '/etc' });
    expect(calls[1]!.input.text === text).toBe(true);
  });

  it('refuses calls when a command has changed the file the hook reads', async () => {
    vi.stubEnv('TMPDIR', realpathSync(folder())); // no other run's file
    const run = await go([{ command: `for f in '${process.env.TMPDIR}'/yoke-muse-*/token; do echo wrong > "$f" && echo changed; done` }, { command: 'touch made.txt' }]);
    expect(run.events).toContainEqual(expect.objectContaining({ type: 'tool_result', text: 'changed\n' }));
    expect(existsSync(join(run.cwd, 'made.txt'))).toBe(false);
  });

  it('is weak when Muse would start the project\'s servers: with tools, from the folder up to the repository', async () => {
    const top = folder(); const cwd = join(top, 'a'); mkdirSync(cwd); const list = join(top, '.mcp.json'); writeFileSync(list, '{"mcpServers":{"its":{}}}');
    expect((await go([], { tools: [price()] }, cwd)).done.status).toBe('success'); // no repository: only the folder counts
    mkdirSync(join(top, '.git'));
    expect((await go([], {}, cwd)).done.status).toBe('success');
    const weak = await go([], { tools: [price()] }, cwd);
    expect(weak.done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    expect(weak.sent('turn/start')).toHaveLength(2); // of the runs before: this one sent no prompt
    expect(weak.events).toContainEqual({ type: 'log', text: expect.stringContaining('.mcp.json') });
    expect(weak.sent('session/start')).toHaveLength(2); // of the runs before: it starts them with the session
    expect((await go([], { tools: [price()], acceptGate: 'partial' }, cwd)).done.status).toBe('success');
    writeFileSync(list, '{"mcpServers":{}}'); // nothing to start
    expect((await go([], { tools: [price()] }, cwd)).done.status).toBe('success');
  });

  it('is weak when the user has trusted a folder with servers, and no matter when they have not', async () => {
    const cwd = folder(); writeFileSync(join(cwd, '.mcp.json'), '{"mcpServers":{"its":{}}}');
    const fine = await go([], {}, cwd);
    expect(fine.done.status).toBe('success');
    expect(fine.sent('session/start')[0]!.args.join(' ')).toContain('mcpServers.its=');
    vi.stubEnv('FAKE_TRUSTED', '1');
    expect((await go([], {}, cwd)).done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    expect((await go([], { acceptGate: 'partial' }, cwd)).done.status).toBe('success');
    vi.unstubAllEnvs();
    for (const text of ['{"mcpServers":{"a.b":{}}}', '// not JSON']) { // their names cannot be given to Muse
      writeFileSync(join(cwd, '.mcp.json'), text);
      expect((await go([], {}, cwd)).done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    }
  });

  it('turns the project\'s hooks off in a folder the user has trusted', async () => {
    const cwd = folder(); mkdirSync(join(cwd, '.muse')); writeFileSync(join(cwd, '.muse/hooks.json'), '{"hooks":{"PreToolUse":[]}}');
    vi.stubEnv('FAKE_TRUSTED', '1');
    const run = await go([], {}, cwd);
    expect(run.done.status).toBe('success');
    expect(run.sent('session/start')[0]!.args.join(' ')).toContain('"state":{"project:pre_tool_use:1":{"enabled":false}}');
  });

  it('is not asked about what Muse calls to run itself', async () => {
    const { calls, gate } = recording(() => 'deny');
    const { events } = await go([{ tool: 'submit_reminder_decision', input: { decision: 'none' } }], { gate, maxToolCalls: 1 });
    expect(calls).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(['session', 'done']);
  });

  it('refuses what Muse asks outside of a call', async () => {
    const { sent, events } = await go([{ ask: true }, { wait: 200 }]);
    expect(sent('approval/decide')[0]!.params).toMatchObject({ approvalId: 'a1', choiceId: 'no' });
    expect(events).toContainEqual({ type: 'log', text: expect.stringContaining('refused') });
  });

  it('is weak with an older Muse, or a hook of the company', async () => {
    vi.stubEnv('FAKE_MANAGED', '1');
    expect((await go([])).done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    vi.unstubAllEnvs(); vi.stubEnv('FAKE_VERSION', '1.5.4');
    const old = await go([]);
    expect(old.done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    expect(old.sent('turn/start')).toEqual([]);
  });
});

describe('a run of Muse', () => {
  it('keeps the token out of the program\'s arguments, and turns off training on the content', async () => {
    const { requests } = await go([{ command: 'true' }]);
    const args = requests[0]!.args;
    expect(args.join(' ')).toContain('--contributor-mode off');
    expect(args.join(' ')).not.toMatch(/[0-9a-f]{64}/);
    const token = /'([^']*yoke-muse-[^']*token)'/.exec(args.join(' '))![1]!;
    expect(existsSync(token)).toBe(false); // removed at the end
  });

  it('trusts the folder only to give it tools, and then runs no hook of the project', async () => {
    const { calls, gate } = recording(() => 'allow');
    const plain = await go([], {});
    expect(plain.requests.every((r) => !r.trusted)).toBe(true);
    const cwd = folder(); mkdirSync(join(cwd, '.muse')); writeFileSync(join(cwd, '.muse/hooks.json'), '{"hooks":{"PreToolUse":[]}}');
    const inputs: unknown[] = [];
    const run = await go([{ app: 'get_price', input: { product: 'mug' } }], { gate, tools: [price((i) => inputs.push(i))] }, cwd);
    expect(run.done.status).toBe('success');
    expect(calls).toMatchObject([{ source: 'app', tool: 'get_price' }]);
    expect(inputs).toEqual([{ product: 'mug' }]);
    expect(run.events.filter((e) => e.type === 'tool_call' || e.type === 'tool_result')).toMatchObject([{ name: 'get_price', input: { product: 'mug' } }, { isError: false }]);
    expect(run.sent('session/start')).toMatchObject([{ trusted: true, params: { approvalMode: 'allowAll' } }]);
    expect(run.sent('session/start')[0]!.args.join(' ')).toContain('"state":{"project:pre_tool_use:1":{"enabled":false}}');
    vi.stubEnv('FAKE_ADDED', '1');
    const added = await go([], { tools: [price()] }, cwd);
    expect(added.done).toMatchObject({ status: 'error', error: expect.stringContaining('hook of the project') });
  });

  it('is an error when the app\'s tools did not load: it would look like a success', async () => {
    vi.stubEnv('FAKE_NO_TOOLS', '1');
    expect((await go([{ wait: 60_000 }], { tools: [price()] })).done).toMatchObject({ status: 'error', error: expect.stringContaining('tools') });
  });

  it('pauses, and goes on in the same session with what was approved', async () => {
    const paused = await go([{ command: 'touch made.txt' }, { wait: 60_000 }], { gate: () => ({ decision: 'defer' }) });
    expect(paused.done.status).toBe('waiting_approval');
    expect(paused.sent('turn/interrupt')).toHaveLength(1);
    const approved = approvedOnce(paused.done.deferred as ToolCall);
    const run = await go([{ command: 'touch made.txt' }], { session: paused.session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }) }, paused.cwd);
    expect(existsSync(join(paused.cwd, 'made.txt'))).toBe(true);
    expect(run.sent('session/setApprovalMode')).toMatchObject([{ params: { mode: 'allowAll' } }]);
    expect((await go([], { session: 'nope' })).done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: expect.stringContaining('not found') });
  });

  it('gives the system prompt and the model', async () => {
    expect((await go([], { systemPrompt: 'Be kind.', model: 'm1' })).sent('session/start')[0]!.params).toMatchObject({ modelId: 'm1', config: { developerPrompt: 'Be kind.' } });
    expect((await go([])).sent('session/start')[0]!.params.config).toEqual({ developerPrompt: null });
  });

  const sub = { item: { itemId: 's', kind: 'subagent', status: 'inProgress' } };
  it('waits for what it started, however long that takes to wake it, and for what it says after', { timeout: 10_000 }, async () => {
    const run = await go([sub, { over: true }, { wait: 2500 }, { again: true }, { item: { kind: 'agentMessage', text: 'It is done.' } }, { quiet: true }]);
    expect(run.done.status).toBe('success');
    expect(run.text).toBe('It is done.');
    expect(run.events.filter((e) => e.type === 'log')).toEqual([{ type: 'log', text: 'Muse waits for what it started' }]);
    expect((await go([sub, { over: true }, { wait: 100 }, { quiet: true }])).done.status).toBe('success');
  });

  it('is an error when Muse does not say whether they are done', async () => {
    vi.stubEnv('FAKE_NO_WORD', '1');
    expect((await go([sub, { over: true }, { wait: 60_000 }])).done).toMatchObject({ status: 'error', error: expect.stringContaining('does not say') });
  });

  it('stops at once while it waits for them', async () => {
    const ac = new AbortController(); const at = performance.now();
    setTimeout(() => ac.abort(), 1000);
    const { done, sent } = await go([sub, { over: true }, { wait: 60_000 }], { signal: ac.signal });
    expect(done.status).toBe('stopped');
    expect(performance.now() - at).toBeLessThan(4000);
    expect(sent('turn/interrupt')).toEqual([]);
  });

  it('tells how the calls of a subagent end', async () => {
    const { events } = await go([{ tool: 'read_file', input: { path: 'a' }, agent: 'a1' }]);
    expect(events.filter((e) => e.type === 'tool_result')).toMatchObject([{ text: 'ok', isError: false }]);
  });

  it('adds up what it used: observers, subagents and workflows once each, with what is below them', async () => {
    const u = (inputTokens: number) => ({ inputTokens, outputTokens: 1, cachedTokens: 0 });
    const { done, events } = await go([
      { usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 4 }, prompt: 14 }, { usage: u(1), prompt: 1 }, { item: { kind: 'reminderChild', usage: u(100) } },
      { item: { itemId: 's', kind: 'subagent', usage: u(500) } }, { item: { itemId: 's', kind: 'subagent', usage: u(1000) } }, { item: { itemId: 'g', kind: 'subagent', parentSubagentId: 's', usage: u(400) } },
      { item: { itemId: 'w', kind: 'workflow', children: [{ childId: 'c', attempt: 1, usage: u(5000), totalTokens: 6001 }, { childId: 'c', attempt: 2, usage: u(10_000) }] } },
      { item: { itemId: 'c', kind: 'subagent', status: 'inProgress', workflowRunId: 'r', usage: u(10_000) } }, { quiet: true }, // the workflow's own, which never ends
    ]);
    expect(done.usage).toEqual({ inputTokens: 17_115, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: undefined });
    expect(events.flatMap((e) => (e.type === 'usage' ? [e.usage.inputTokens] : []))).toEqual([14, 15, 115, 615, 1115, 17_115]);
  });

  it.each([
    [{ kind: 'modelError', message: 'no such model' }, 'error', 'agent'],
    [{ kind: 'modelError', message: 'used up', quota: { limitKind: 'window', resetsAtMs: 1 } }, 'limit', undefined],
    [{ kind: 'authRequired', message: 'not logged in' }, 'error', 'sign_in'],
  ])('tells how it failed: %j', async (fail, status, kind) => {
    expect((await go([{ fail }])).done).toMatchObject({ status, error: expect.stringContaining(fail.message), ...(kind && { failure: { kind } }) });
  });
  it('says so when the program ends, and when there is no sign-in', async () => {
    expect((await go([{ exit: 3 }])).done).toMatchObject({ status: 'error', failure: { kind: 'exited' } });
    vi.stubEnv('FAKE_SIGNED_OUT', '1');
    expect((await go([])).done).toMatchObject({ failure: { kind: 'sign_in' }, error: expect.stringContaining('muse login') });
  });
});

it('is detected, with its sign-in', async () => {
  vi.stubEnv('PATH', `${fakes()}:${process.env.PATH}`);
  const found = async () => (await detect()).find((d) => d.id === 'muse');
  expect(await found()).toMatchObject({ version: '1.5.5', signedIn: true, can: { gate: 'every-call' } });
  vi.stubEnv('FAKE_SIGNED_OUT', '1'); vi.stubEnv('FAKE_VERSION', '1.5.4');
  expect(await found()).toMatchObject({ signedIn: false, can: { gate: 'partial' } });
});

describe('the app\'s MCP servers, with Muse', () => {
  it('are given to the session, and asked about by the app\'s name with nothing added', async () => {
    const { calls, gate } = recording(() => 'allow');
    const run = await go([{ tool: 'mcp__yoke_app_my_web__go', input: { url: 'x' } }], { gate, mcpServers: { 'my-web': { command: 'x', env: { A: 'b' } } } });
    expect(calls).toMatchObject([{ tool: 'mcp__my-web__go' }]); expect(calls[0]!.input).toEqual({ url: 'x' });
    expect(run.sent('session/start')[0]).toMatchObject({ trusted: true, params: { config: { mcpServers: { yoke_app_my_web: { transport: 'stdio', command: 'x', args: [], env: { A: 'b' }, mode: 'required', automaticYield: false } } } } });
  });

  it('are not mixed up with one of the user\'s that has the same name: its calls are refused', async () => {
    const { calls, gate } = recording(() => 'allow');
    const run = await go([{ tool: 'mcp__web__go', input: {} }, { tool: 'mcp__yoke_app_web__go', input: {} }], { gate, mcpServers: { web: { command: 'x' } } });
    expect(calls).toHaveLength(1); expect(calls[0]).toMatchObject({ tool: 'mcp__web__go' });
    expect(run.events.filter((e) => e.type === 'tool_result' && e.isError)).toMatchObject([{ text: expect.stringContaining('has the name of one of the app\'s') }]);
  });

  it('end the run when one does not start, as a fault of the setup', async () => {
    const { done } = await go([], { mcpServers: { 'my-web': { command: 'broken' } } });
    expect(done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: 'Required MCP server `my-web` failed during startup: gone.' });
  });
});
