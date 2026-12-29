import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { approvedOnce, detect, runner, type Gate, type RunOptions } from '../src/index.js';
import { collect, fakes, folder, price, recording } from './scenarios.js';

const path = fileURLToPath(new URL('./fake/opencode.mjs', import.meta.url));
const allow: Gate = () => ({ decision: 'allow' });
const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as any) : []);
const json = (file: string) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as any : undefined);
const go = async (steps: object[], options: Partial<RunOptions> = {}) => {
  const cwd = options.cwd ?? folder();
  const run = await collect(runner('opencode', { path }).run({ cwd, gate: allow, prompt: JSON.stringify(steps), ...options }));
  return { ...run, cwd, requests: lines(join(cwd, 'requests.jsonl')), refused: lines(join(cwd, 'refused.jsonl')), seen: json(join(cwd, 'seen.json')), ...json(join(cwd, 'config.json')) as { config: any; env: string[] } };
};
const calls = (events: { type: string }[]) => events.filter((e) => e.type.startsWith('tool_'));
const sent = (requests: { method: string }[]) => requests.some((r) => r.method === 'session/prompt');
const shell = (command: string, more = {}) => ({ tool: 'shell', input: { command }, ...more });
afterEach(() => vi.unstubAllEnvs());

describe('the gate, with OpenCode', () => {
  it('is asked by the plugin, once, with the folder the command runs in', async () => {
    const asked = recording(() => 'allow');
    const { cwd, events } = await go([shell('echo hi; touch made.txt', { id: 'one' }), shell('true', { workdir: '/', session: 'child' })], { gate: asked.gate });
    expect(asked.calls).toMatchObject([{ source: 'agent', tool: 'shell', input: { command: 'echo hi; touch made.txt', cwd: expect.stringContaining(basename(cwd)) } }, { tool: 'shell' }]);
    expect(existsSync(join(cwd, 'made.txt'))).toBe(true);
    expect(calls(events).slice(0, 2)).toEqual([{ type: 'tool_call', id: 'one', name: 'shell', input: { command: 'echo hi; touch made.txt' } }, { type: 'tool_result', id: 'one', text: 'hi\n', isError: false }]);
  });

  it('refuses with the reason, and OpenCode goes on', async () => {
    const { cwd, events, refused, done } = await go([shell('touch made.txt')], { gate: () => ({ decision: 'deny', reason: 'not this' }) });
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
    expect(refused).toEqual(['not this']);
    expect(calls(events)).toMatchObject([{ type: 'tool_call' }, { type: 'tool_result', isError: true, text: 'not this' }]);
    expect(done.status).toBe('success');
  });

  it('is asked about each call a script makes, and each is told apart', async () => {
    const asked = recording((c) => (c.input.x === 2 ? 'deny' : 'allow'));
    const { events } = await go([{ tool: 'execute', input: { code: '…' }, id: 'script', nested: [{ tool: 'theirs_poke', input: { x: 1 } }, { tool: 'theirs_poke', input: { x: 2 } }, { tool: 'theirs_poke', input: { x: 1 } }] }], { gate: asked.gate });
    expect(asked.calls.map((c) => c.tool)).toEqual(['execute', 'theirs_poke', 'theirs_poke', 'theirs_poke']);
    expect(calls(events).map((e: any) => [e.type, e.id, e.isError])).toEqual([
      ['tool_call', 'script', undefined], ['tool_call', 'script/1', undefined], ['tool_result', 'script/1', false], ['tool_call', 'script/2', undefined], ['tool_result', 'script/2', true],
      ['tool_call', 'script/3', undefined], ['tool_result', 'script/3', false], ['tool_result', 'script', false],
    ]);
  });

  it('is asked by their server about the app\'s own tools, and no other server passes for it', async () => {
    const asked = recording(() => 'allow'); const inputs: unknown[] = [];
    const { events } = await go([{ mine: 'get_price', input: { product: 'mug' } }, { tool: 'yoke_other', input: {} }], { gate: asked.gate, tools: [price((i) => inputs.push(i))] });
    expect(asked.calls.map((c) => [c.source, c.tool])).toEqual([['app', 'get_price'], ['agent', 'yoke_other']]);
    expect(inputs).toEqual([{ product: 'mug' }]);
    expect(calls(events).slice(0, 2)).toMatchObject([{ type: 'tool_call', name: 'get_price' }, { type: 'tool_result', text: '$12.40' }]);
  });

  it.each(['yoke', 'yoke_get'])('is not fooled by a user\'s server with a name like that of the app\'s: %s', async (name) => {
    vi.stubEnv('FAKE_SERVER', name);
    expect((await go([], { userSetup: true, tools: [price()] })).seen.servers).toEqual(['yoke']);
    vi.stubEnv('FAKE_SERVER', 'theirs');
    expect((await go([], { userSetup: true, tools: [price()] })).seen.servers).toEqual(['theirs', 'yoke']);
  });

  it('is asked about a subagent by the name OpenCode gives it, and only yoke\'s own is started', async () => {
    const asked = recording(() => 'allow');
    const { cwd, events } = await go([{ tool: 'subagent', input: { agent: 'yoke-gated-general' } }, { tool: 'subagent', input: { agent: 'general' } }], { gate: asked.gate });
    expect(asked.calls.map((c) => c.input.agent)).toEqual(['general', 'general']);
    expect(calls(events).map((e: any) => e.input?.agent ?? e.text)).toEqual(['general', 'ok', 'general', 'ok']);
    expect(lines(join(cwd, 'started.jsonl')).map((i) => i.agent)).toEqual(['yoke-gated-general', 'yoke-gated-general']);
  });

  it('refuses the call of an agent that is not one of yoke\'s: another OpenCode could go on with its session', async () => {
    const { cwd, refused } = await go([shell('touch made.txt', { agent: 'build' })]);
    expect(refused).toEqual([expect.stringContaining('not one of yoke')]);
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
  });

  it('refuses what did not go through it, and what a client is asked besides', async () => {
    const { text, events } = await go([shell('true', { asksAs: 'another' }), { permission: 'touch x' }, { request: 'elicitation/create' }]);
    expect(calls(events)[1]).toMatchObject({ isError: true, text: expect.stringContaining('could not be checked') });
    expect(text).toBe('{"outcome":{"outcome":"cancelled"}}{"error":"yoke does not answer elicitation/create"}');
    expect(events).toContainEqual({ type: 'log', text: expect.stringContaining('touch x') });
  });

  it.each(['shell', 'subagent'])('is not asked about a %s in the background: that is refused, and not offered', async (tool) => {
    const asked = recording(() => 'allow');
    const { cwd, refused, seen } = await go([{ tool, input: { command: 'touch made.txt', background: true } }], { gate: asked.gate });
    expect(asked.calls).toEqual([]);
    expect(refused).toEqual([expect.stringContaining('background')]);
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
    expect(Object.keys(seen.context.tools.shell.input.properties)).toEqual(['command']);
  });

  it('starts nothing when another plugin is there, or OpenCode is older than what was tested', async () => {
    vi.stubEnv('FAKE_PLUGIN', 'failed');
    expect((await go([])).done.status).toBe('success');
    vi.stubEnv('FAKE_PLUGIN', 'active');
    const other = await go([shell('touch made.txt')]);
    expect(other.done).toMatchObject({ status: 'error', error: expect.stringContaining('\'partial\'') });
    expect(other.events).toContainEqual({ type: 'log', text: expect.stringContaining('theirs') });
    expect(sent(other.requests)).toBe(false);
    vi.unstubAllEnvs(); vi.stubEnv('FAKE_VERSION', '2.5.0');
    const old = await go([]);
    expect(old.done.status).toBe('error');
    expect(sent(old.requests)).toBe(false);
    expect((await go([], { acceptGate: 'partial' })).done.status).toBe('success');
  });

  it('starts nothing without its plugin, also when no gate is asked for', async () => {
    vi.stubEnv('FAKE_NO_PLUGIN', '1');
    const { requests } = await go([], { gate: 'ungated', signal: AbortSignal.timeout(1500) });
    expect(requests.map((r) => r.method)).toContain('session/new');
    expect(sent(requests)).toBe(false);
  });

  it('is waiting_approval when the app defers, and what was approved then runs once', async () => {
    const steps = [shell('echo x >> made.txt'), shell('echo x >> made.txt')];
    const { done, session, cwd } = await go(steps, { gate: () => ({ decision: 'defer' }) });
    expect(done).toMatchObject({ status: 'waiting_approval', deferred: { session, input: { command: 'echo x >> made.txt' } } });
    const approved = approvedOnce(done.deferred!);
    await go(steps, { cwd, session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }) });
    expect(readFileSync(join(cwd, 'made.txt'), 'utf8')).toBe('x\n');
  });
});

