import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { runner, YokeError, type Gate, type RunOptions } from '../src/index.js';
import { createRunner, type RunContext } from '../src/runner.js';
import { AGENT, fakeRunner } from './fake/runner.js';
import { collect, folder, price, recording, running, scenarios, until } from './scenarios.js';

const home = folder();
scenarios('fake agent', () => fakeRunner({ home }), 15_000);

const allow: Gate = () => ({ decision: 'allow' });
const touch = 'Run the shell command `touch made.txt`, then say done.';
const refused = (fn: () => unknown) => { try { fn(); } catch (e) { return e instanceof YokeError ? e.code : e; } return 'accepted'; };

describe('a runner that does not ask about every call', () => {
  const o = { prompt: touch, cwd: folder(), gate: allow };
  it('is refused before anything starts, unless the app accepts it', () => {
    const partial = fakeRunner({ home, can: { gate: 'partial' } });
    const none = fakeRunner({ home, can: { gate: 'none' } });
    expect(refused(() => partial.run(o))).toBe('gate_too_weak');
    expect(refused(() => none.run({ ...o, acceptGate: 'partial' }))).toBe('gate_too_weak');
    expect(refused(() => partial.run({ ...o, acceptGate: 'partial' }))).toBe('accepted');
    expect(refused(() => none.run({ ...o, acceptGate: 'none' }))).toBe('accepted');
    expect(refused(() => none.run({ ...o, gate: 'ungated' }))).toBe('accepted');
  });

  it('gets no prompt when only its session shows it', async () => {
    const cwd = folder();
    const run = await collect(fakeRunner({ home, quirk: 'unasked', actual: 'partial' }).run({ ...o, cwd }));
    expect(run.done).toMatchObject({ status: 'error', error: expect.stringContaining('does not ask about every call') });
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
  });
});

describe('options', () => {
  const o: RunOptions = { prompt: 'x', cwd: folder(), gate: allow };
  it.each<[string, Partial<Record<keyof RunOptions, unknown>>, string]>([
    ['no gate', { gate: undefined }, 'invalid_options'],
    ['a limit of no calls', { maxToolCalls: 0 }, 'invalid_options'],
    ['a limit that is no number', { maxToolCalls: NaN }, 'invalid_options'],
    ['a relative folder', { cwd: 'here' }, 'invalid_options'],
    ['two tools of one name', { tools: [price(), price()] }, 'invalid_options'],
    ['a bad tool name', { tools: [{ ...price(), name: 'a b' }] }, 'invalid_options'],
  ])('refuses %s', (_what, change, code) => {
    expect(refused(() => fakeRunner({ home }).run({ ...o, ...change } as RunOptions))).toBe(code);
  });
  it('refuses what the runner cannot do', () => {
    expect(refused(() => fakeRunner({ home, can: { resume: false } }).run({ ...o, session: 'x' }))).toBe('no_resume');
    expect(refused(() => fakeRunner({ home, can: { hostTools: false } }).run({ ...o, tools: [price()] }))).toBe('no_host_tools');
  });
});

describe('the gate in a run', () => {
  it('is asked about a call once the app has read that call\'s event', async () => {
    const seen: string[] = [];
    const instant = createRunner({ models: async () => [],
      id: 'instant', can: { gate: 'every-call', resume: true, hostTools: true, usage: 'none', send: false, readOnly: false, mcpServers: false },
      open: async ({ emit, ask }) => ({
        id: 's', gate: 'every-call', used: () => undefined, stop: () => {},
        async start() {
          emit({ type: 'tool_call', id: '1', name: 'Bash', input: {} });
          await ask({ id: '1', tool: 'Bash', input: {} });
          return { status: 'success' };
        },
      }),
    });
    for await (const event of instant.run({ prompt: 'x', cwd: folder(), gate: () => { seen.push('gate'); return { decision: 'allow' }; } })) seen.push(event.type);
    expect(seen.slice(0, 3)).toEqual(['session', 'tool_call', 'gate']);
  });

  it('refuses the call when it throws', async () => {
    const cwd = folder();
    const run = await collect(fakeRunner({ home }).run({ prompt: touch, cwd, gate: () => { throw new Error('no database'); } }));
    expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
    expect(run.events).toContainEqual({ type: 'log', text: expect.stringContaining('no database') });
  });

  it('pauses on the app\'s own tool too, without running it', async () => {
    const ran = vi.fn();
    const run = await collect(fakeRunner({ home }).run({ prompt: 'Call the get_price tool for "blue mug".', cwd: folder(), gate: () => ({ decision: 'defer' }), tools: [price(ran)] }));
    expect(run.done).toMatchObject({ status: 'waiting_approval', deferred: { source: 'app', tool: 'get_price', input: { product: 'blue mug' } } });
    expect(ran).not.toHaveBeenCalled();
  });

  it('makes no other call once one waits', async () => {
    const cwd = folder();
    const { calls, gate } = recording(() => 'defer');
    await collect(fakeRunner({ home, quirk: 'stubborn' }).run({ prompt: 'Run `touch one.txt` then `touch two.txt`.', cwd, gate }));
    expect(calls).toHaveLength(1);
    expect(existsSync(join(cwd, 'one.txt')) || existsSync(join(cwd, 'two.txt'))).toBe(false);
  });
});

