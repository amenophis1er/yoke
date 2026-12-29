import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { atLeast } from '../src/find.js';
import { detect, runner, type Gate, type RunOptions } from '../src/index.js';
import { collect, fakes, folder, price, recording } from './scenarios.js';

const path = fileURLToPath(new URL('./fake/codex.mjs', import.meta.url));
const allow: Gate = () => ({ decision: 'allow' });
const go = async (steps: object[], options: Partial<RunOptions> = {}) => {
  const cwd = folder();
  const run = await collect(runner('codex', { path }).run({ cwd, gate: allow, prompt: JSON.stringify(steps), ...options }));
  const requests = readFileSync(join(cwd, 'requests.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, any> });
  return { ...run, cwd, requests, started: requests.filter((r) => r.method === 'thread/start').at(-1)!.params };
};
afterEach(() => vi.unstubAllEnvs());

describe('the gate, with Codex', () => {
  it('is not followed by an error in the log for what it refused, while other errors are passed on, without their colors', async () => {
    const logs = (run: Awaited<ReturnType<typeof go>>) => run.events.flatMap((e) => (e.type === 'log' && !e.text.startsWith('Codex also') ? [e.text] : []));
    const other = 'ERROR Command blocked by PreToolUse hook: a rule of the company';
    const refused = await go([{ command: 'x' }, { log: `\x1b[31m${other}\x1b[0m` }, { command: 'y' }, { log: 'Second line' }], { gate: () => ({ decision: 'deny', reason: 'First "line".\nSecond line.\n\nLast line.' }) });
    expect(logs(refused)).toEqual([other, 'Second line']);
    const paused = await go([{ command: 'x' }], { gate: () => ({ decision: 'defer' }) });
    expect(paused.done.status).toBe('waiting_approval');
    expect(logs(paused)).toEqual([]);
  });

  it('is asked by the hook, once, with the folder the command runs in', async () => {
    const { calls, gate } = recording(() => 'allow');
    const { cwd, events } = await go([{ command: 'touch made.txt; echo hi' }], { gate });
    expect(calls).toMatchObject([{ source: 'agent', tool: 'Bash', input: { command: 'touch made.txt; echo hi', cwd: expect.stringContaining(cwd) } }]);
    expect(existsSync(join(cwd, 'made.txt'))).toBe(true);
    const call = events.find((e) => e.type === 'tool_call')!;
    expect(events).toContainEqual({ type: 'tool_result', id: (call as { id: string }).id, text: 'hi\n', isError: false });
  });

  it('is asked about what the user\'s own rules allow, and refuses it', async () => {
    const { cwd, events } = await go([{ command: 'touch made.txt' }], { gate: () => ({ decision: 'deny', reason: 'it\'s "no"' }) });
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
    expect(events.filter((e) => e.type === 'tool_call' || e.type === 'tool_result')).toMatchObject([{ type: 'tool_call', name: 'Bash' }, { type: 'tool_result', isError: true, text: 'it\'s "no"' }]);
  });

  it.each([{}, { reason: 'to reach the network' }, { additionalPermissions: { network: true } }, { networkApprovalContext: { host: 'x' } }])('is asked again before the call leaves the sandbox, also when Codex gives no sign of it: %j', async (more) => {
    const { calls, gate } = recording((c) => (c.input.outsideSandbox ? 'deny' : 'allow'));
    const { cwd } = await go([{ command: 'touch made.txt', more }], { gate });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.input).toMatchObject({ ...calls[0]!.input, outsideSandbox: true, runs: '/bin/zsh -lc \'touch made.txt\'' });
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
  });

  it('is not asked what a read-only run can never do: that is refused, also in one that is ungated', async () => {
    const steps = [{ tool: 'apply_patch', input: { command: 'x' } }, { tool: 'image_gen__imagegen', input: {} }, { command: 'true', more: {} }, { request: 'item/permissions/requestApproval', params: { itemId: 'x', permissions: { network: true } } }];
    for (const gated of [true, false]) {
      const { calls, gate } = recording(() => 'allow');
      const run = await go(steps, { readOnly: true, gate: gated ? gate : 'ungated' });
      expect(calls.map((c) => c.input)).toMatchObject(gated ? [{ command: 'true' }] : []);
      expect(run.events.filter((e) => e.type === 'tool_result')).toMatchObject([{ isError: true, text: expect.stringContaining('read-only') }, { isError: true, text: expect.stringContaining('read-only') }, { isError: true }]);
      expect(run.started.config.features).toMatchObject({ image_generation: false });
      expect(run.text).toContain('"permissions":{}');
      expect(run.started.config.permissions[run.started.permissions]).toMatchObject({ extends: ':read-only', network: { enabled: false } });
    }
  });

  it('is partial when an organization has Codex answer who leaves the sandbox, and a read-only run then ends', async () => {
    vi.stubEnv('FAKE_REVIEWER', 'auto_review');
    expect((await go([])).done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    expect((await go([], { acceptGate: 'partial' })).done.status).toBe('success');
    expect((await go([], { readOnly: true, gate: 'ungated' })).done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: expect.stringContaining('held to reading') });
  });

  it('is an error before the prompt when Codex does not hold a read-only run to reading', async () => {
    vi.stubEnv('FAKE_OPEN', '{"type":"workspaceWrite"}');
    const run = await go([], { readOnly: true });
    expect(run.done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: expect.stringContaining('writing in the project') });
    expect(run.requests.some((r) => r.method === 'turn/start')).toBe(false);
  });

  it('has a result for a call that Codex says nothing of, as the model goes on, but not for one of a subagent', async () => {
    const say = { item: { type: 'agentMessage', id: 'a', text: 'next' } };
    const run = await go([{ tool: 'update_plan', input: {} }, { tool: 'update_plan', input: {}, extra: { agent_id: 'sub' } }, say]);
    expect(run.events.map((e) => (e.type === 'tool_result' ? `failed ${e.isError}` : e.type)).filter((e) => e !== 'log' && e !== 'session')).toEqual(['tool_call', 'tool_call', 'failed false', 'text', 'failed true', 'done']);
  });

  it('is shown what a request would run, when it is not the call the hook showed', async () => {
    const { calls, gate } = recording(() => 'allow');
    await go([{ command: 'true', more: { approvalId: 'part', command: 'touch /other/changed', cwd: '/other' } }], { gate });
    expect(calls[1]!.input).toEqual({ command: 'touch /other/changed', cwd: '/other', outsideSandbox: true });
  });

  it('is not asked about another machine: that is refused', async () => {
    const { calls, gate } = recording(() => 'allow');
    const { cwd } = await go([{ tool: 'Bash', input: { command: 'x' }, extra: { tool_target_is_remote: true } }, { command: 'touch made.txt', more: { environmentId: 'cloud' } }], { gate });
    expect(calls.map((c) => c.input.command)).toEqual(['touch made.txt']);
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
  });

  it('is asked once about a call to a user\'s MCP server, which cannot pass for ours or ask for more', async () => {
    const { calls, gate } = recording(() => 'allow');
    const request = (x: number, tool_name = 'poke', more = {}) => ({ request: 'mcpServer/elicitation/request', params: { serverName: 'my-srv', message: 'Allow?', mode: 'form', requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', tool_name, tool_params: { x } }, ...more } });
    const { text } = await go([
      { tool: 'mcp__my_srv__poke', input: { x: 1 } }, request(2), request(1, 'other'),
      request(1, 'poke', { mode: 'url', url: 'https://x' }), request(1, 'poke', { requestedSchema: { properties: { name: {} } } }), request(1), request(1),
      { request: 'mcpServer/elicitation/request', params: { serverName: 'my-srv', message: 'Your name?', mode: 'form' } },
      { tool: 'mcp__yoke__external__delete', input: {} },
    ], { gate, userSetup: true });
    expect(calls.map((c) => c.tool)).toEqual(['mcp__my_srv__poke', 'mcp__yoke__external__delete']);
    expect(text.match(/accept|decline/g)).toEqual(['decline', 'decline', 'decline', 'decline', 'accept', 'decline', 'decline']);
  });

  it('is asked about an approval the hook knows nothing of, and extra permissions', async () => {
    const { calls, gate } = recording(() => 'deny');
    const { text } = await go([
      { request: 'item/fileChange/requestApproval', params: { itemId: 'unknown' } },
      { request: 'item/permissions/requestApproval', params: { itemId: 'p', permissions: { network: true }, cwd: '/' } },
      { request: 'item/tool/requestUserInput', params: {} },
    ], { gate });
    expect(calls.map((c) => c.tool)).toEqual(['apply_patch', 'request_permissions']);
    expect(text).toBe('{"decision":"decline"}{"permissions":{},"scope":"turn"}{"error":"yoke does not answer item/tool/requestUserInput"}');
  });

  it('is not every-call when the hook is not trusted, or Codex is older than what was tested', async () => {
    vi.stubEnv('FAKE_DISTRUST', '1');
    expect((await go([{ command: 'touch made.txt' }])).done).toMatchObject({ status: 'error', error: expect.stringContaining('\'partial\'') });
    vi.unstubAllEnvs(); vi.stubEnv('FAKE_VERSION', '0.179.9');
    const old = await go([{ command: 'touch made.txt' }]);
    expect(old.done.status).toBe('error');
    expect(old.requests.some((r) => r.method === 'turn/start')).toBe(false);
    expect((await go([], { acceptGate: 'partial' })).done.status).toBe('success');
  });
});

describe('the sandbox of Codex', () => {
  /** The profile that a request sets and chooses. */
  const profile = ({ config, permissions }: Record<string, any>) => { expect(Object.keys(config.permissions)).toEqual([permissions]); const { filesystem, ...rest } = config.permissions[permissions]; const denied = Object.keys(filesystem).filter((k) => filesystem[k] === 'deny'); return { ...rest, denied: denied.length, filesystem: Object.fromEntries(Object.entries(filesystem).filter(([k]) => !denied.includes(k))) }; };
  const kept = { extends: ':workspace', denied: 1, filesystem: {}, network: { enabled: false } };

  it('is closed when the app says nothing, whatever the user has set, under a name of its own', async () => {
    const [one, two] = [await go([]), await go([], { sandbox: {} })];
    for (const { requests } of [one, two]) for (const r of requests.filter((x) => x.method === 'thread/start')) expect(profile(r.params)).toEqual(kept);
    expect(one.started.permissions).not.toBe(two.started.permissions);
    expect(one.started.config).not.toHaveProperty('sandbox_mode');
  });

  it('is opened as far as the app says, with links followed', async () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'yoke-open-'))); const link = `${real}-link`; symlinkSync(real, link);
    try {
      const { started, done } = await go([], { sandbox: { network: true, temp: true, write: [link, join(link, 'not/there')] } });
      expect(done.status).toBe('success');
      expect(profile(started)).toEqual({ ...kept, network: { enabled: true } });
      expect(started.runtimeWorkspaceRoots.slice(-2)).toEqual([real, join(real, 'not/there')]);
    } finally { rmSync(link); rmSync(real, { recursive: true }); }
  });

  it('has an empty folder kept from being read, which is gone after the run', async () => {
    let denied = '';
    const { started } = await go([{ command: 'true' }], { gate: () => { denied = readdirSync(tmpdir()).filter((f) => f.startsWith('yoke-nothing-')).join(); return { decision: 'allow' }; } });
    const { filesystem } = started.config.permissions[started.permissions]; const [folder] = Object.keys(filesystem);
    expect(denied).toContain(basename(folder!)); expect(existsSync(folder!)).toBe(false);
  });

  it('has its temporary folders closed when the app says so', async () => {
    const { started, done } = await go([], { sandbox: { temp: false } });
    expect(done.status).toBe('success');
    expect(profile(started).filesystem).toEqual({ ':tmpdir': 'read', ':slash_tmp': 'read' });
  });

  it('follows the user\'s own rules only with their setup', async () => {
    expect(profile((await go([], { userSetup: true })).started)).toEqual({ ...kept, denied: 0 });
  });

  it('is closed again when the session goes on without it', async () => {
    const { requests, cwd, done } = await go([], { session: 't0' });
    expect(done.status).toBe('success');
    const { params } = requests.find((r) => r.method === 'thread/resume')!;
    expect(profile(params)).toEqual(kept);
    expect(params.runtimeWorkspaceRoots).toEqual([realpathSync(cwd)]);
    expect(params.cwd).toBe(realpathSync(cwd));
  });

  it('says that an allowed call outside it still has no network', async () => {
    const told = async (options: Partial<RunOptions>) => (await go([{ command: 'true', more: {} }], options)).events.some((e) => e.type === 'log' && e.text.includes('still has no network'));
    expect(await told({})).toBe(true);
    expect(await told({ gate: (c) => ({ decision: c.input.outsideSandbox ? 'deny' : 'allow' }) })).toBe(false);
    expect(await told({ sandbox: { network: true } })).toBe(false);
    expect(await told({ userSetup: true })).toBe(false);
  });

  it('is not opened through a link that the project came with, by whatever name the app calls the project', async () => {
    const cwd = folder(); const alias = `${cwd}-alias`; symlinkSync(cwd, alias); symlinkSync(tmpdir(), join(cwd, '.git')); symlinkSync(cwd, join(cwd, 'current')); mkdirSync(join(cwd, 'plain'));
    const open = async (at: string, write: string) => (await collect(runner('codex', { path }).run({ cwd: at, gate: 'ungated', prompt: '[]', sandbox: { write: [write] } }))).done;
    try {
      for (const [at, write] of [[cwd, join(cwd, '.git')], [cwd, join(cwd, '.git/hooks')], [cwd, join(alias, '.git')], [alias, join(cwd, '.git')], [alias, join(alias, '.git')], [join(cwd, 'current'), join(cwd, 'current/.git')]] as const) {
        expect(await open(at, write), write).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: expect.stringContaining('is a link') });
      }
      for (const [at, write] of [[cwd, join(alias, 'plain')], [alias, join(cwd, 'plain')], [join(cwd, 'current'), join(cwd, 'current/plain')], [join(cwd, 'plain'), cwd]] as const) expect((await open(at, write)).status, write).toBe('success');
    } finally { rmSync(alias); }
  }, 15_000);

  it.each([
    [{ networkAccess: true }, {}, 'the network'],
    [{ writableRoots: ['/elsewhere'] }, {}, '/elsewhere'],
    [{ type: 'dangerFullAccess' }, {}, 'everything'],
    [{ type: undefined }, {}, 'everything'],
    [{ excludeSlashTmp: false }, { temp: false }, 'the temporary folders'],
    [{ excludeTmpdirEnvVar: false }, { temp: false }, 'the temporary folders'],
  ])('ends the run before it starts when Codex leaves more open: %j', async (open, sandbox, what) => {
    vi.stubEnv('FAKE_OPEN', JSON.stringify(open, (_, v) => v === undefined ? null : v));
    for (const session of [undefined, 't0']) {
      const { done, requests } = await go([], { sandbox, session });
      expect(done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: `Codex's sandbox is more open than the app asked: ${what}` });
      expect(requests.some((r) => r.method === 'turn/start')).toBe(false);
    }
  });

  it('ends the run before it starts when Codex does not take it', async () => {
    vi.stubEnv('FAKE_NO_PROFILE', '1');
    for (const session of [undefined, 't0']) {
      const { done, requests } = await go([], { session });
      expect(done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: expect.stringContaining('did not take the sandbox') });
      expect(requests.some((r) => r.method === 'turn/start')).toBe(false);
    }
  });

  it.each([null, 'open', [], { writable: ['/a'] }, { network: 'yes' }, { temp: 0 }, { write: '/a' }, { write: ['relative'] }, { write: [1] }])('is not opened by a mistake: %j', (sandbox) => {
    expect(() => runner('codex').run({ prompt: '', cwd: '/', gate: 'ungated', sandbox: sandbox as never })).toThrow(expect.objectContaining({ code: 'invalid_options' }));
  });
});