describe('what OpenCode is given', () => {
  it('leaves out the user\'s own setup and the project\'s', async () => {
    for (const name of Object.keys(process.env)) if (name.startsWith('OPENCODE_')) vi.stubEnv(name, undefined); // such as a key in the shell's profile
    const { config, env, seen } = await go([], { systemPrompt: 'Be brief.', model: 'x/y' });
    expect(config.plugins.slice(0, 2)).toEqual(['-*', 'opencode.*']);
    for (const part of ['agent', 'command', 'compatibility', 'formatter', 'shell', 'instruction', 'mcp', 'reference', 'skill']) expect(config.plugins).toContain(`-opencode.config.${part}`);
    expect(env).toEqual(expect.arrayContaining(['OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_DISABLE_FILEWATCHER']));
    expect(seen.env).toEqual(['OPENCODE_FLAGS']); // nor do its commands see them
    expect(seen.context.system).toEqual([{ type: 'text', text: 'Be brief.' }]);
    expect(seen.child.system).toEqual([]);
    expect(seen.removed).toEqual(['question', 'cd', 'opencode_session_move']);
    expect(config).toMatchObject({ automations: false, snapshots: false });
    const none = [{ action: 'execute', resource: '*', effect: 'deny' }];
    expect(seen.agents).toEqual([{ id: 'title', hidden: true, permissions: [] }, { id: 'yoke-gated-build', permissions: none }, { id: 'yoke-gated-general', permissions: none }]);
  });

  it('loads the user\'s when asked for, except plugins, which could change a call after it was allowed', async () => {
    const { config, seen } = await go([], { userSetup: true });
    expect(config.plugins).toEqual(['-*', 'opencode.*', '-opencode.config.formatter', '-opencode.config.shell', expect.stringContaining('yoke-opencode-')]);
    expect(config.policies).toEqual([{ action: 'integration.use', resource: 'plugin:*', effect: 'deny' }, { action: 'integration.use', resource: `plugin:${config.plugins.at(-1)}`, effect: 'allow' }]);
    expect(seen.agents[1]).toEqual({ id: 'yoke-gated-build', permissions: [] });
  });

  it('gives every agent of the user\'s a name another OpenCode does not know', async () => {
    vi.stubEnv('FAKE_AGENT', 'yoke-gated-custom');
    expect((await go([], { userSetup: true })).seen.agents.map((a: { id: string }) => a.id)).toEqual(['title', 'yoke-gated-build', 'yoke-gated-general', 'yoke-gated-yoke-gated-custom']);
  });

  it('sends the prompt so that it is never a command, and the model sees it as it was', async () => {
    const prompt = ' [] ';
    const { requests, seen } = await go([], { prompt });
    expect(requests.find((r) => r.method === 'session/prompt').params.prompt[0].text).toMatch(/^yoke_[0-9a-f]{8}: \[\] $/);
    expect(seen).toMatchObject({ prompt, title: '[]' });
  });

  it('keeps yoke\'s token to itself, and leaves no file behind', async () => {
    const before = readdirSync(tmpdir());
    const { config, events } = await go([shell('env | cut -d= -f1')], { tools: [price()] });
    const plugin = config.plugins.at(-1) as string;
    expect(dirname(plugin)).toBe(tmpdir());
    expect(before).not.toContain(basename(plugin));
    expect(existsSync(plugin)).toBe(false);
    expect(JSON.stringify(events)).not.toMatch(/OPENCODE_CONFIG|yoke_|Bearer/);
  });
});