describe('a limit on calls', () => {
  type Do = (context: RunContext, over: () => boolean) => Promise<void>;
  const go = async (steps: Do, options: Partial<RunOptions>) => {
    let stop!: () => void;
    let over = false;
    const stopped = new Promise<void>((resolve) => { stop = () => { over = true; resolve(); }; });
    return collect(createRunner({ models: async () => [],
      id: 'steps', can: { gate: 'every-call', resume: true, hostTools: true, usage: 'none', send: false, readOnly: false, mcpServers: false },
      open: async (context) => ({ id: 's', gate: 'every-call', used: () => undefined, stop, async start() { await Promise.race([steps(context, () => over), stopped]); return { status: 'success' }; } }),
    }).run({ prompt: 'x', cwd: folder(), gate: allow, ...options }));
  };
  const call = (id: string) => ({ id, tool: 'Bash', input: {} });

  it('says every 30 seconds that a call is still open, until it has a result or the run ends', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const run = await go(async ({ emit }) => {
        const open = (id: string) => emit({ type: 'tool_call', id, name: 'Bash', input: {} });
        open('a'); vi.advanceTimersByTime(20_000); open('b'); vi.advanceTimersByTime(45_000);
        emit({ type: 'tool_result', id: 'a', text: '', isError: false }); vi.advanceTimersByTime(30_000);
      }, {});
      expect(vi.getTimerCount()).toBe(0);
      expect(run.events.flatMap((e) => (e.type === 'tool_open' ? [`${e.id} ${e.seconds}`] : []))).toEqual(['a 30', 'b 30', 'a 60', 'b 60']);
    } finally { vi.useRealTimers(); }
  });

  it('counts a call once, however often it is asked about, and is not reached by the last one it allows', async () => {
    const verdicts: unknown[] = [];
    const run = await go(async ({ ask, emit }) => { for (const id of ['1', '1', '2']) { emit({ type: 'tool_call', id, name: 'Bash', input: {} }); verdicts.push((await ask(call(id))).allow); } }, { maxToolCalls: 2 });
    expect(run.done.status).toBe('success');
    expect(verdicts).toEqual([true, true, true]);
  });

  it('holds without a gate, and for calls the agent refuses by itself', async () => {
    const verdicts: unknown[] = [];
    const ungated = await go(async ({ ask }) => { for (const id of ['1', '2', '3', '4']) verdicts.push((await ask(call(id))).allow); }, { maxToolCalls: 2, gate: 'ungated' });
    expect(ungated.done).toMatchObject({ status: 'limit', limitedBy: 'maxToolCalls' });
    expect(verdicts).toEqual([true, true, false, false]);
    const circles = await go(async ({ emit }, over) => { for (let n = 0; !over(); n++) { emit({ type: 'tool_call', id: `${n}`, name: 'nothing', input: {} }); await new Promise((r) => setTimeout(r, 5)); } }, { maxToolCalls: 3 });
    expect(circles.done.status).toBe('limit');
  });

  it.each([['allow', 'limit'], ['defer', 'waiting_approval']] as const)('when another call reaches it while the app decides on this one, %s ends as %s, and neither runs', async (decision, status) => {
    const verdicts: unknown[] = [];
    let asked!: () => void; let decide!: () => void;
    const waits = new Promise<void>((resolve) => { asked = resolve; });
    const gate: Gate = () => { asked(); return new Promise((resolve) => { decide = () => resolve({ decision }); }); };
    const run = await go(async ({ ask }) => {
      const first = ask(call('1'));
      await waits;
      const second = ask(call('2'));
      decide();
      for (const verdict of [first, second]) verdicts.push((await verdict).allow);
    }, { maxToolCalls: 1, gate });
    expect(run.done.status).toBe(status);
    expect(verdicts).toEqual([false, false]);
  });
});