describe('the user\'s own setup of Codex', () => {
  it('is left out, and none of it is written to', async () => {
    const { started, requests, cwd, events } = await go([], { tools: [price()], systemPrompt: 'Be brief.' });
    expect(started.config).toMatchObject({
      projects: { [cwd]: { trust_level: 'untrusted' } }, features: { plugins: false, apps: false, memories: false },
      mcp_servers: { theirs: { enabled: false } },
      hooks: { state: { 'user:0': { enabled: false } } },
    });
    expect(Object.keys(started.config.mcp_servers)).toEqual(['theirs', expect.stringMatching(/^yoke_[0-9a-f]{8}$/)]);
    expect(existsSync(join(cwd, 'user-hook-ran'))).toBe(false);
    expect(started.developerInstructions).toBe('Be brief.');
    // The unused first thread too: starting one is what writes to the user's configuration.
    for (const r of requests.filter((x) => x.method === 'thread/start')) expect(r.params.config.projects[cwd].trust_level).toBe('untrusted');
    expect(requests.map((r) => r.method).filter((m) => /write|import|login/i.test(m))).toEqual([]);
    expect(events).toContainEqual({ type: 'log', text: expect.stringContaining('AGENTS.md') });
    expect(events).toContainEqual({ type: 'log', text: expect.stringMatching(/roles.*: helper$/) });
  }, 15_000);

  it('is loaded when asked for, except hooks, which could change a call after it was allowed', async () => {
    const { started } = await go([], { userSetup: true });
    expect(started.config.mcp_servers).toEqual({});
    expect(started.config.features).toEqual({ request_permissions_tool: false, exec_permission_approvals: false });
    expect(started.config.hooks.state['user:0']).toEqual({ enabled: false });
  });
});