describe('how a run of OpenCode ends', () => {
  it('puts together what the model says, and leaves out what a subagent says', async () => {
    const { events } = await go([{ thought: 'Hm' }, { thought: 'm.' }, { text: 'One ' }, { text: 'two.' }, { text: 'Not mine.', child: true }, { text: 'Three.', message: 'n' }, { retry: 'busy' }]);
    expect(events.filter((e) => e.type === 'text' || e.type === 'reasoning')).toEqual([{ type: 'reasoning', text: 'Hmm.' }, { type: 'text', text: 'One two.' }, { type: 'text', text: 'Three.' }]);
    expect(events).toContainEqual({ type: 'log', text: 'OpenCode tries again (1): busy' });
  });

  it('counts what every request used, those of subagents too', async () => {
    const used = { input: 10, output: 2, reasoning: 1, cache: { read: 5, write: 3 } };
    const { done, events } = await go([{ used, cost: 0.5 }, { used, cost: 0.25, session: 'child' }]);
    expect(events.flatMap((e) => (e.type === 'usage' ? [e.usage.costUsd] : []))).toEqual([0.5, 0.75]);
    expect(done.usage).toEqual({ inputTokens: 36, outputTokens: 6, cacheReadTokens: 10, cacheWriteTokens: 6, costUsd: 0.75 });
  });

  it.each([['provider.rate-limit', 'limit'], ['provider.quota', 'limit'], ['provider.internal', 'error']])('tells a limit from an error: %s', async (type, status) => {
    expect((await go([{ fail: { type, message: 'no more' } }])).done).toMatchObject({ status, error: 'no more' });
  });

  it.each([['max_tokens', 'limit'], ['refusal', 'error'], ['something_new', 'error']])('does not call it a success when it stopped for another reason: %s', async (stop, status) => {
    expect((await go([{ stop }])).done).toMatchObject({ status, error: expect.any(String) });
  });

  it('says that it needs a sign-in, when that is why there is no such model or no answer', async () => {
    const refused = await go([{ fail: { type: 'provider.auth', message: 'Your key is invalid' } }]);
    expect(refused.done).toMatchObject({ status: 'error', failure: { kind: 'sign_in' }, error: expect.stringMatching(/opencode auth login.*Your key is invalid/) });
    vi.stubEnv('FAKE_SIGNED_OUT', '1');
    expect((await go([], { model: 'x/m' })).done).toMatchObject({ status: 'error', failure: { kind: 'sign_in' }, error: expect.stringContaining('opencode auth login') });
    expect((await go([], { model: 'x/m', session: 'ses_1' })).done.failure).toEqual({ kind: 'sign_in' });
    expect((await go([])).done.status).toBe('success'); // on its free models
    expect((await go([], { model: 'opencode/nothing' })).done.failure).toEqual({ kind: 'setup' });
  });

  it('is an error when OpenCode dies in the middle, is not there, or does not know the session or the model', async () => {
    expect((await go([{ exit: 9 }])).done).toMatchObject({ status: 'error', error: expect.stringContaining('exit code 9') });
    expect((await go([], { session: 'ses_nothing' })).done).toMatchObject({ status: 'error', error: 'Session not found' });
    expect((await go([], { model: 'x/nothing' })).done).toMatchObject({ status: 'error', error: 'Invalid model' });
    expect((await go([], { model: 'x/nothing' })).done.failure).toEqual({ kind: 'setup' });
    const gone = await collect(runner('opencode', { path: '/nowhere/opencode' }).run({ cwd: folder(), gate: allow, prompt: '[]' }));
    expect(gone.done).toMatchObject({ status: 'error', error: expect.stringContaining('did not start') });
  });

  const begins = 'session.execution.started'; const ends = 'session.execution.succeeded'; const child = { sessionID: 'child' };
  const used = (output: number) => ['session.step.ended', { tokens: { output }, finish: 'stop' }];
  it('goes on until its subagents are done, and what they reported is dealt with', async () => {
    const { done } = await go([{ emits: [begins, child] }, { later: [
      [300], [ends, child], [100], ['session.inbox.enqueued', { inboxID: 'i', item: { payload: { metadata: { childID: 'child' } } } }], [100], [begins], ['session.inbox.delivered', { inboxID: 'i' }], [100], used(7), [ends], used(1000),
    ] }]);
    expect(done).toMatchObject({ status: 'success', usage: { outputTokens: 7 } });
  });

  it('waits for each report of a subagent that is continued, however soon it is done again', async () => {
    const report = (inboxID: string) => ['session.inbox.enqueued', { inboxID, item: { payload: { metadata: { childID: 'child' } } } }];
    const { done } = await go([{ emits: [begins, child] }, { later: [
      [ends, child], report('i'), [begins], ['session.inbox.delivered', { inboxID: 'i' }], [begins, child], [ends], [3500], [ends, child], [2500], report('j'), [begins], ['session.inbox.delivered', { inboxID: 'j' }], used(7), [ends],
    ] }]);
    expect(done.usage).toMatchObject({ outputTokens: 7 });
  }, 15_000);

  it('goes on until a command that moved to the background is done', async () => {
    const { done } = await go([shell('true', { output: { output: '', shellID: 'sh_1' } }), { later: [
      [300], ['session.inbox.enqueued', { inboxID: 'i', item: { payload: { metadata: { shellID: 'sh_1' } } } }], [begins], ['session.inbox.delivered', { inboxID: 'i' }], used(7), [ends],
    ] }]);
    expect(done).toMatchObject({ status: 'success', usage: { outputTokens: 7 } });
  });

  it('says how the last of its turns ended', async () => {
    const wait = shell('true', { output: { output: '', shellID: 'sh_1' } });
    const last = (...how: unknown[]) => go([wait, { later: [[begins], ...how] }]);
    expect((await last(['session.execution.failed', { error: { type: 'provider.quota', message: 'no more' } }])).done).toMatchObject({ status: 'limit', error: 'no more' });
    expect((await last(['session.execution.interrupted'])).done.status).toBe('stopped');
    expect((await last(['session.step.ended', { finish: 'length' }], ['session.inbox.enqueued', { inboxID: 'i', item: { payload: { metadata: { shellID: 'sh_1' } } } }], ['session.inbox.delivered', { inboxID: 'i' }], [ends])).done.status).toBe('limit');
  });

  it('goes on until an image, a video or a script it left in the background is done', async () => {
    const { done, events } = await go([{ tool: 'generate_image', input: {}, metadata: { jobID: 'job_1' } }, { later: [
      [300], ['session.inbox.enqueued', { inboxID: 'i', item: { payload: { metadata: { jobID: 'job_1' } } } }], [begins], ['session.inbox.delivered', { inboxID: 'i' }], used(7), [ends],
    ] }]);
    expect(done).toMatchObject({ status: 'success', usage: { outputTokens: 7 } });
    expect(events).toContainEqual({ type: 'log', text: expect.stringContaining('in the background') });
  });

  it('does not wait for what was done before its call returned', async () => {
    const { done } = await go([{ emits: ['session.inbox.enqueued', { inboxID: 'i', item: { payload: { metadata: { jobID: 'job_1' } } } }] }, { emits: ['session.inbox.delivered', { inboxID: 'i' }] }, { wait: 50 }, { tool: 'generate_image', input: {}, metadata: { jobID: 'job_1' } }]);
    expect(done.status).toBe('success');
  });

  it('does not wait for ever for a subagent that never reports', async () => {
    const started = Date.now();
    expect((await go([{ emits: [begins, child] }, { emits: [ends, child] }])).done.status).toBe('success');
    expect(Date.now() - started).toBeGreaterThan(4500);
  }, 15_000);

  it('is an error, and not an answer without them, when OpenCode loses the app\'s tools', async () => {
    vi.stubEnv('FAKE_LOST', '1');
    expect((await go([], { tools: [price()] })).done).toMatchObject({ status: 'error', error: 'OpenCode lost the app\'s tools' });
  });

  it('stops while only a subagent is at work', async () => {
    const started = Date.now();
    const { done } = await go([shell('true', { output: { output: '', shellID: 'sh_1' } })], { signal: AbortSignal.timeout(1500) });
    expect(done.status).toBe('stopped');
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it('is an error, and does not wait for ever, when OpenCode\'s events break off', async () => {
    expect((await go([{ emits: ['broken'] }])).done).toMatchObject({ status: 'error', error: expect.stringContaining('no longer') });
  });

  it('is an error as well when they break off before the prompt', async () => {
    vi.stubEnv('FAKE_BROKEN', '1');
    expect((await go([])).done).toMatchObject({ status: 'error', error: expect.stringContaining('no longer') });
  });

  it('gives every call a result, even when OpenCode says nothing of it', async () => {
    expect(calls((await go([shell('true', { silent: true })])).events)).toMatchObject([{ type: 'tool_call' }, { type: 'tool_result', isError: true, text: expect.stringContaining('did not say') }]);
  });
});

it('finds OpenCode in the PATH, its version, whether it is signed in, and what its gate is worth', async () => {
  const bin = fakes();
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  const found = async () => (await detect()).find((d) => d.id === 'opencode');
  expect(await found()).toMatchObject({ path: join(bin, 'opencode'), version: '2.5.1', signedIn: true, can: { gate: 'every-call' } });
  vi.stubEnv('FAKE_VERSION', '2.0.29'); vi.stubEnv('FAKE_SIGNED_OUT', '1');
  expect(await found()).toMatchObject({ version: '2.0.29', signedIn: false, can: { gate: 'partial' } });
});

describe('the app\'s MCP servers, with OpenCode', () => {
  const web = (command: string, more = {}) => ({ mcpServers: { 'my-web': { command, args: ['{env:HOME}'], env: { KEY: 'made-up-key' }, ...more } } });

  it('are asked about by the app\'s name, without the folder, also when a tool of its own has the same name', async () => {
    const asked = recording(() => 'allow');
    const { events, seen } = await go([{ tool: 'yoke_app_my-web_go', input: { url: 'x' } }], { gate: asked.gate, ...web('slow'), tools: [{ ...price(), name: 'app_my-web_go' }] });
    expect(asked.calls).toMatchObject([{ source: 'agent', tool: 'mcp__my-web__go' }]); expect(asked.calls[0]!.input).toEqual({ url: 'x' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_call', name: 'mcp__my-web__go' }));
    expect(seen.given['yoke_app_my-web']).toMatchObject({ type: 'local', command: ['slow', '{env:HOME}'], environment: { KEY: 'made-up-key' }, codemode: false });
  });

  it('end the run before the prompt when one does not start', async () => {
    const run = await go([], web('broken'));
    expect(run.done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: 'The MCP server my-web did not start: no browser here' });
    expect(sent(run.requests)).toBe(false);
  });

  it('do not leave the run waiting for tools that one does not have', { timeout: 20_000 }, async () => {
    const { done, events } = await go([], web('empty'));
    expect(done.status).toBe('success'); expect(events).toContainEqual({ type: 'log', text: 'The MCP server my-web gave no tools in 10 seconds: the run goes on without them' });
  });
});