describe('the end of a run', () => {
  const o = { cwd: folder(), gate: allow };
  it('is an error when the agent crashes, without the token in what is logged', async () => {
    const run = await collect(fakeRunner({ home, quirk: 'crash' }).run({ ...o, prompt: 'x', tools: [price()] }));
    expect(run.done).toMatchObject({ status: 'error', error: expect.stringContaining('exit code 3') });
    expect(run.events).toContainEqual({ type: 'log', text: 'giving up, token [token]' });
  });

  it('is an error when the agent says so, or has no such session', async () => {
    expect((await collect(fakeRunner({ home, quirk: 'fail' }).run({ ...o, prompt: 'x' }))).done).toMatchObject({ status: 'error', error: 'the provider is down' });
    expect((await collect(fakeRunner({ home }).run({ ...o, prompt: 'x', session: 'nope' }))).done).toMatchObject({ status: 'error', error: 'no such session' });
  });

  it('is stopped when aborted before it starts, or while the agent opens', async () => {
    expect((await collect(fakeRunner({ home }).run({ ...o, prompt: 'x', signal: AbortSignal.abort() }))).events).toEqual([{ type: 'done', status: 'stopped' }]);
    const run = await collect(fakeRunner({ home, quirk: 'slow-open' }).run({ ...o, prompt: 'x', signal: AbortSignal.timeout(300) }));
    expect(run.done.status).toBe('stopped');
  });

  it('comes even when the agent ignores being stopped', { timeout: 15_000 }, async () => {
    const cwd = folder(); const ac = new AbortController();
    const run = collect(fakeRunner({ home, quirk: 'stubborn' }).run({ prompt: 'Run `echo $$ > pid.txt; exec sleep 45`.', cwd, gate: allow, signal: ac.signal }));
    const pid = await until(() => existsSync(join(cwd, 'pid.txt')) && Number(readFileSync(join(cwd, 'pid.txt'), 'utf8')));
    ac.abort();
    expect((await run).done.status).toBe('stopped');
    await until(() => !running(pid));
  });

  it('comes when the app leaves the loop: the agent and its command are gone', async () => {
    const cwd = folder();
    let pid = 0;
    for await (const event of fakeRunner({ home }).run({ prompt: 'Run `echo $$ > pid.txt; exec sleep 45`.', cwd, gate: allow })) {
      if (event.type !== 'tool_call') continue;
      pid = await until(() => existsSync(join(cwd, 'pid.txt')) && Number(readFileSync(join(cwd, 'pid.txt'), 'utf8')));
      break;
    }
    await until(() => !running(pid), 1000);
  });

  it('comes when a step of the cleanup never ends, and the other steps still run', { timeout: 10_000 }, async () => {
    const other = vi.fn();
    const runner = createRunner({ models: async () => [],
      id: 'hangs', can: { gate: 'every-call', resume: false, hostTools: false, usage: 'none', send: false, readOnly: false, mcpServers: false },
      async open({ cleanup, emit, secret }) {
        cleanup(other); cleanup(() => new Promise(() => {})); secret('s3cret'); emit({ type: 'log', text: 'key s3cret' });
        return { id: 'x', gate: 'every-call', start: async () => ({ status: 'success' }), used: () => undefined, stop() {} };
      },
    });
    const run = await collect(runner.run({ ...o, prompt: 'x' }));
    expect(run.done.status).toBe('success');
    expect(other).toHaveBeenCalled();
    expect(run.events).toContainEqual({ type: 'log', text: 'key [token]' });
  });

  it('keeps the deferred call when the app stops the run just after', async () => {
    const ac = new AbortController();
    const run = await collect(fakeRunner({ home }).run({ ...o, prompt: touch, signal: ac.signal, gate: () => { setImmediate(() => ac.abort()); return { decision: 'defer' }; } }));
    expect(run.done).toMatchObject({ status: 'stopped', deferred: { tool: 'shell' } });
  });

  it('is an error when the agent is killed in the middle of its turn', async () => {
    const run = await collect(fakeRunner({ home }).run({ ...o, prompt: 'Run `kill -9 $PPID; sleep 45`.' }));
    expect(run.done).toMatchObject({ status: 'error', error: expect.stringContaining('SIGKILL') });
  });

  it('comes when the app leaves while waiting for the next event', async () => {
    const cwd = folder();
    const run = fakeRunner({ home }).run({ prompt: 'Run `echo $$ > pid.txt; exec sleep 45`.', cwd, gate: allow });
    const events = (async () => { for (let r = await run.next(); !r.done; r = await run.next()); })();
    const pid = await until(() => existsSync(join(cwd, 'pid.txt')) && Number(readFileSync(join(cwd, 'pid.txt'), 'utf8')));
    await run.return();
    await events;
    await until(() => !running(pid), 1000);
  });

  it('comes when the app leaves the block of an `await using`', async () => {
    const cwd = folder();
    let pid = 0;
    {
      await using run = fakeRunner({ home }).run({ prompt: 'Run `echo $$ > pid.txt; exec sleep 45`.', cwd, gate: allow });
      void (async () => { for await (const _ of run); })();
      pid = await until(() => existsSync(join(cwd, 'pid.txt')) && Number(readFileSync(join(cwd, 'pid.txt'), 'utf8')));
      expect(running(pid)).toBe(true);
    }
    await until(() => !running(pid), 1000);
  });

  // stubborn: the agent ignores both its input closing and SIGTERM. "others": another library in the app that, like
  // signal-exit, ends the app only when nobody else listens.
  it.each(['exit', 'throw', 'SIGTERM', 'SIGINT', 'SIGKILL', 'handled SIGTERM', 'others SIGTERM'])('comes when the app itself goes (%s)', { timeout: 15_000 }, async (how) => {
    // An app of its own: it runs the agent, then goes without cleaning up. Node runs the TypeScript as it is.
    const cwd = folder(); const app = join(cwd, 'app.mjs');
    const source = pathToFileURL(fileURLToPath(new URL('../src/process.ts', import.meta.url))).href;
    writeFileSync(join(cwd, 'hooks.mjs'), `import { registerHooks } from 'node:module';
registerHooks({ resolve: (s, c, next) => next(s.startsWith('./') && s.endsWith('.js') && c.parentURL.endsWith('.ts') ? s.replace(/js$/, 'ts') : s, c) });`);
    const own = how.startsWith('handled') ? "process.once('SIGTERM', () => setTimeout(() => process.exit(7), 200));"
      : how.startsWith('others') ? "const f = () => { if (process.listenerCount('SIGTERM') > 1) return; process.off('SIGTERM', f); process.kill(process.pid, 'SIGTERM'); }; process.on('SIGTERM', f);" : '';
    writeFileSync(app, `${own}
const { startRpc } = await import(${JSON.stringify(source)});
const { existsSync } = await import('node:fs');
const agent = startRpc(process.execPath, [${JSON.stringify(AGENT)}], { cwd: ${JSON.stringify(cwd)}, env: { FAKE_HOME: ${JSON.stringify(home)}, FAKE_QUIRK: 'stubborn' } }, { onRequest: () => ({ allow: true }), onNotify() {}, onLog() {} });
await agent.call('open'); agent.call('turn', { prompt: 'Run \`echo $$ > pid.txt; exec sleep 45\`.' }).catch(() => {});
const timer = setInterval(() => { if (!existsSync('pid.txt')) return; clearInterval(timer); ${how === 'exit' ? 'process.exit(0)' : how === 'throw' ? 'throw new Error("expected by the test")' : `process.kill(process.pid, "${how.split(' ').at(-1)}")`}; }, 50);`);
    const child = spawn(process.execPath, ['--import', './hooks.mjs', app], { cwd, stdio: 'ignore' });
    const [code, signal] = await new Promise<[number | null, string | null]>((resolve) => child.on('exit', (c, s) => resolve([c, s])));
    expect(code ?? signal).toBe({ exit: 0, throw: 1, 'handled SIGTERM': 7, 'others SIGTERM': 'SIGTERM' }[how] ?? how);
    const pid = Number(readFileSync(join(cwd, 'pid.txt'), 'utf8'));
    await until(() => !running(pid));
  });
});

it('refuses a read-only run that it cannot promise, or that contradicts itself', () => {
  const start = (id: Parameters<typeof runner>[0], more: object) => () => runner(id, { path: '/x' }).run({ cwd: '/', gate: 'ungated', prompt: '', readOnly: true, ...more });
  for (const id of ['claude-code', 'opencode', 'muse'] as const) expect(start(id, {})).toThrow(/cannot be held to reading/);
  for (const more of [{ sandbox: { network: true } }, { sandbox: {} }, { userSetup: true }, { readOnly: 1 }]) expect(start('codex', more)).toThrow(expect.objectContaining({ code: 'invalid_options' }));
  expect(start('codex', {})).not.toThrow();
});