describe('how a run of Codex ends', () => {
  it('counts the tokens of this run, subagents included, and leaves out what a subagent says', async () => {
    const { done, text, events } = await go([
      { usage: { inputTokens: 400 }, total: { inputTokens: 1000 } }, // what was used before, said again
      { usage: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 1 }, total: { inputTokens: 1010, cachedInputTokens: 4, outputTokens: 1 } },
      { usage: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 1 }, total: { inputTokens: 1010, cachedInputTokens: 4, outputTokens: 1 } }, { usage: { inputTokens: 5, outputTokens: 2 }, thread: 'sub' },
      { item: { type: 'agentMessage', id: 'a', text: 'mine' } }, { item: { type: 'agentMessage', id: 'b', text: 'theirs' }, thread: 'sub' },
    ]);
    expect(done).toMatchObject({ status: 'success', usage: { inputTokens: 15, cacheReadTokens: 4, outputTokens: 3 } });
    expect(events.flatMap((e) => (e.type === 'usage' ? [[e.usage.inputTokens, e.usage.outputTokens]] : []))).toEqual([[10, 1], [15, 3]]); // as it goes, and nothing twice
    expect(text).toBe('mine');
  });

  it('takes what a resumed session had used for nothing of its own, also when that is said before the model answers', async () => {
    const old = { usage: { inputTokens: 400 }, total: { inputTokens: 1000 } };
    const none = await go([old], { session: 'earlier' });
    expect(none.done.usage).toBeUndefined(); expect(none.events.some((e) => e.type === 'usage')).toBe(false);
    const { done } = await go([old, { item: { type: 'agentMessage', id: 'a', text: 'x' } }, { usage: { inputTokens: 7 }, total: { inputTokens: 1007 } }], { session: 'earlier' });
    expect(done.usage).toMatchObject({ inputTokens: 7 });
    const plain = await go([{ item: { type: 'agentMessage', id: 'a', text: 'x' } }, { usage: { inputTokens: 7 }, total: { inputTokens: 1007 } }], { session: 'earlier' });
    expect(plain.done.usage).toMatchObject({ inputTokens: 7 });
  });

  it.each([['usageLimitExceeded', 'limit'], ['sessionBudgetExceeded', 'limit'], ['contextWindowExceeded', 'error'], ['serverOverloaded', 'error'], [{ httpConnectionFailed: {} }, 'error']])('tells a limit from an error: %j', async (codexErrorInfo, status) => {
    expect((await go([{ fail: { message: 'no more', codexErrorInfo } }])).done).toMatchObject({ status, error: 'no more' });
  });

  it('is an error when Codex dies in the middle, or is not there', async () => {
    expect((await go([{ exit: 9 }])).done).toMatchObject({ status: 'error', error: expect.stringContaining('exit code 9') });
    const gone = await collect(runner('codex', { path: '/nowhere/codex' }).run({ cwd: folder(), gate: allow, prompt: '[]' }));
    expect(gone.done).toMatchObject({ status: 'error', error: expect.stringContaining('did not start') });
  });

  it('gives every call a result, even when Codex says nothing of it', async () => {
    const { events } = await go([{ tool: 'clockcurr_time', input: {} }]);
    expect(events.filter((e) => e.type.startsWith('tool_'))).toMatchObject([{ type: 'tool_call', name: 'clockcurr_time' }, { type: 'tool_result', isError: true, text: expect.stringContaining('did not say') }]);
  });

  it('is an error before anything starts when the app cannot run the hook', async () => {
    const cwd = folder();
    const run = await collect(runner('codex', { path, node: '/usr/bin/false' }).run({ cwd, gate: allow, prompt: '[]' }));
    expect(run.done).toMatchObject({ status: 'error', error: expect.stringContaining('Node program') });
    expect(existsSync(join(cwd, 'requests.jsonl'))).toBe(false);
  });

  it('counts a call for another machine, which it refuses itself, towards the limit', async () => {
    const remote = { tool: 'Bash', input: { command: 'x' }, extra: { tool_target_is_remote: true } };
    const run = await go([remote, { command: 'touch made.txt' }], { maxToolCalls: 1 });
    expect(run.done.status).toBe('limit');
    expect(existsSync(join(run.cwd, 'made.txt'))).toBe(false);
  });

  describe('without a sign-in that works', () => {
    const refused = (httpStatusCode: number, willRetry = true) => ({ error: { error: { message: 'Reconnecting', additionalDetails: '401 Unauthorized', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode } } }, willRetry } });
    const signIn = { status: 'error', failure: { kind: 'sign_in' }, error: expect.stringContaining('codex login') };

    it('says so before anything starts, when there is none', async () => {
      vi.stubEnv('FAKE_SIGNED_OUT', '1');
      const cwd = folder();
      const run = await collect(runner('codex', { path }).run({ cwd, gate: allow, prompt: '[]' }));
      expect(run.done).toMatchObject(signIn);
      expect(readFileSync(join(cwd, 'requests.jsonl'), 'utf8')).not.toContain('thread/start');
    });

    it('does not wait for all of Codex\'s tries when it is refused', async () => {
      expect((await go([refused(401), refused(401), refused(401), { hang: true }])).done).toMatchObject(signIn);
      expect((await go([refused(401, false), { hang: true }])).done).toMatchObject(signIn);
      expect((await go([{ fail: { message: 'Please sign in again', codexErrorInfo: 'unauthorized' } }])).done).toMatchObject({ ...signIn, error: expect.stringContaining('Please sign in again') });
    });

    it('goes on when it was renewed, or when it was something else', async () => {
      const item = { item: { type: 'agentMessage', id: 'm', text: 'on' } };
      expect((await go([refused(401), refused(401), item, refused(401), refused(503), refused(401), refused(401), item])).done.status).toBe('success');
      expect((await go([refused(503), refused(503), refused(503)])).done.status).toBe('success');
    });

    it('goes on when only a subagent is refused', async () => {
      const theirs = { error: { ...refused(401, false).error, threadId: 'child' } };
      expect((await go([theirs, theirs, theirs])).done.status).toBe('success');
    });

    it('leaves a provider of the user\'s own to them', async () => {
      vi.stubEnv('FAKE_SIGNED_OUT', '1'); vi.stubEnv('FAKE_OWN_PROVIDER', '1');
      expect((await go([])).done.status).toBe('success');
      const { done } = await go([refused(401, false), { hang: true }]);
      expect(done).toMatchObject({ failure: { kind: 'sign_in' }, error: expect.stringContaining('model provider') });
      expect(done.error).not.toContain('codex login');
    });
  });

  it('is waiting_approval when the app defers', async () => {
    const { done } = await go([{ command: 'touch made.txt' }, { command: 'touch other.txt' }], { gate: () => ({ decision: 'defer' }) });
    expect(done).toMatchObject({ status: 'waiting_approval', deferred: { input: { command: 'touch made.txt' } } });
  });
});

describe('detect', () => {
  it('finds Codex in the PATH, its version, whether it is signed in, and what its gate is worth', async () => {
    const bin = fakes();
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    const found = async () => (await detect()).find((d) => d.id === 'codex');
    expect(await found()).toMatchObject({ path: join(bin, 'codex'), version: '0.180.0', signedIn: true, can: { gate: 'every-call' } });
    vi.stubEnv('FAKE_VERSION', '0.99.0'); vi.stubEnv('FAKE_SIGNED_OUT', '1');
    expect(await found()).toMatchObject({ version: '0.99.0', signedIn: false, can: { gate: 'partial' } });
  });
  it('compares versions by number', () => {
    expect([atLeast('0.180.0', '0.180.0'), atLeast('0.181.0-alpha.1', '0.180.0'), atLeast('1.0.0', '0.180.0'), atLeast('0.99.9', '0.180.0')]).toEqual([true, true, true, false]);
  });
});
